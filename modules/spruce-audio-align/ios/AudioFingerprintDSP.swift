import Accelerate
import Foundation

/// `dai-fp-v1` descriptors of 8 kHz mono float PCM, streamed in any chunk sizes. The same
/// definition as `src/engine/playback/daiFingerprint.ts` (the reference) and the Android
/// `AudioFingerprintDSP.kt`: 1,024-sample periodic Hann frames, hop 512, 17 frozen bands,
/// bit m of descriptor k set when band difference m grew from FFT frame k to k + 1. A DSP made
/// with `skip` drops that many samples first: the same audio fingerprinted at a later phase.
/// Each descriptor also has a quiet bit: either of its frames' RMS under -70 dBFS (its bits compare noise).
final class AudioFingerprintDSP {
  static let frameSize = 1024
  static let hopSize = 512
  static let bandEdges = [38, 44, 51, 58, 67, 77, 89, 102, 118, 135, 156, 179, 206, 237, 273, 314, 361, 410]
  private static let log2Size = vDSP_Length(10)
  private static let logFloor = 1e-12
  /// `vDSP_fft_zrip` returns 2 * X(k): power is 4 * |X(k)|^2, scaled back so the floor means the same.
  private static let powerScale = 0.25
  /// -70 dBFS RMS (`DAI_QUIET_FLOOR_DBFS`).
  private static let quietRms = pow(10.0, -70.0 / 20.0)

  private let setup: FFTSetup
  private let hann: [Float]
  private var ring = [Float](repeating: 0, count: frameSize)
  private var filled = 0
  private var windowed = [Float](repeating: 0, count: frameSize)
  private var real = [Float](repeating: 0, count: frameSize / 2)
  private var imag = [Float](repeating: 0, count: frameSize / 2)
  private var previous = [Double](repeating: 0, count: 16)
  private var current = [Double](repeating: 0, count: 16)
  private var fftFrames = 0
  private var toSkip: Int
  private var previousQuiet = false
  private(set) var descriptors: [UInt16] = []
  private(set) var quiet: [Bool] = []

  init?(skip: Int = 0) {
    guard let setup = vDSP_create_fftsetup(Self.log2Size, FFTRadix(kFFTRadix2)) else { return nil }
    self.setup = setup
    toSkip = max(0, skip)
    hann = (0..<Self.frameSize).map { n in
      Float(0.5 * (1 - cos(2 * Double.pi * Double(n) / Double(Self.frameSize))))
    }
  }

  deinit {
    vDSP_destroy_fftsetup(setup)
  }

  func push(_ samples: UnsafeBufferPointer<Float>) {
    var index = min(toSkip, samples.count)
    toSkip -= index
    while index < samples.count {
      let take = min(Self.frameSize - filled, samples.count - index)
      for i in 0..<take {
        ring[filled + i] = samples[index + i]
      }
      filled += take
      index += take
      if filled == Self.frameSize {
        processFrame()
        ring.withUnsafeMutableBufferPointer { buffer in
          let base = buffer.baseAddress!
          base.update(from: base + Self.hopSize, count: Self.frameSize - Self.hopSize)
        }
        filled = Self.frameSize - Self.hopSize
      }
    }
  }

  private func processFrame() {
    var meanSquare: Float = 0
    vDSP_measqv(ring, 1, &meanSquare, vDSP_Length(Self.frameSize))
    let isQuiet = Double(meanSquare).squareRoot() < Self.quietRms
    vDSP_vmul(ring, 1, hann, 1, &windowed, 1, vDSP_Length(Self.frameSize))
    real.withUnsafeMutableBufferPointer { realBuffer in
      imag.withUnsafeMutableBufferPointer { imagBuffer in
        var split = DSPSplitComplex(realp: realBuffer.baseAddress!, imagp: imagBuffer.baseAddress!)
        windowed.withUnsafeBufferPointer { samples in
          samples.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: Self.frameSize / 2) { pairs in
            vDSP_ctoz(pairs, 2, &split, 1, vDSP_Length(Self.frameSize / 2))
          }
        }
        vDSP_fft_zrip(setup, &split, 1, Self.log2Size, FFTDirection(FFT_FORWARD))
      }
    }
    var level = 0.0
    for band in 0..<(Self.bandEdges.count - 1) {
      var energy = 0.0
      for k in Self.bandEdges[band]..<Self.bandEdges[band + 1] {
        energy += (Double(real[k]) * Double(real[k]) + Double(imag[k]) * Double(imag[k])) * Self.powerScale
      }
      let next = log(energy + Self.logFloor)
      if band > 0 {
        current[band - 1] = level - next
      }
      level = next
    }
    if fftFrames > 0 {
      var word: UInt16 = 0
      for m in 0..<16 where current[m] - previous[m] > 0 {
        word |= UInt16(1) << UInt16(m)
      }
      descriptors.append(word)
      quiet.append(isQuiet || previousQuiet)
    }
    previousQuiet = isQuiet
    let last = previous
    previous = current
    current = last
    fftFrames += 1
  }

  /// The descriptors as little-endian uint16 base64, the anchors' wire form.
  func base64Descriptors() -> String {
    var bytes = [UInt8]()
    bytes.reserveCapacity(descriptors.count * 2)
    for word in descriptors {
      bytes.append(UInt8(word & 0xff))
      bytes.append(UInt8(word >> 8))
    }
    return Data(bytes).base64EncodedString()
  }

  /// The quiet bits, one a descriptor, least significant first, base64.
  func base64Quiet() -> String {
    var bytes = [UInt8](repeating: 0, count: (quiet.count + 7) / 8)
    for (k, isQuiet) in quiet.enumerated() where isQuiet {
      bytes[k >> 3] |= UInt8(1) << UInt8(k & 7)
    }
    return Data(bytes).base64EncodedString()
  }
}

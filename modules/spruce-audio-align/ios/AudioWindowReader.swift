import AVFoundation
import CoreMedia
import Foundation

/// One decoded window: in phase p of P, descriptor k is at `startSec + (k + p / P) * 0.064`.
struct FingerprintWindow {
  let startSec: Double
  let phasesBase64: [String]
  let fileDurationSec: Double
}

enum AudioWindowError: Error, CustomStringConvertible {
  case notLocalFile
  case noAudioTrack
  case unreadable(String)

  var description: String {
    switch self {
    case .notLocalFile: return "Only a downloaded file can be read."
    case .noAudioTrack: return "The file has no audio track."
    case .unreadable(let why): return "The audio could not be read: \(why)."
    }
  }
}

/// Decodes a time window of a downloaded file to 8 kHz mono float with AVAssetReader (its
/// converter resamples with an anti-aliasing filter and mixes channels down), and fingerprints
/// it as it streams: at most one window of descriptors is held, never the PCM.
final class AudioWindowReader: @unchecked Sendable {
  static let shared = AudioWindowReader()
  static let maxWindowSec = 300.0
  static let maxPhases = 4
  private static let sampleRate = 8000.0
  private static let outputSettings: [String: Any] = [
    AVFormatIDKey: kAudioFormatLinearPCM,
    AVSampleRateKey: sampleRate,
    AVNumberOfChannelsKey: 1,
    AVLinearPCMBitDepthKey: 32,
    AVLinearPCMIsFloatKey: true,
    AVLinearPCMIsBigEndianKey: false,
    AVLinearPCMIsNonInterleaved: false,
  ]

  private let lock = NSLock()
  /// The last file's asset: its precise timing is worked out once per file, not per window.
  private var cached: (url: URL, asset: AVURLAsset)?

  static func localFileURL(_ raw: String) throws -> URL {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("file://"), let url = URL(string: trimmed), url.isFileURL { return url }
    if trimmed.hasPrefix("/") { return URL(fileURLWithPath: trimmed) }
    throw AudioWindowError.notLocalFile
  }

  private func asset(for url: URL) -> AVURLAsset {
    lock.lock()
    defer { lock.unlock() }
    if let cached, cached.url == url { return cached.asset }
    // Precise timing: a VBR MP3's times then come from its frames, not an estimate.
    let asset = AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
    cached = (url, asset)
    return asset
  }

  func read(url: URL, startSec: Double, durationSec: Double, phases: Int) async throws -> FingerprintWindow {
    let asset = asset(for: url)
    let duration = try await asset.load(.duration)
    let fileSec = duration.isNumeric ? CMTimeGetSeconds(duration) : 0
    guard fileSec > 0 else { throw AudioWindowError.unreadable("no duration") }
    guard let track = try await asset.loadTracks(withMediaType: .audio).first else { throw AudioWindowError.noAudioTrack }
    let start = startSec.isFinite ? max(0, startSec) : 0
    let length = min(Self.maxWindowSec, durationSec.isFinite ? max(0, durationSec) : 0, fileSec - start)
    let phaseCount = min(Self.maxPhases, max(1, phases))
    if length <= 0 {
      return FingerprintWindow(startSec: start, phasesBase64: Array(repeating: "", count: phaseCount), fileDurationSec: fileSec)
    }
    // Phase p starts p / P of a hop later.
    let dsps = (0..<phaseCount).compactMap { p in AudioFingerprintDSP(skip: p * AudioFingerprintDSP.hopSize / phaseCount) }
    guard dsps.count == phaseCount else { throw AudioWindowError.unreadable("no FFT") }
    let firstSec = try decode(track: track, asset: asset, start: start, length: length, into: dsps)
    return FingerprintWindow(startSec: firstSec ?? start, phasesBase64: dsps.map { $0.base64Descriptors() }, fileDurationSec: fileSec)
  }

  /// Streams the window's PCM into every phase's DSP; returns the time of its first sample.
  private func decode(track: AVAssetTrack, asset: AVAsset, start: Double, length: Double, into dsps: [AudioFingerprintDSP]) throws -> Double? {
    let reader = try AVAssetReader(asset: asset)
    reader.timeRange = CMTimeRange(
      start: CMTime(seconds: start, preferredTimescale: 8000),
      duration: CMTime(seconds: length, preferredTimescale: 8000)
    )
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: Self.outputSettings)
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else { throw AudioWindowError.unreadable("no PCM output") }
    reader.add(output)
    guard reader.startReading() else { throw AudioWindowError.unreadable(reader.error?.localizedDescription ?? "reader") }
    defer {
      if reader.status == .reading { reader.cancelReading() }
    }
    var firstSec: Double?
    var scratch = [Float]()
    while let buffer = output.copyNextSampleBuffer() {
      if firstSec == nil {
        let pts = CMSampleBufferGetPresentationTimeStamp(buffer)
        if pts.isNumeric { firstSec = CMTimeGetSeconds(pts) }
      }
      guard let block = CMSampleBufferGetDataBuffer(buffer) else { continue }
      let count = CMBlockBufferGetDataLength(block) / MemoryLayout<Float>.size
      if count == 0 { continue }
      if scratch.count < count { scratch = [Float](repeating: 0, count: count) }
      // Copied out: a block buffer need not be contiguous.
      let status = scratch.withUnsafeMutableBytes { raw in
        CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: count * MemoryLayout<Float>.size, destination: raw.baseAddress!)
      }
      guard status == kCMBlockBufferNoErr else { throw AudioWindowError.unreadable("PCM copy") }
      scratch.withUnsafeBufferPointer { all in
        let samples = UnsafeBufferPointer(rebasing: all[0..<count])
        for dsp in dsps { dsp.push(samples) }
      }
    }
    if reader.status == .failed { throw AudioWindowError.unreadable(reader.error?.localizedDescription ?? "decode") }
    return firstSec
  }
}

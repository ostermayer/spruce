import AVFoundation
import CoreMedia
import CryptoKit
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
  case timeout
  case cancelled

  var description: String {
    switch self {
    case .notLocalFile: return "Only a downloaded file can be read."
    case .noAudioTrack: return "The file has no audio track."
    case .unreadable(let why): return "The audio could not be read: \(why)."
    case .timeout: return "The window ran past its deadline."
    case .cancelled: return "The window was cancelled."
    }
  }
}

/// A file as it is on disk now: a download replaced at the same address is another file (a new
/// inode, size or change time).
struct FileIdentity: Hashable {
  let url: URL
  let size: Int
  let modified: Date
  let inode: Int

  static func of(_ url: URL) throws -> FileIdentity {
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    guard let size = (attributes[.size] as? NSNumber)?.intValue, let modified = attributes[.modificationDate] as? Date else {
      throw AudioWindowError.unreadable("no file")
    }
    let inode = (attributes[.systemFileNumber] as? NSNumber)?.intValue ?? 0
    return FileIdentity(url: url, size: size, modified: modified, inode: inode)
  }
}

/// Decodes a time window of a downloaded file to 8 kHz mono float with AVAssetReader (its
/// converter resamples with an anti-aliasing filter and mixes channels down), and fingerprints
/// it as it streams: at most one window of descriptors is held, never the PCM. Every buffer
/// checks the window's deadline and the cancel generation (`cancelAll`).
final class AudioWindowReader: @unchecked Sendable {
  static let shared = AudioWindowReader()
  static let maxWindowSec = 300.0
  static let maxPhases = 4
  private static let sampleRate = 8000.0
  private static let hashChunk = 1 << 20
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
  private var cached: (identity: FileIdentity, asset: AVURLAsset)?
  private var hashes: [FileIdentity: String] = [:]
  private var generation = 0

  static func localFileURL(_ raw: String) throws -> URL {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("file://"), let url = URL(string: trimmed), url.isFileURL { return url }
    if trimmed.hasPrefix("/") { return URL(fileURLWithPath: trimmed) }
    throw AudioWindowError.notLocalFile
  }

  /// Every read and hash in flight stops at its next buffer or chunk.
  func cancelAll() {
    lock.lock()
    generation += 1
    lock.unlock()
  }

  /// Drops the kept asset (after each job): the next job opens its file afresh.
  func releaseCaches() {
    lock.lock()
    cached = nil
    lock.unlock()
  }

  private func currentGeneration() -> Int {
    lock.lock()
    defer { lock.unlock() }
    return generation
  }

  private func asset(for identity: FileIdentity) -> AVURLAsset {
    lock.lock()
    defer { lock.unlock() }
    if let cached, cached.identity == identity { return cached.asset }
    // Precise timing: a VBR MP3's times then come from its frames, not an estimate. A CBR MP3's
    // byte offsets are exact without it, and with it every window took about a second (macOS 27,
    // an hour-long file) instead of about 12 ms.
    let precise = !Self.isConstantBitrateMP3(identity.url)
    let asset = AVURLAsset(url: identity.url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: precise])
    cached = (identity, asset)
    return asset
  }

  /// An MP3 whose first frame is a LAME "Info" header (the CBR form of the Xing header).
  static func isConstantBitrateMP3(_ url: URL) -> Bool {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return false }
    defer { try? handle.close() }
    guard let head = try? handle.read(upToCount: 10), head.count == 10 else { return false }
    var offset: UInt64 = 0
    // An ID3v2 tag first: 10 bytes and a synchsafe size.
    if head.starts(with: Array("ID3".utf8)) {
      let size = head[6..<10].reduce(UInt64(0)) { ($0 << 7) | UInt64($1 & 0x7f) }
      offset = 10 + size + ((head[5] & 0x10) != 0 ? 10 : 0)
    }
    guard (try? handle.seek(toOffset: offset)) != nil, let frame = try? handle.read(upToCount: 200), frame.count > 40 else { return false }
    let bytes = [UInt8](frame)
    guard bytes[0] == 0xff, (bytes[1] & 0xe0) == 0xe0 else { return false }
    let info = Array("Info".utf8)
    return (0...(bytes.count - info.count)).contains { Array(bytes[$0..<($0 + info.count)]) == info }
  }

  /// SHA-256 of every byte, as lowercase hex; kept per file identity.
  func contentHash(url: URL) throws -> String {
    let identity = try FileIdentity.of(url)
    lock.lock()
    let known = hashes[identity]
    lock.unlock()
    if let known { return known }
    let started = currentGeneration()
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    while true {
      if currentGeneration() != started { throw AudioWindowError.cancelled }
      guard let chunk = try handle.read(upToCount: Self.hashChunk), !chunk.isEmpty else { break }
      hasher.update(data: chunk)
    }
    let hex = hasher.finalize().map { String(format: "%02x", $0) }.joined()
    lock.lock()
    if hashes.count > 32 { hashes.removeAll() }
    hashes[identity] = hex
    lock.unlock()
    return hex
  }

  func read(url: URL, startSec: Double, durationSec: Double, phases: Int, deadlineMs: Double) async throws -> FingerprintWindow {
    let deadline = Date().addingTimeInterval(max(0, deadlineMs) / 1000)
    let started = currentGeneration()
    let asset = asset(for: try FileIdentity.of(url))
    guard let track = try await asset.loadTracks(withMediaType: .audio).first else { throw AudioWindowError.noAudioTrack }
    // The audio track's own end: a video's frames past its sound are no audio to align.
    let range = try await track.load(.timeRange)
    let fileSec = range.end.isNumeric ? CMTimeGetSeconds(range.end) : 0
    guard fileSec > 0 else { throw AudioWindowError.unreadable("no duration") }
    let start = startSec.isFinite ? max(0, startSec) : 0
    let length = min(Self.maxWindowSec, durationSec.isFinite ? max(0, durationSec) : 0, fileSec - start)
    let phaseCount = min(Self.maxPhases, max(1, phases))
    if length <= 0 {
      return FingerprintWindow(startSec: start, phasesBase64: Array(repeating: "", count: phaseCount), fileDurationSec: fileSec)
    }
    // Phase p starts p / P of a hop later.
    let dsps = (0..<phaseCount).compactMap { p in AudioFingerprintDSP(skip: p * AudioFingerprintDSP.hopSize / phaseCount) }
    guard dsps.count == phaseCount else { throw AudioWindowError.unreadable("no FFT") }
    let stop = { () -> AudioWindowError? in
      if self.currentGeneration() != started { return .cancelled }
      return Date() > deadline ? .timeout : nil
    }
    let firstSec = try decode(track: track, asset: asset, start: start, length: length, into: dsps, stop: stop)
    return FingerprintWindow(startSec: firstSec ?? start, phasesBase64: dsps.map { $0.base64Descriptors() }, fileDurationSec: fileSec)
  }

  /// Streams the window's PCM into every phase's DSP; returns the time of its first sample.
  private func decode(
    track: AVAssetTrack,
    asset: AVAsset,
    start: Double,
    length: Double,
    into dsps: [AudioFingerprintDSP],
    stop: () -> AudioWindowError?
  ) throws -> Double? {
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
      if let reason = stop() { throw reason }
      guard let block = CMSampleBufferGetDataBuffer(buffer) else { continue }
      let count = CMBlockBufferGetDataLength(block) / MemoryLayout<Float>.size
      if count == 0 { continue }
      // The first buffer that carries samples dates the window (not an empty one before it).
      if firstSec == nil {
        let pts = CMSampleBufferGetPresentationTimeStamp(buffer)
        if pts.isNumeric { firstSec = CMTimeGetSeconds(pts) }
      }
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

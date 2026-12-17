import Foundation

/// MPEG audio Layer III frame headers walked over a whole file, as Android's `Mp3FrameIndex`: an
/// MP3 is uniform when every frame from the first to the last has one bitrate and one sample rate
/// (a LAME "Info" header frame included; an ID3v1 tag may end the file). A DAI-stitched MP3 whose
/// ads were encoded at another rate, junk between frames, or anything that is no MP3 is not.
enum MP3Frames {
  private static let bitratesV1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
  private static let bitratesV2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
  private static let rates = [[11025, 12000, 8000], [0, 0, 0], [22050, 24000, 16000], [44100, 48000, 32000]]
  /// The stop check runs every this many frames (about 100 s of audio).
  private static let checkEvery = 4096

  private struct Header: Equatable {
    let bitrateIndex: Int
    let rateIndex: Int
    let version: Int
    let length: Int
  }

  static func isUniform(_ url: URL, stop: () -> AudioWindowError?) throws -> Bool {
    guard let data = try? Data(contentsOf: url, options: .alwaysMapped) else { return false }
    return try data.withUnsafeBytes { raw -> Bool in
      let bytes = raw.bindMemory(to: UInt8.self)
      guard var at = firstFrameOffset(bytes), let first = header(bytes, at) else { return false }
      var frames = 0
      while at < bytes.count {
        if bytes.count - at == 128, bytes[at] == 0x54, bytes[at + 1] == 0x41, bytes[at + 2] == 0x47 { return true } // ID3v1 "TAG"
        guard let next = header(bytes, at), next.bitrateIndex == first.bitrateIndex, next.rateIndex == first.rateIndex, next.version == first.version else {
          return false
        }
        // The last frame may be cut short by the file's end.
        at += next.length
        frames += 1
        if frames % checkEvery == 0, let reason = stop() { throw reason }
      }
      return frames > 0
    }
  }

  /// Where the first frame starts: after a whole, valid ID3v2 tag, or at 0.
  private static func firstFrameOffset(_ b: UnsafeBufferPointer<UInt8>) -> Int? {
    guard b.count >= 10 else { return nil }
    guard b[0] == 0x49, b[1] == 0x44, b[2] == 0x33 else { return 0 }
    guard b[3] != 0xff, b[4] != 0xff, (6..<10).allSatisfy({ b[$0] & 0x80 == 0 }) else { return nil }
    let size = (6..<10).reduce(0) { ($0 << 7) | Int(b[$1]) }
    let end = 10 + size + (b[5] & 0x10 != 0 ? 10 : 0)
    return end <= b.count ? end : nil
  }

  private static func header(_ b: UnsafeBufferPointer<UInt8>, _ at: Int) -> Header? {
    guard at + 4 <= b.count, b[at] == 0xff, b[at + 1] & 0xe0 == 0xe0 else { return nil }
    let version = Int((b[at + 1] >> 3) & 3)
    guard version != 1, (b[at + 1] >> 1) & 3 == 1 else { return nil } // reserved version, or not Layer III
    let bitrateIndex = Int(b[at + 2] >> 4)
    let rateIndex = Int((b[at + 2] >> 2) & 3)
    guard bitrateIndex != 0, bitrateIndex != 15, rateIndex != 3 else { return nil }
    let mpeg1 = version == 3
    let bitrate = (mpeg1 ? bitratesV1 : bitratesV2)[bitrateIndex] * 1000
    let rate = rates[version][rateIndex]
    let length = (mpeg1 ? 144 : 72) * bitrate / rate + Int((b[at + 2] >> 1) & 1)
    return length > 4 ? Header(bitrateIndex: bitrateIndex, rateIndex: rateIndex, version: version, length: length) : nil
  }
}

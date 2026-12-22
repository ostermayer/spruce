import Foundation
import os

let carPlayLogger = Logger(subsystem: Bundle.main.bundleIdentifier ?? "SpruceCarPlay", category: "CarPlay")

private let legacyDefaultsKey = "SpruceCarPlayCachedLibraryV1"
private let cacheDirectoryName = "SpruceCarPlay"
private let cacheFileName = "library.json"
private let maxCachedSnapshotBytes = 256 * 1024
/// Ids kept per list on each successive attempt to fit a large library under the cap.
private let cacheTrimSteps = [20, 10, 5, 2]

/// Cold-launch copy of the last CarPlay library snapshot, shown before JS loads.
/// It lives in Library/Caches, which iOS never backs up, so the in-app Cloud Backup toggles
/// stay the only thing that decides what a backup contains.
final class CarPlaySnapshotCache {
  static let shared = CarPlaySnapshotCache()

  private let ioQueue = DispatchQueue(label: "SpruceCarPlay.SnapshotCache", qos: .utility)

  private init() {}

  /// Older builds kept the cache in backed-up UserDefaults.
  func removeLegacyDefaultsCache() {
    UserDefaults.standard.removeObject(forKey: legacyDefaultsKey)
  }

  /// Removes any cached snapshot file from disk (e.g. a pre-flag cache left by an older build).
  func clear() {
    ioQueue.async {
      if let url = Self.fileURL() {
        try? FileManager.default.removeItem(at: url)
      }
    }
  }

  func load() -> CarPlayLibrarySnapshot? {
    return ioQueue.sync {
      guard let url = Self.fileURL(), let data = try? Data(contentsOf: url) else { return nil }
      do {
        return try JSONDecoder().decode(CarPlayLibrarySnapshot.self, from: data)
      } catch {
        carPlayLogger.error("Dropped unreadable CarPlay cache: \(error.localizedDescription, privacy: .public)")
        try? FileManager.default.removeItem(at: url)
        return nil
      }
    }
  }

  func store(json: Data, snapshot: CarPlayLibrarySnapshot) {
    ioQueue.async {
      guard let url = Self.fileURL() else { return }
      // An older cache would show stale lists on the next cold launch, so drop it when the
      // new snapshot cannot be written.
      guard let payload = Self.payloadWithinCap(json: json, snapshot: snapshot) else {
        try? FileManager.default.removeItem(at: url)
        return
      }
      do {
        let folder = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try payload.write(to: url, options: .atomic)
      } catch {
        carPlayLogger.error("CarPlay cache write failed: \(error.localizedDescription, privacy: .public)")
        try? FileManager.default.removeItem(at: url)
      }
    }
  }

  /// The JSON to cache: the original when it fits, else the largest trimmed copy that fits.
  static func payloadWithinCap(
    json: Data,
    snapshot: CarPlayLibrarySnapshot,
    maxBytes: Int = maxCachedSnapshotBytes
  ) -> Data? {
    if json.count <= maxBytes { return json }
    let encoder = JSONEncoder()
    for maxIds in cacheTrimSteps {
      guard let trimmed = try? encoder.encode(snapshot.trimmedForCache(maxIdsPerList: maxIds)) else {
        return nil
      }
      if trimmed.count <= maxBytes { return trimmed }
    }
    return nil
  }

  private static func fileURL() -> URL? {
    return FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
      .appendingPathComponent(cacheDirectoryName, isDirectory: true)
      .appendingPathComponent(cacheFileName, isDirectory: false)
  }
}

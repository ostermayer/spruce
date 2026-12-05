import ImageIO
import UIKit

/// Largest artwork download accepted. Many feeds publish 3000 px PNGs of several MiB.
private let maxArtworkDownloadBytes: Int64 = 15 * 1024 * 1024
/// CarPlay rows draw artwork at 80 pt, rendered at no more than 2x.
private let artworkThumbnailMaxPixels = 160
private let maxArtworkRenderScale: CGFloat = 2.0

/// Keeps a download's size observer alive until the download finishes.
private final class DownloadSizeGuard {
  var observation: NSKeyValueObservation?
}

// MARK: - Artwork Loader (Bounded NSCache + Main-Thread Safe)

final class CarPlayArtworkCache {
  static let shared = CarPlayArtworkCache()

  private let cache = NSCache<NSString, UIImage>()
  private let session: URLSession
  private var inflight: [String: [(UIImage?) -> Void]] = [:]
  /// The car display's scale, capped. Guarded by `lock`: artwork renders on background queues.
  private var renderScale = maxArtworkRenderScale
  private let lock = NSLock()

  private init() {
    cache.countLimit = 120
    cache.totalCostLimit = 24 * 1024 * 1024
    let cfg = URLSessionConfiguration.default
    cfg.timeoutIntervalForRequest = 8
    cfg.timeoutIntervalForResource = 12
    cfg.urlCache = URLCache.shared
    self.session = URLSession(configuration: cfg)
  }

  /// Call on connect with the car's trait collection. Never `UIScreen.main`: that is the phone's
  /// screen, which is not the car's and, on resizable iPhones, not even the app's window.
  func updateDisplayScale(_ displayScale: CGFloat) {
    let scale = displayScale > 0 ? min(displayScale, maxArtworkRenderScale) : maxArtworkRenderScale
    lock.lock()
    let changed = scale != renderScale
    renderScale = scale
    lock.unlock()
    if changed {
      // Frees the other display's thumbnails; the scale in the key already stops their reuse.
      cache.removeAllObjects()
    }
  }

  private func currentRenderScale() -> CGFloat {
    lock.lock()
    defer { lock.unlock() }
    return renderScale
  }

  /// Images and in-flight loads are keyed by scale as well as URI, so a load that started before
  /// a scale change can neither refill the cache for the new display nor hand its image to a
  /// caller that asked at the new scale.
  private static func key(for uri: String, scale: CGFloat) -> String {
    return "\(scale)|\(uri)"
  }

  func cachedImage(for uri: String?) -> UIImage? {
    guard let uri = uri, !uri.isEmpty else { return nil }
    return cache.object(forKey: Self.key(for: uri, scale: currentRenderScale()) as NSString)
  }

  func loadImage(for uri: String?, targetSize: CGSize = CGSize(width: 80, height: 80), completion: @escaping (UIImage?) -> Void) {
    guard let uri = uri, !uri.isEmpty else {
      completion(nil)
      return
    }
    let scale = currentRenderScale()
    let key = Self.key(for: uri, scale: scale)
    if let hit = cache.object(forKey: key as NSString) {
      completion(hit)
      return
    }
    guard registerFirstWaiter(for: key, completion: completion) else { return }

    let finish = makeFinisher(for: key)
    guard let url = URL(string: uri) else {
      finish(nil)
      return
    }
    if url.isFileURL {
      DispatchQueue.global(qos: .utility).async {
        finish(Self.thumbnail(fromFileAt: url, size: targetSize, scale: scale))
      }
    } else if url.scheme?.lowercased() == "https" {
      fetchRemote(url, size: targetSize, scale: scale, finish: finish)
    } else {
      finish(nil)
    }
  }

  /// Returns true when this call should start the load; later callers just wait for it.
  private func registerFirstWaiter(for key: String, completion: @escaping (UIImage?) -> Void) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if inflight[key] != nil {
      inflight[key]?.append(completion)
      return false
    }
    inflight[key] = [completion]
    return true
  }

  private func makeFinisher(for key: String) -> (UIImage?) -> Void {
    return { [weak self] image in
      guard let self = self else { return }
      if let image = image {
        let cost = Int(image.size.width * image.size.height * image.scale * image.scale * 4)
        self.cache.setObject(image, forKey: key as NSString, cost: cost)
      }
      self.lock.lock()
      let callbacks = self.inflight.removeValue(forKey: key) ?? []
      self.lock.unlock()
      DispatchQueue.main.async {
        for cb in callbacks {
          cb(image)
        }
      }
    }
  }

  /// Downloads to a file, not memory, and cancels as soon as the server reports an oversize body.
  private func fetchRemote(
    _ url: URL,
    size: CGSize,
    scale: CGFloat,
    finish: @escaping (UIImage?) -> Void
  ) {
    let sizeGuard = DownloadSizeGuard()
    let task = session.downloadTask(with: url) { fileUrl, response, _ in
      sizeGuard.observation?.invalidate()
      guard let http = response as? HTTPURLResponse,
            (200..<300).contains(http.statusCode),
            let fileUrl = fileUrl,
            Self.fileSize(at: fileUrl) <= maxArtworkDownloadBytes else {
        finish(nil)
        return
      }
      // The system deletes the temporary file when this handler returns, so decode now.
      finish(Self.thumbnail(fromFileAt: fileUrl, size: size, scale: scale))
    }
    sizeGuard.observation = task.observe(\.countOfBytesExpectedToReceive) { observed, _ in
      if observed.countOfBytesExpectedToReceive > maxArtworkDownloadBytes {
        observed.cancel()
      }
    }
    task.resume()
  }

  private static func fileSize(at url: URL) -> Int64 {
    let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize
    return Int64(size ?? Int.max)
  }

  /// Decodes a small thumbnail straight from the file, so a large image is never decoded at full size.
  private static func thumbnail(fromFileAt url: URL, size: CGSize, scale: CGFloat) -> UIImage? {
    let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions) else { return nil }
    let thumbnailOptions = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: artworkThumbnailMaxPixels,
    ] as CFDictionary
    guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions) else {
      return nil
    }
    return renderRoundedSquare(UIImage(cgImage: cgImage), size: size, scale: scale)
  }

  private static func renderRoundedSquare(_ image: UIImage, size: CGSize, scale: CGFloat) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = scale
    format.opaque = false
    let renderer = UIGraphicsImageRenderer(size: size, format: format)
    return renderer.image { _ in
      let rect = CGRect(origin: .zero, size: size)
      UIBezierPath(roundedRect: rect, cornerRadius: size.width * 0.14).addClip()
      image.draw(in: rect)
    }
  }
}

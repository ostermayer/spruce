import CarPlay
import Foundation
import UIKit

public let spruceCarPlayEnsureRuntimeNotification = Notification.Name(
  "SpruceCarPlayEnsureRuntimeNotification"
)

private let carPlayCacheDefaultsKey = "SpruceCarPlayCachedLibraryV1"
private let maxCachedSnapshotBytes = 256 * 1024

// MARK: - Codable Models (matched 1:1 with src/engine/carplay/carplayModel.ts)

struct CarPlayChapterPayload: Codable {
  let title: String
  let startMs: Double
  let subtitle: String?
}

struct CarPlayEpisodePayload: Codable {
  let id: String
  let podcastId: String
  let title: String
  let subtitle: String
  let artworkUrl: String?
  let progress: Double
  let isPlayed: Bool
  let isDownloaded: Bool
  let isStarred: Bool
  let isExplicit: Bool
}

struct CarPlayPlaylistPayload: Codable {
  let id: String
  let name: String
  let subtitle: String
  let icon: String?
  let isSmart: Bool
  let episodeIds: [String]
}

struct CarPlayPodcastPayload: Codable {
  let id: String
  let title: String
  let subtitle: String
  let artworkUrl: String?
  let episodeIds: [String]
}

struct CarPlayNowPlayingPayload: Codable {
  let episodeId: String?
  let title: String?
  let podcastTitle: String?
  let isPlaying: Bool
  let playbackSpeed: Double
  let isStarred: Bool
  let chapters: [CarPlayChapterPayload]
  let upNextEpisodeIds: [String]
}

struct CarPlayLibrarySnapshot: Codable {
  let unplayedPlaylistId: String
  let unplayedEpisodeIds: [String]
  let downloadedEpisodeIds: [String]
  let playlists: [CarPlayPlaylistPayload]
  let podcasts: [CarPlayPodcastPayload]
  let episodes: [String: CarPlayEpisodePayload]
  let nowPlaying: CarPlayNowPlayingPayload
}

// MARK: - Artwork Loader (Bounded NSCache + Main-Thread Safe)

private final class CarPlayArtworkCache {
  static let shared = CarPlayArtworkCache()

  private let cache = NSCache<NSString, UIImage>()
  private let session: URLSession
  private var inflight: [String: [(UIImage?) -> Void]] = [:]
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

  func cachedImage(for uri: String?) -> UIImage? {
    guard let uri = uri, !uri.isEmpty else { return nil }
    return cache.object(forKey: uri as NSString)
  }

  func loadImage(for uri: String?, targetSize: CGSize = CGSize(width: 80, height: 80), completion: @escaping (UIImage?) -> Void) {
    guard let uri = uri, !uri.isEmpty else {
      completion(nil)
      return
    }
    if let hit = cache.object(forKey: uri as NSString) {
      completion(hit)
      return
    }

    lock.lock()
    if inflight[uri] != nil {
      inflight[uri]?.append(completion)
      lock.unlock()
      return
    }
    inflight[uri] = [completion]
    lock.unlock()

    let finish: (UIImage?) -> Void = { [weak self] image in
      guard let self = self else { return }
      if let image = image {
        let cost = Int(image.size.width * image.size.height * image.scale * image.scale * 4)
        self.cache.setObject(image, forKey: uri as NSString, cost: cost)
      }
      self.lock.lock()
      let callbacks = self.inflight.removeValue(forKey: uri) ?? []
      self.lock.unlock()
      DispatchQueue.main.async {
        for cb in callbacks {
          cb(image)
        }
      }
    }

    guard let url = URL(string: uri) else {
      finish(nil)
      return
    }

    if url.isFileURL {
      DispatchQueue.global(qos: .utility).async {
        guard let data = try? Data(contentsOf: url),
              let raw = UIImage(data: data) else {
          finish(nil)
          return
        }
        finish(Self.renderRoundedSquare(raw, size: targetSize))
      }
      return
    }

    guard url.scheme?.lowercased() == "https" else {
      finish(nil)
      return
    }

    session.dataTask(with: url) { data, response, _ in
      guard let http = response as? HTTPURLResponse,
            (200..<300).contains(http.statusCode),
            let data = data,
            data.count <= 4 * 1024 * 1024,
            let raw = UIImage(data: data) else {
        finish(nil)
        return
      }
      finish(Self.renderRoundedSquare(raw, size: targetSize))
    }.resume()
  }

  private static func renderRoundedSquare(_ image: UIImage, size: CGSize) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = min(UIScreen.main.scale, 2.0)
    format.opaque = false
    let renderer = UIGraphicsImageRenderer(size: size, format: format)
    return renderer.image { _ in
      let rect = CGRect(origin: .zero, size: size)
      UIBezierPath(roundedRect: rect, cornerRadius: size.width * 0.14).addClip()
      image.draw(in: rect)
    }
  }
}

// MARK: - Active Pushed Detail Tracking

private enum ActiveDetailKind {
  case playlist(id: String)
  case podcast(id: String)
  case upNextAndChapters
}

// MARK: - SpruceCarPlayManager

public final class SpruceCarPlayManager: NSObject, CPNowPlayingTemplateObserver {
  public static let shared = SpruceCarPlayManager()

  private var interfaceController: CPInterfaceController?
  private var tabBarTemplate: CPTabBarTemplate?
  private var unplayedTemplate: CPListTemplate?
  private var playlistsTemplate: CPListTemplate?
  private var podcastsTemplate: CPListTemplate?
  private var downloadsTemplate: CPListTemplate?

  private weak var activeDetailTemplate: CPListTemplate?
  private var activeDetailKind: ActiveDetailKind?

  private var snapshot: CarPlayLibrarySnapshot?
  private var pendingCommands: [[String: Any]] = []

  public var onConnectionChange: ((Bool) -> Void)?
  public var onCommand: (([String: Any]) -> Void)?

  public var isConnected: Bool {
    return interfaceController != nil
  }

  private override init() {
    super.init()
    self.snapshot = Self.loadCachedSnapshot()
  }

  // MARK: - Scene Connection Lifecycle

  public func connect(interfaceController: CPInterfaceController) {
    DispatchQueue.main.async {
      self.interfaceController = interfaceController
      CPNowPlayingTemplate.shared.add(self)

      // Ensure React Native runtime boots if CarPlay cold-launched while phone was locked
      NotificationCenter.default.post(
        name: spruceCarPlayEnsureRuntimeNotification,
        object: nil
      )

      let unplayed = self.makeTabListTemplate(
        title: "Unplayed",
        symbol: "play.circle.fill",
        emptyTitle: "All Caught Up",
        emptySubtitle: "New unplayed episodes will appear here."
      )
      let playlists = self.makeTabListTemplate(
        title: "Playlists",
        symbol: "list.bullet",
        emptyTitle: "No Playlists",
        emptySubtitle: "Create or customize playlists in Spruce on your iPhone."
      )
      let podcasts = self.makeTabListTemplate(
        title: "Podcasts",
        symbol: "mic.fill",
        emptyTitle: "No Podcasts Yet",
        emptySubtitle: "Subscribe to shows in Spruce on your iPhone."
      )
      let downloads = self.makeTabListTemplate(
        title: "Downloads",
        symbol: "arrow.down.circle.fill",
        emptyTitle: "No Downloads",
        emptySubtitle: "Downloaded episodes play cleanly without cell service."
      )

      self.unplayedTemplate = unplayed
      self.playlistsTemplate = playlists
      self.podcastsTemplate = podcasts
      self.downloadsTemplate = downloads

      let tabBar = CPTabBarTemplate(templates: [unplayed, playlists, podcasts, downloads])
      self.tabBarTemplate = tabBar

      self.applySnapshotToTemplates()
      self.applyNowPlayingButtons()

      interfaceController.setRootTemplate(tabBar, animated: false, completion: nil)
      self.onConnectionChange?(true)
    }
  }

  public func disconnect() {
    DispatchQueue.main.async {
      CPNowPlayingTemplate.shared.remove(self)
      self.interfaceController = nil
      self.tabBarTemplate = nil
      self.unplayedTemplate = nil
      self.playlistsTemplate = nil
      self.podcastsTemplate = nil
      self.downloadsTemplate = nil
      self.activeDetailTemplate = nil
      self.activeDetailKind = nil
      self.onConnectionChange?(false)
    }
  }

  public func flushPendingCommandsIfReady() {
    DispatchQueue.main.async {
      guard let handler = self.onCommand, !self.pendingCommands.isEmpty else { return }
      let queued = self.pendingCommands
      self.pendingCommands.removeAll()
      for cmd in queued {
        handler(cmd)
      }
    }
  }

  // MARK: - JS -> Native Updates

  public func updateLibrarySnapshot(json: String) -> Bool {
    guard let data = json.data(using: .utf8),
          let decoded = try? JSONDecoder().decode(CarPlayLibrarySnapshot.self, from: data) else {
      return false
    }

    if data.count <= maxCachedSnapshotBytes {
      UserDefaults.standard.set(json, forKey: carPlayCacheDefaultsKey)
    }

    DispatchQueue.main.async {
      self.snapshot = decoded
      if self.interfaceController != nil {
        self.applySnapshotToTemplates()
        self.applyNowPlayingButtons()
      }
    }
    return true
  }

  public func updateNowPlayingState(json: String) -> Bool {
    guard let data = json.data(using: .utf8),
          let decoded = try? JSONDecoder().decode(CarPlayNowPlayingPayload.self, from: data) else {
      return false
    }

    DispatchQueue.main.async {
      if let existing = self.snapshot {
        self.snapshot = CarPlayLibrarySnapshot(
          unplayedPlaylistId: existing.unplayedPlaylistId,
          unplayedEpisodeIds: existing.unplayedEpisodeIds,
          downloadedEpisodeIds: existing.downloadedEpisodeIds,
          playlists: existing.playlists,
          podcasts: existing.podcasts,
          episodes: existing.episodes,
          nowPlaying: decoded
        )
      }
      if self.interfaceController != nil {
        self.applyNowPlayingButtons()
        self.applySnapshotToTemplates()
      }
    }
    return true
  }

  public func showNowPlaying() -> Bool {
    DispatchQueue.main.async {
      self.pushNowPlayingTemplateIfNeeded()
    }
    return interfaceController != nil
  }

  // MARK: - CPNowPlayingTemplateObserver

  public func nowPlayingTemplateUpNextButtonTapped(_ nowPlayingTemplate: CPNowPlayingTemplate) {
    DispatchQueue.main.async {
      self.pushUpNextAndChaptersTemplate()
    }
  }

  // MARK: - Template Builders

  private func makeTabListTemplate(
    title: String,
    symbol: String,
    emptyTitle: String,
    emptySubtitle: String
  ) -> CPListTemplate {
    let tpl = CPListTemplate(title: title, sections: [])
    tpl.tabTitle = title
    tpl.tabImage = UIImage(systemName: symbol)
    tpl.emptyViewTitleVariants = [emptyTitle]
    tpl.emptyViewSubtitleVariants = [emptySubtitle]
    return tpl
  }

  private func maxItemsAllowed() -> Int {
    return max(12, min(CPListTemplate.maximumItemCount, 120))
  }

  private func applySnapshotToTemplates() {
    guard let snap = snapshot else { return }
    let limit = maxItemsAllowed()

    // 1. Unplayed tab
    if let unplayedTpl = unplayedTemplate {
      let items = buildEpisodeListItems(
        episodeIds: Array(snap.unplayedEpisodeIds.prefix(limit)),
        snapshot: snap,
        playlistId: snap.unplayedPlaylistId
      )
      unplayedTpl.updateSections(items.isEmpty ? [] : [CPListSection(items: items)])
    }

    // 2. Playlists tab
    if let playlistsTpl = playlistsTemplate {
      let items: [CPListItem] = snap.playlists.prefix(limit).map { pl in
        let symbol = Self.sfSymbolForPlaylistIcon(pl.icon)
        let img = UIImage(systemName: symbol)?.withTintColor(.systemGreen, renderingMode: .alwaysOriginal)
        let item = CPListItem(text: pl.name, detailText: pl.subtitle, image: img)
        item.accessoryType = .disclosureIndicator
        item.handler = { [weak self] _, completion in
          self?.pushPlaylistDetail(playlistId: pl.id)
          completion()
        }
        return item
      }
      playlistsTpl.updateSections(items.isEmpty ? [] : [CPListSection(items: items)])
    }

    // 3. Podcasts tab
    if let podcastsTpl = podcastsTemplate {
      let placeholder = UIImage(systemName: "mic.circle.fill")
      let items: [CPListItem] = snap.podcasts.prefix(limit).map { pod in
        let cached = CarPlayArtworkCache.shared.cachedImage(for: pod.artworkUrl)
        let item = CPListItem(text: pod.title, detailText: pod.subtitle, image: cached ?? placeholder)
        item.accessoryType = .disclosureIndicator
        if cached == nil, let art = pod.artworkUrl {
          CarPlayArtworkCache.shared.loadImage(for: art) { [weak item] img in
            if let img = img {
              item?.setImage(img)
            }
          }
        }
        item.handler = { [weak self] _, completion in
          self?.pushPodcastDetail(podcastId: pod.id)
          completion()
        }
        return item
      }
      podcastsTpl.updateSections(items.isEmpty ? [] : [CPListSection(items: items)])
    }

    // 4. Downloads tab
    if let downloadsTpl = downloadsTemplate {
      let items = buildEpisodeListItems(
        episodeIds: Array(snap.downloadedEpisodeIds.prefix(limit)),
        snapshot: snap,
        playlistId: nil
      )
      downloadsTpl.updateSections(items.isEmpty ? [] : [CPListSection(items: items)])
    }

    // 5. Refresh currently pushed detail screen if still on stack
    refreshActiveDetailTemplateIfVisible()
  }

  private func buildEpisodeListItems(
    episodeIds: [String],
    snapshot snap: CarPlayLibrarySnapshot,
    playlistId: String?
  ) -> [CPListItem] {
    let placeholder = UIImage(systemName: "waveform.circle.fill")
    let currentId = snap.nowPlaying.episodeId
    let isCurrentlyPlaying = snap.nowPlaying.isPlaying

    var items: [CPListItem] = []
    items.reserveCapacity(episodeIds.count)

    for epId in episodeIds {
      guard let ep = snap.episodes[epId] else { continue }
      let cached = CarPlayArtworkCache.shared.cachedImage(for: ep.artworkUrl)
      let item = CPListItem(text: ep.title, detailText: ep.subtitle, image: cached ?? placeholder)
      item.isExplicitContent = ep.isExplicit
      if ep.progress > 0 && ep.progress < 1 {
        item.playbackProgress = CGFloat(max(0, min(1, ep.progress)))
      }
      item.playingIndicatorLocation = .trailing
      item.isPlaying = (currentId == ep.id && isCurrentlyPlaying)

      if cached == nil, let art = ep.artworkUrl {
        CarPlayArtworkCache.shared.loadImage(for: art) { [weak item] img in
          if let img = img {
            item?.setImage(img)
          }
        }
      }

      item.handler = { [weak self] _, completion in
        guard let self = self else {
          completion()
          return
        }
        if let plId = playlistId {
          self.emitCommand([
            "type": "play_playlist",
            "playlistId": plId,
            "episodeId": ep.id,
          ])
        } else {
          self.emitCommand([
            "type": "play_episode",
            "episodeId": ep.id,
          ])
        }
        self.pushNowPlayingTemplateIfNeeded()
        completion()
      }

      items.append(item)
    }

    return items
  }

  private func pushPlaylistDetail(playlistId: String) {
    guard let controller = interfaceController,
          let snap = snapshot,
          let pl = snap.playlists.first(where: { $0.id == playlistId }) else {
      return
    }
    guard controller.templates.count < 5 else { return }

    let limit = maxItemsAllowed()
    let items = buildEpisodeListItems(
      episodeIds: Array(pl.episodeIds.prefix(limit)),
      snapshot: snap,
      playlistId: pl.id
    )
    let tpl = CPListTemplate(
      title: pl.name,
      sections: items.isEmpty ? [] : [CPListSection(items: items)]
    )
    tpl.emptyViewTitleVariants = ["No Matching Episodes"]
    tpl.emptyViewSubtitleVariants = ["Episodes matching \(pl.name) will appear here."]

    activeDetailTemplate = tpl
    activeDetailKind = .playlist(id: playlistId)
    controller.pushTemplate(tpl, animated: true, completion: nil)
  }

  private func pushPodcastDetail(podcastId: String) {
    guard let controller = interfaceController,
          let snap = snapshot,
          let pod = snap.podcasts.first(where: { $0.id == podcastId }) else {
      return
    }
    guard controller.templates.count < 5 else { return }

    let limit = maxItemsAllowed()
    let items = buildEpisodeListItems(
      episodeIds: Array(pod.episodeIds.prefix(limit)),
      snapshot: snap,
      playlistId: nil
    )
    let tpl = CPListTemplate(
      title: pod.title,
      sections: items.isEmpty ? [] : [CPListSection(items: items)]
    )
    tpl.emptyViewTitleVariants = ["No Episodes"]
    tpl.emptyViewSubtitleVariants = ["Refresh this podcast in Spruce on your iPhone."]

    activeDetailTemplate = tpl
    activeDetailKind = .podcast(id: podcastId)
    controller.pushTemplate(tpl, animated: true, completion: nil)
  }

  private func pushUpNextAndChaptersTemplate() {
    guard let controller = interfaceController,
          let snap = snapshot else {
      return
    }
    guard controller.templates.count < 5 else { return }

    let sections = buildUpNextAndChaptersSections(snapshot: snap)
    let title = snap.nowPlaying.chapters.isEmpty ? "Up Next" : "Chapters & Up Next"
    let tpl = CPListTemplate(title: title, sections: sections)
    tpl.emptyViewTitleVariants = ["Queue Empty"]
    tpl.emptyViewSubtitleVariants = ["Pick an episode from Unplayed or Playlists."]

    activeDetailTemplate = tpl
    activeDetailKind = .upNextAndChapters
    controller.pushTemplate(tpl, animated: true, completion: nil)
  }

  private func buildUpNextAndChaptersSections(snapshot snap: CarPlayLibrarySnapshot) -> [CPListSection] {
    var sections: [CPListSection] = []
    let limit = maxItemsAllowed()
    let chapterCap = min(snap.nowPlaying.chapters.count, max(12, limit / 2))

    if chapterCap > 0 {
      let chapterItems: [CPListItem] = snap.nowPlaying.chapters.prefix(chapterCap).map { ch in
        let item = CPListItem(
          text: ch.title,
          detailText: ch.subtitle,
          image: UIImage(systemName: "bookmark.circle")
        )
        item.handler = { [weak self] _, completion in
          self?.emitCommand([
            "type": "select_chapter",
            "chapterStartMs": ch.startMs,
          ])
          self?.popToNowPlayingTemplateIfPresent()
          completion()
        }
        return item
      }
      sections.append(CPListSection(items: chapterItems, header: "Chapters", sectionIndexTitle: nil))
    }

    let remainingCap = max(0, limit - chapterCap)
    if remainingCap > 0 && !snap.nowPlaying.upNextEpisodeIds.isEmpty {
      let upNextItems = buildEpisodeListItems(
        episodeIds: Array(snap.nowPlaying.upNextEpisodeIds.prefix(remainingCap)),
        snapshot: snap,
        playlistId: nil
      )
      if !upNextItems.isEmpty {
        sections.append(CPListSection(items: upNextItems, header: "Up Next", sectionIndexTitle: nil))
      }
    }

    return sections
  }

  private func refreshActiveDetailTemplateIfVisible() {
    guard let controller = interfaceController,
          let tpl = activeDetailTemplate,
          let kind = activeDetailKind,
          let snap = snapshot,
          controller.templates.contains(where: { $0 === tpl }) else {
      return
    }

    let limit = maxItemsAllowed()
    switch kind {
    case .playlist(let id):
      if let pl = snap.playlists.first(where: { $0.id == id }) {
        let items = buildEpisodeListItems(
          episodeIds: Array(pl.episodeIds.prefix(limit)),
          snapshot: snap,
          playlistId: pl.id
        )
        tpl.updateSections(items.isEmpty ? [] : [CPListSection(items: items)])
      }
    case .podcast(let id):
      if let pod = snap.podcasts.first(where: { $0.id == id }) {
        let items = buildEpisodeListItems(
          episodeIds: Array(pod.episodeIds.prefix(limit)),
          snapshot: snap,
          playlistId: nil
        )
        tpl.updateSections(items.isEmpty ? [] : [CPListSection(items: items)])
      }
    case .upNextAndChapters:
      tpl.updateSections(buildUpNextAndChaptersSections(snapshot: snap))
    }
  }

  // MARK: - Now Playing Controls

  private func applyNowPlayingButtons() {
    let nowPlayingTemplate = CPNowPlayingTemplate.shared
    let np = snapshot?.nowPlaying

    let hasChapters = !(np?.chapters.isEmpty ?? true)
    let hasUpNext = !(np?.upNextEpisodeIds.isEmpty ?? true)
    nowPlayingTemplate.isUpNextButtonEnabled = hasChapters || hasUpNext
    nowPlayingTemplate.upNextTitle = hasChapters ? "Chapters" : "Up Next"
    nowPlayingTemplate.isAlbumArtistButtonEnabled = false

    let speed = np?.playbackSpeed ?? 1.0
    let speedButton = CPNowPlayingImageButton(
      image: Self.renderSpeedBadgeImage(speed: speed)
    ) { [weak self] _ in
      self?.emitCommand(["type": "cycle_speed"])
    }

    let isStarred = np?.isStarred ?? false
    let starImg = UIImage(systemName: isStarred ? "star.fill" : "star") ?? UIImage()
    let starButton = CPNowPlayingImageButton(image: starImg) { [weak self] _ in
      self?.emitCommand(["type": "toggle_star"])
    }

    let bookmarkImg = UIImage(systemName: "bookmark.fill") ?? UIImage()
    let bookmarkButton = CPNowPlayingImageButton(image: bookmarkImg) { [weak self] _ in
      self?.emitCommand(["type": "add_bookmark"])
    }

    nowPlayingTemplate.updateNowPlayingButtons([speedButton, starButton, bookmarkButton])
  }

  private func pushNowPlayingTemplateIfNeeded() {
    guard let controller = interfaceController else { return }
    let nowPlaying = CPNowPlayingTemplate.shared
    if controller.topTemplate === nowPlaying {
      return
    }
    if controller.templates.contains(where: { $0 === nowPlaying }) {
      controller.pop(to: nowPlaying, animated: true, completion: nil)
      return
    }
    guard controller.templates.count < 5 else { return }
    controller.pushTemplate(nowPlaying, animated: true, completion: nil)
  }

  private func popToNowPlayingTemplateIfPresent() {
    guard let controller = interfaceController else { return }
    let nowPlaying = CPNowPlayingTemplate.shared
    if controller.templates.contains(where: { $0 === nowPlaying }) {
      controller.pop(to: nowPlaying, animated: true, completion: nil)
    }
  }

  // MARK: - Helpers

  private func emitCommand(_ payload: [String: Any]) {
    DispatchQueue.main.async {
      if let handler = self.onCommand {
        handler(payload)
      } else {
        // Queue command until JS hydrates on cold launch from CarPlay
        if self.pendingCommands.count >= 8 {
          self.pendingCommands.removeFirst()
        }
        self.pendingCommands.append(payload)
      }
    }
  }

  private static func loadCachedSnapshot() -> CarPlayLibrarySnapshot? {
    guard let json = UserDefaults.standard.string(forKey: carPlayCacheDefaultsKey),
          let data = json.data(using: .utf8),
          let decoded = try? JSONDecoder().decode(CarPlayLibrarySnapshot.self, from: data) else {
      return nil
    }
    return decoded
  }

  private static func sfSymbolForPlaylistIcon(_ icon: String?) -> String {
    switch icon ?? "" {
    case "ellipse", "radio-button-on":
      return "play.circle.fill"
    case "arrow-down-circle":
      return "arrow.down.circle.fill"
    case "time":
      return "clock.fill"
    case "calendar":
      return "calendar"
    case "star":
      return "star.fill"
    case "videocam":
      return "video.fill"
    default:
      return "list.bullet"
    }
  }

  private static func formatSpeedLabel(_ speed: Double) -> String {
    let rounded = (speed * 100).rounded() / 100
    if abs(rounded - rounded.rounded()) < 0.01 {
      return String(format: "%.0fx", rounded)
    }
    if abs(rounded * 10 - (rounded * 10).rounded()) < 0.01 {
      return String(format: "%.1fx", rounded)
    }
    return String(format: "%.2fx", rounded)
  }

  private static func renderSpeedBadgeImage(speed: Double) -> UIImage {
    let label = formatSpeedLabel(speed)
    let size = CGSize(width: 44, height: 32)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 2.0
    format.opaque = false
    let renderer = UIGraphicsImageRenderer(size: size, format: format)
    return renderer.image { _ in
      let font = UIFont.monospacedDigitSystemFont(ofSize: 15, weight: .bold)
      let attrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: UIColor.label,
      ]
      let textSize = (label as NSString).size(withAttributes: attrs)
      let origin = CGPoint(
        x: (size.width - textSize.width) / 2,
        y: (size.height - textSize.height) / 2
      )
      (label as NSString).draw(at: origin, withAttributes: attrs)
    }.withRenderingMode(.alwaysTemplate)
  }
}

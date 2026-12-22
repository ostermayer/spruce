import CarPlay
import Foundation
import UIKit

public let spruceCarPlayEnsureRuntimeNotification = Notification.Name(
  "SpruceCarPlayEnsureRuntimeNotification"
)

/// Persisted flag recording whether this device has ever connected to a CarPlay head unit.
private let carPlayEverConnectedDefaultsKey = "spruce_carplay_ever_connected_v1"

/// Highest row count Spruce asks for in one CarPlay list.
private let maxListItemsCeiling = 120
/// Commands queued during a cold launch while JS is not listening yet.
private let maxQueuedCommands = 8
/// A tap older than this is stale by the time JS starts; running it would surprise the user.
private let maxQueuedCommandAgeSeconds: TimeInterval = 30

// MARK: - Active Pushed Detail Tracking

private enum ActiveDetailKind {
  case playlist(id: String)
  case podcast(id: String)
  case upNextAndChapters
}

private struct QueuedCommand {
  let payload: [String: Any]
  let queuedAt: TimeInterval
}

// MARK: - SpruceCarPlayManager

/// Templates, `interfaceController`, the snapshot and the JS handlers are main-thread only.
/// Only `isConnected` is read from other threads, through `connectionLock`.
public final class SpruceCarPlayManager: NSObject, CPNowPlayingTemplateObserver {
  public static let shared = SpruceCarPlayManager()

  private let connectionLock = NSLock()
  private var connected = false
  private var everConnected = false

  private var interfaceController: CPInterfaceController?
  private var tabBarTemplate: CPTabBarTemplate?
  private var unplayedTemplate: CPListTemplate?
  private var playlistsTemplate: CPListTemplate?
  private var podcastsTemplate: CPListTemplate?
  private var downloadsTemplate: CPListTemplate?

  private weak var activeDetailTemplate: CPListTemplate?
  private var activeDetailKind: ActiveDetailKind?

  private var snapshot: CarPlayLibrarySnapshot?
  private var pendingCommands: [QueuedCommand] = []

  public var onConnectionChange: ((Bool) -> Void)?
  public var onCommand: (([String: Any]) -> Void)?

  /// Safe from any thread (Expo calls the synchronous module functions on the JS thread).
  public var isConnected: Bool {
    connectionLock.lock()
    defer { connectionLock.unlock() }
    return connected
  }

  /// Safe from any thread; true once CarPlay has connected at least once on this device.
  public var hasEverConnected: Bool {
    connectionLock.lock()
    defer { connectionLock.unlock() }
    return everConnected
  }

  private override init() {
    super.init()
    CarPlaySnapshotCache.shared.removeLegacyDefaultsCache()
    let seenBefore = UserDefaults.standard.bool(forKey: carPlayEverConnectedDefaultsKey)
    self.everConnected = seenBefore
    if seenBefore {
      self.snapshot = CarPlaySnapshotCache.shared.load()
    } else {
      // Drop any pre-flag disk cache written by older versions while disconnected so removed
      // subscriptions can never appear on the first CarPlay connection after upgrading.
      CarPlaySnapshotCache.shared.clear()
    }
  }

  private func setConnected(_ value: Bool) {
    connectionLock.lock()
    connected = value
    connectionLock.unlock()
  }

  private func markEverConnected() {
    var needsPersist = false
    connectionLock.lock()
    if !everConnected {
      everConnected = true
      needsPersist = true
    }
    connectionLock.unlock()
    if needsPersist {
      UserDefaults.standard.set(true, forKey: carPlayEverConnectedDefaultsKey)
    }
  }

  // MARK: - Scene Connection Lifecycle

  public func connect(interfaceController: CPInterfaceController) {
    DispatchQueue.main.async {
      self.interfaceController = interfaceController
      let hadConnectedBefore = self.hasEverConnected
      self.markEverConnected()
      self.setConnected(true)
      if hadConnectedBefore && self.snapshot == nil {
        self.snapshot = CarPlaySnapshotCache.shared.load()
      }
      CarPlayArtworkCache.shared.updateDisplayScale(
        interfaceController.carTraitCollection.displayScale
      )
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
      self.setConnected(false)
      // A tap queued before JS started must not start playback on the phone after the car is gone.
      self.pendingCommands.removeAll()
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
      let now = ProcessInfo.processInfo.systemUptime
      let fresh = self.pendingCommands.filter { now - $0.queuedAt <= maxQueuedCommandAgeSeconds }
      self.pendingCommands.removeAll()
      for cmd in fresh {
        handler(cmd.payload)
      }
    }
  }

  // MARK: - JS -> Native Updates

  public func updateLibrarySnapshot(json: String) -> Bool {
    guard let data = json.data(using: .utf8),
          let decoded = Self.decode(CarPlayLibrarySnapshot.self, from: data) else {
      return false
    }

    CarPlaySnapshotCache.shared.store(json: data, snapshot: decoded)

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
          let decoded = Self.decode(CarPlayNowPlayingPayload.self, from: data) else {
      return false
    }

    DispatchQueue.main.async {
      let previous = self.snapshot?.nowPlaying
      self.snapshot?.nowPlaying = decoded
      if self.interfaceController != nil {
        self.applyNowPlayingButtons()
        // The 4 root list tabs only depend on currentEpisodeId and isPlaying (for row playing indicators).
        // Skip full 4-tab rebuilds on speed, star, chapter, or position metadata updates.
        let playbackIdentityChanged =
          previous?.episodeId != decoded.episodeId ||
          previous?.isPlaying != decoded.isPlaying
        if playbackIdentityChanged {
          self.applySnapshotToTemplates()
        } else if case .upNextAndChapters = self.activeDetailKind {
          let detailChanged =
            !Self.chaptersEqual(previous?.chapters ?? [], decoded.chapters) ||
            previous?.upNextEpisodeIds != decoded.upNextEpisodeIds
          if detailChanged {
            self.refreshActiveDetailTemplateIfVisible()
          }
        }
      }
    }
    return true
  }

  public func showNowPlaying() -> Bool {
    DispatchQueue.main.async {
      self.pushNowPlayingTemplateIfNeeded()
    }
    return isConnected
  }

  /// Returns nil (and logs why) so JS keeps the payload and sends it again on the next change.
  private static func decode<T: Decodable>(_ type: T.Type, from data: Data) -> T? {
    do {
      return try JSONDecoder().decode(type, from: data)
    } catch {
      carPlayLogger.error("Rejected CarPlay payload \(String(describing: type), privacy: .public): \(String(describing: error), privacy: .public)")
      return nil
    }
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

  /// The head unit's own limit wins, even when it is small.
  private func maxItemsAllowed() -> Int {
    return max(1, min(CPListTemplate.maximumItemCount, maxListItemsCeiling))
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

  /// `source` marks the rows of the Up Next list ("up_next"), so a tap there keeps the queue.
  private func buildEpisodeListItems(
    episodeIds: [String],
    snapshot snap: CarPlayLibrarySnapshot,
    playlistId: String?,
    source: String? = nil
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
          var payload: [String: Any] = [
            "type": "play_episode",
            "episodeId": ep.id,
          ]
          if let source = source {
            payload["source"] = source
          }
          self.emitCommand(payload)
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
    let caps = CarPlayChapterUpNextCaps(
      limit: maxItemsAllowed(),
      chapterCount: snap.nowPlaying.chapters.count,
      upNextCount: snap.nowPlaying.upNextEpisodeIds.count
    )

    if caps.chapters > 0 {
      let chapterItems = snap.nowPlaying.chapters.prefix(caps.chapters).map { ch in
        makeChapterItem(ch, episodeId: snap.nowPlaying.episodeId)
      }
      sections.append(CPListSection(items: chapterItems, header: "Chapters", sectionIndexTitle: nil))
    }

    if caps.upNext > 0 {
      let upNextItems = buildEpisodeListItems(
        episodeIds: Array(snap.nowPlaying.upNextEpisodeIds.prefix(caps.upNext)),
        snapshot: snap,
        playlistId: nil,
        source: "up_next"
      )
      if !upNextItems.isEmpty {
        sections.append(CPListSection(items: upNextItems, header: "Up Next", sectionIndexTitle: nil))
      }
    }

    return sections
  }

  /// The row carries the episode it was built for, so JS can ignore a tap that lands after the
  /// player has moved on to the next episode.
  private func makeChapterItem(_ ch: CarPlayChapterPayload, episodeId: String?) -> CPListItem {
    let item = CPListItem(
      text: ch.title,
      detailText: ch.subtitle,
      image: UIImage(systemName: "bookmark.circle")
    )
    var payload: [String: Any] = [
      "type": "select_chapter",
      "chapterStartMs": ch.startMs,
    ]
    if let episodeId = episodeId {
      payload["episodeId"] = episodeId
    }
    item.handler = { [weak self] _, completion in
      self?.emitCommand(payload)
      self?.popToNowPlayingTemplateIfPresent()
      completion()
    }
    return item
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
        if self.pendingCommands.count >= maxQueuedCommands {
          self.pendingCommands.removeFirst()
        }
        let queuedAt = ProcessInfo.processInfo.systemUptime
        self.pendingCommands.append(QueuedCommand(payload: payload, queuedAt: queuedAt))
      }
    }
  }

  private static func chaptersEqual(
    _ lhs: [CarPlayChapterPayload],
    _ rhs: [CarPlayChapterPayload]
  ) -> Bool {
    guard lhs.count == rhs.count else { return false }
    for (a, b) in zip(lhs, rhs) {
      if a.title != b.title || a.startMs != b.startMs || a.subtitle != b.subtitle {
        return false
      }
    }
    return true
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

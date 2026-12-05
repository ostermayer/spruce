import Foundation

// MARK: - Codable Models (matched 1:1 with src/engine/carplay/carplayModel.ts)
//
// Each `init(from:)` lives in an extension so the memberwise initializers stay available.
// Scalar fields fall back to a safe default, so one missing key or a JSON `null` (JS writes NaN
// as null) no longer rejects the whole snapshot.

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
  var episodeIds: [String]
}

struct CarPlayPodcastPayload: Codable {
  let id: String
  let title: String
  let subtitle: String
  let artworkUrl: String?
  var episodeIds: [String]
}

struct CarPlayNowPlayingPayload: Codable {
  let episodeId: String?
  let title: String?
  let podcastTitle: String?
  let isPlaying: Bool
  let playbackSpeed: Double
  let isStarred: Bool
  let chapters: [CarPlayChapterPayload]
  var upNextEpisodeIds: [String]
}

struct CarPlayLibrarySnapshot: Codable {
  let unplayedPlaylistId: String
  var unplayedEpisodeIds: [String]
  var downloadedEpisodeIds: [String]
  var playlists: [CarPlayPlaylistPayload]
  var podcasts: [CarPlayPodcastPayload]
  var episodes: [String: CarPlayEpisodePayload]
  var nowPlaying: CarPlayNowPlayingPayload
}

private extension KeyedDecodingContainer {
  func value<T: Decodable>(_ key: Key, or fallback: T) throws -> T {
    return try decodeIfPresent(T.self, forKey: key) ?? fallback
  }
}

extension CarPlayChapterPayload {
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    title = try c.value(.title, or: "Chapter")
    startMs = try c.value(.startMs, or: 0)
    subtitle = try c.decodeIfPresent(String.self, forKey: .subtitle)
  }
}

extension CarPlayEpisodePayload {
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    podcastId = try c.value(.podcastId, or: "")
    title = try c.value(.title, or: "")
    subtitle = try c.value(.subtitle, or: "")
    artworkUrl = try c.decodeIfPresent(String.self, forKey: .artworkUrl)
    progress = try c.value(.progress, or: 0)
    isPlayed = try c.value(.isPlayed, or: false)
    isDownloaded = try c.value(.isDownloaded, or: false)
    isStarred = try c.value(.isStarred, or: false)
    isExplicit = try c.value(.isExplicit, or: false)
  }
}

extension CarPlayPlaylistPayload {
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    name = try c.value(.name, or: "")
    subtitle = try c.value(.subtitle, or: "")
    icon = try c.decodeIfPresent(String.self, forKey: .icon)
    isSmart = try c.value(.isSmart, or: false)
    episodeIds = try c.value(.episodeIds, or: [])
  }
}

extension CarPlayPodcastPayload {
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    title = try c.value(.title, or: "")
    subtitle = try c.value(.subtitle, or: "")
    artworkUrl = try c.decodeIfPresent(String.self, forKey: .artworkUrl)
    episodeIds = try c.value(.episodeIds, or: [])
  }
}

extension CarPlayNowPlayingPayload {
  static let idle = CarPlayNowPlayingPayload(
    episodeId: nil,
    title: nil,
    podcastTitle: nil,
    isPlaying: false,
    playbackSpeed: 1.0,
    isStarred: false,
    chapters: [],
    upNextEpisodeIds: []
  )

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    episodeId = try c.decodeIfPresent(String.self, forKey: .episodeId)
    title = try c.decodeIfPresent(String.self, forKey: .title)
    podcastTitle = try c.decodeIfPresent(String.self, forKey: .podcastTitle)
    isPlaying = try c.value(.isPlaying, or: false)
    playbackSpeed = try c.value(.playbackSpeed, or: 1.0)
    isStarred = try c.value(.isStarred, or: false)
    chapters = try c.value(.chapters, or: [])
    upNextEpisodeIds = try c.value(.upNextEpisodeIds, or: [])
  }
}

extension CarPlayLibrarySnapshot {
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    unplayedPlaylistId = try c.value(.unplayedPlaylistId, or: "pl_unplayed")
    unplayedEpisodeIds = try c.value(.unplayedEpisodeIds, or: [])
    downloadedEpisodeIds = try c.value(.downloadedEpisodeIds, or: [])
    playlists = try c.value(.playlists, or: [])
    podcasts = try c.value(.podcasts, or: [])
    episodes = try c.value(.episodes, or: [:])
    nowPlaying = try c.value(.nowPlaying, or: .idle)
  }

  /// A smaller copy for the cold-launch cache: at most `maxIds` ids per list, and only the
  /// episodes those lists still reference.
  func trimmedForCache(maxIdsPerList maxIds: Int) -> CarPlayLibrarySnapshot {
    var trimmed = self
    trimmed.unplayedEpisodeIds = Array(unplayedEpisodeIds.prefix(maxIds))
    trimmed.downloadedEpisodeIds = Array(downloadedEpisodeIds.prefix(maxIds))
    trimmed.playlists = playlists.map { playlist in
      var copy = playlist
      copy.episodeIds = Array(playlist.episodeIds.prefix(maxIds))
      return copy
    }
    trimmed.podcasts = podcasts.map { podcast in
      var copy = podcast
      copy.episodeIds = Array(podcast.episodeIds.prefix(maxIds))
      return copy
    }
    trimmed.nowPlaying.upNextEpisodeIds = Array(nowPlaying.upNextEpisodeIds.prefix(maxIds))
    let kept = trimmed.referencedEpisodeIds()
    trimmed.episodes = episodes.filter { kept.contains($0.key) }
    return trimmed
  }

  func referencedEpisodeIds() -> Set<String> {
    var ids = Set(unplayedEpisodeIds + downloadedEpisodeIds + nowPlaying.upNextEpisodeIds)
    for playlist in playlists { ids.formUnion(playlist.episodeIds) }
    for podcast in podcasts { ids.formUnion(podcast.episodeIds) }
    if let current = nowPlaying.episodeId { ids.insert(current) }
    return ids
  }
}

// MARK: - List Limits

/// Rows given to Chapters and to Up Next in one list of `limit` rows. Up Next keeps up to half
/// the list when it has items, so a long chapter list never hides the queue.
struct CarPlayChapterUpNextCaps: Equatable {
  let chapters: Int
  let upNext: Int

  init(limit: Int, chapterCount: Int, upNextCount: Int) {
    let safeLimit = max(0, limit)
    let upNextReserve = upNextCount > 0 ? min(upNextCount, safeLimit / 2) : 0
    chapters = min(max(0, chapterCount), safeLimit - upNextReserve)
    upNext = min(max(0, upNextCount), safeLimit - chapters)
  }
}

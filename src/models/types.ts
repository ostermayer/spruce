/**
 * Core domain models for Pine Podcast Player.
 * Architecture inspired by AntennaPod's clean separation of Feed, FeedItem, Chapter,
 * Transcript, Download, and Sync models, extended with Downcast's power-user
 * Smart Playlists, Per-Podcast Overrides, Bookmarks, Gestures, Adaptive Refresh,
 * and Pear / Holepunch zero-server P2P Sync.
 */

import type {
  ValueBlock,
  ValueRecipient,
  ValueRecipientType,
  ValueSplitAllocation,
} from '../engine/v4v/value4value';
import { DEFAULT_PRIORITY_VALUE } from '../engine/library/podcastPriority';
import { DEFAULT_TEXT_SIZES, type TextSizes } from '../theme/textScale';

export type {
  ValueBlock,
  ValueRecipient,
  ValueRecipientType,
  ValueSplitAllocation,
};

export type MediaType = 'audio' | 'video';

export type AutoDownloadMode =
  | 'global'
  | 'off'
  | 'latest_1'
  | 'latest_3'
  | 'latest_5'
  | 'all_new';

export type AutoDeletePlayedMode =
  | 'global'
  | 'never'
  | 'immediately'
  | 'after_24h'
  | 'after_7d'
  | 'after_30d';

export type EpisodesToKeepMode =
  | 'global'
  | 'all_unplayed'
  | 'all'
  | '1'
  | '2'
  | '3'
  | '5'
  | '10'
  | '20';

export type DownloadStatus =
  | 'not_downloaded'
  | 'queued'
  | 'downloading'
  | 'downloaded'
  | 'failed';

export type PlayStatus = 'unplayed' | 'in_progress' | 'played';

export type ThemePreference = 'system' | 'light' | 'dark' | 'oled' | 'forest' | 'sepia';
export type AccentTintId =
  | 'slate'
  | 'ocean'
  | 'pine'
  | 'crimson'
  | 'overcast'
  | 'bitcoin'
  | 'violet'
  | 'coral'
  | 'teal';
export type SmartSpeedLevel = 'gentle' | 'balanced' | 'strong';
export type SmartSkipMode = 'auto' | 'manual' | 'off';

export type RowDensity = 'compact' | 'comfortable';

export type EpisodeListSize = 0 | 1 | 2 | 3;

export type DefaultOpenScreen =
  | { type: 'podcasts' }
  | { type: 'playlist'; playlistId: string };

export const DEFAULT_OPEN_SCREEN: DefaultOpenScreen = {
  type: 'playlist',
  playlistId: 'pl_unplayed',
};

export interface DownloadTransferMetrics {
  progress: number;
  bytesWritten: number;
  totalBytes: number;
  startedAtMs: number;
}

export type PodcastSortOrder =
  | 'title_asc'
  | 'unplayed_desc'
  | 'recent_desc'
  | 'priority_asc';

export type EpisodeSortOrder =
  | 'newest_first'
  | 'oldest_first'
  | 'shortest_first'
  | 'longest_first';

export type PlaylistSortOrder =
  | 'newest_first'
  | 'oldest_first'
  | 'priority_then_newest'
  | 'priority_then_oldest'
  | 'shortest_first'
  | 'longest_first'
  | 'podcast_title'
  | 'manual';

export interface Chapter {
  id: string;
  startMs: number;
  endMs?: number;
  title: string;
  href?: string;
  imageUrl?: string;
}

/**
 * The file embedded (ID3) chapters were read from: a download or an imported file. Their times
 * belong to that file only, since another download may carry other ad breaks. `partial`: a
 * parser limit cut the tag, so the list is for display only.
 */
export type FileChapterSource = {
  kind: 'file';
  uri: string;
  sizeBytes: number;
  downloadedAt?: number;
  partial?: true;
};

export type ChapterSource = FileChapterSource | { kind: 'json'; needsRefresh?: true };

export interface TranscriptCue {
  startMs: number;
  endMs: number;
  speaker?: string;
  text: string;
}

export interface EpisodeBookmark {
  id: string;
  episodeId: string;
  positionMs: number;
  note: string;
  createdAt: number;
}

export interface EpisodeContentLink {
  href: string;
  label?: string;
  /**
   * A YouTube or Spotify page the item gave as a `podcast:alternateEnclosure` source, not a
   * `podcast:contentLink`: Watch Video ranks it above the item's `<link>`, as the server does.
   */
  alternate?: true;
}

export interface PodcastOverrideSettings {
  autoDownload: AutoDownloadMode;
  episodesToKeep: EpisodesToKeepMode;
  autoDeletePlayed: AutoDeletePlayedMode;
  playbackSpeed: number | null; // null = use global
  voiceBoost?: boolean | null; // null/undefined = use global
  smartSpeed?: boolean | null; // null/undefined = use global
  smartSkipMode?: SmartSkipMode | null; // null/undefined = use global ('auto' | 'manual' | 'off')
  smartSkip?: boolean | null; // legacy boolean override kept for backward compatibility
  skipIntroSeconds: number | null; // null = use global
  skipOutroSeconds: number | null; // null = use global
  skipBackwardSeconds: number | null; // null = use global
  skipForwardSeconds: number | null; // null = use global
  episodeSortOrder: EpisodeSortOrder;
  notificationsEnabled: boolean;
  // Priority level 1 (Top) to 7 (Last); any other stored number reads as Normal (5).
  // Read it through `priorityRank` / `priorityLevelOf` in engine/library/podcastPriority.
  priority: number;
  customArtworkUrl?: string;
  username?: string;
  hasPassword?: boolean; // Password itself lives in expo-secure-store, never SQLite
}

/** Strict nullable-boolean sanitizer shared across DB hydration, backups, Pear sync, and rule resolution. */
export function normalizeNullableBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export interface Podcast {
  id: string;
  feedUrl: string;
  title: string;
  author: string;
  description: string;
  artworkUrl: string;
  link?: string;
  language?: string;
  categories: string[];
  explicit: boolean;
  /** A local show for individual episodes saved without subscribing (ADR-054). */
  notSubscribed?: boolean;
  isImportedMedia?: boolean; // Downcast local audio/video import container
  lastRefreshedAt: number;
  artworkUpdatedAt?: number;
  nextRefreshAt?: number; // Adaptive per-podcast background refresh schedule
  consecutiveErrors?: number; // Exponential backoff counter
  estimatedCadenceMs?: number; // Inferred release cadence (daily/weekly/dormant)
  subscribedAt: number; // When the show was subscribed here: the "Newest only" backlog line
  /**
   * A membership time later than `subscribedAt`: a Pear peer's re-subscribe, or when a gPodder
   * pull added a show whose backlog starts earlier. Membership only, never the backlog line.
   */
  peerSubscribedAt?: number;
  /**
   * Local only: the row was saved without its episodes (a subscribe before its episode write,
   * an offline restore). The write that first stores episodes clears it.
   */
  awaitingFirstEpisodes?: boolean;
  updatedAt?: number;
  etag?: string;
  lastModified?: string;
  fundingUrl?: string;
  fundingLabel?: string;
  valueBlock?: ValueBlock;
  settings: PodcastOverrideSettings;
}

export interface Episode {
  id: string;
  podcastId: string;
  guid: string;
  title: string;
  description: string;
  descriptionHtml?: string;
  pubDate: number; // Unix epoch ms (0 if unknown)
  durationMs: number;
  positionMs: number;
  mediaUrl: string;
  mediaType: MediaType;
  mimeType: string;
  fileSizeBytes: number;
  alternateMediaUrl?: string; // Dual-format Audio/Video RSS or Podcasting 2.0 alternateEnclosure
  alternateMediaType?: MediaType;
  alternateMimeType?: string;
  contentLinks?: EpisodeContentLink[]; // Podcasting 2.0 <podcast:contentLink> URLs
  artworkUrl?: string;
  link?: string;
  season?: number;
  episodeNumber?: number;
  episodeType?: 'full' | 'trailer' | 'bonus';
  explicit?: boolean;
  isPlayed: boolean;
  playedAt?: number;
  isStarred: boolean;
  downloadStatus: DownloadStatus;
  downloadProgress: number; // 0..1
  downloadedAutomatically?: boolean; // Distinguishes auto-cache from user manual downloads
  localFileUri?: string;
  downloadedAt?: number;
  downloadError?: string;
  chaptersUrl?: string;
  chapters: Chapter[];
  /** A file or a fetched JSON list. Inline feed chapters have no separate source. */
  chaptersSource?: ChapterSource;
  transcriptUrl?: string;
  transcriptType?: string;
  valueBlock?: ValueBlock;
  bookmarks: EpisodeBookmark[];
  isArchived?: boolean;
  updatedAt?: number;
  /**
   * When the listener last touched the episode in a way that is not synced (queuing it).
   * Local only, never a sync revision: it must not beat a peer's played state.
   */
  listenerTouchedAt?: number;
  addedAt: number;
}

export type PlaylistMatchMode = 'all' | 'any';

export type PlaylistPlayStatusFilter =
  | 'any'
  | 'unplayed'
  | 'in_progress'
  | 'unplayed_or_in_progress'
  | 'played';

export type PlaylistDownloadFilter = 'any' | 'downloaded' | 'not_downloaded';

export type PlaylistMediaFilter = 'any' | 'audio' | 'video';

export type PlaylistStarredFilter = 'any' | 'starred' | 'unstarred';

export type PlaylistAgeFilter = 'any' | '24h' | '7d' | '30d' | '90d';

export type PlaylistDurationFilter =
  | 'any'
  | 'under_15m'
  | 'under_30m'
  | 'under_60m'
  | 'over_60m';

export type PlaylistPodcastScope = 'all' | 'include' | 'exclude';

export interface SmartPlaylistRules {
  matchMode: PlaylistMatchMode;
  podcastScope: PlaylistPodcastScope;
  podcastIds: string[];
  playStatus: PlaylistPlayStatusFilter;
  downloadStatus: PlaylistDownloadFilter;
  mediaType: PlaylistMediaFilter;
  starred: PlaylistStarredFilter;
  age: PlaylistAgeFilter;
  duration: PlaylistDurationFilter;
  maxEpisodes: number | null; // null = unlimited
  autoDownloadMatching: boolean;
}

export interface Playlist {
  id: string;
  name: string;
  icon: string; // Ionicons icon name
  isSmart: boolean;
  isBuiltIn?: boolean;
  sortOrder: PlaylistSortOrder;
  continuousPlay: boolean;
  rules?: SmartPlaylistRules;
  manualEpisodeIds: string[]; // ordered IDs for manual playlists
  displayOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface CloudBackupCategoryStatus {
  enabled: boolean;
  lastBackedUpAt: number | null;
  lastRestoredAt: number | null;
}

export interface CloudBackupConfig {
  settings: CloudBackupCategoryStatus;
  episodes: CloudBackupCategoryStatus;
  podcasts: CloudBackupCategoryStatus;
  playlists: CloudBackupCategoryStatus;
}

export type CloudBackupCategory = keyof CloudBackupConfig;

export interface PearSyncConfig {
  enabled: boolean;
  deviceId: string;
  deviceName: string;
  hasSyncKey: boolean; // Key itself is persisted securely in expo-secure-store
  lastSyncedAt: number | null;
}

export type GPodderServerType = 'gpodder' | 'nextcloud';

export interface GPodderSyncConfig {
  enabled: boolean;
  serverType: GPodderServerType;
  serverUrl: string;
  username: string;
  hasPassword: boolean; // Password itself lives in expo-secure-store
  deviceId: string;
  lastSyncedAt: number | null;
  lastSubscriptionsTimestamp: number;
  lastActionsTimestamp: number;
}

export interface SyncEpisodeAction {
  id: string;
  podcastUrl: string;
  episodeUrl: string;
  guid?: string;
  action: 'play' | 'download' | 'delete' | 'new';
  timestamp: string; // ISO-8601 UTC
  started?: number; // seconds
  position?: number; // seconds
  total?: number; // seconds
  synced: boolean;
}

export interface PendingSubscriptionDelta {
  feedUrl: string;
  op: 'add' | 'remove';
  timestamp: number;
}

export interface GlobalSettings {
  // Appearance & Downcast Layout
  theme: ThemePreference;
  accentTint: AccentTintId;
  defaultOpenScreen: DefaultOpenScreen;
  rowDensity: RowDensity;
  episodeListSize: EpisodeListSize; // 0 = minimal, 1 = 1-line desc, 2 = 3-line desc, 3 = 5-line full
  podcastsSortOrder: PodcastSortOrder;
  showEpisodeDescriptions: boolean;
  showTabBadges: boolean;
  showRemainingTime: boolean;
  /** Text Size per area, in percent. Backed up like the theme; never sent by Device Sync. */
  textSizes: TextSizes;

  // Refresh & Downloads
  autoRefreshIntervalMinutes: number; // 0 = manual, 15, 30, 60, 120, 180, 360, 720, 1440
  wifiOnlyRefresh: boolean;
  adaptiveRefreshEnabled: boolean; // Battery-friendly cadence prediction & backoff
  autoDownloadDefault: Exclude<AutoDownloadMode, 'global'>;
  playableDownloads: boolean;
  concurrentDownloads: number; // 1 | 2 | 3
  downloadQueuePaused: boolean;
  wifiOnlyDownloads: boolean;
  wifiOnlyStreaming: boolean;
  episodesToKeepDefault: Exclude<EpisodesToKeepMode, 'global'>;
  autoDeletePlayedDefault: Exclude<AutoDeletePlayedMode, 'global'>;

  // Playback
  defaultPlaybackSpeed: number; // 0.5 .. 2.0 (audio) / 3.0 (video)
  voiceBoost: boolean; // Studio broadcast vocal mastering (EQ + 3:1 compressor + -1 dBFS limiter)
  smartSpeed: boolean; // Overcast-style real-time dead-air / silence trimming
  smartSkipMode: SmartSkipMode; // 'auto' (default) | 'manual' (player button) | 'off'
  smartSkip?: boolean; // legacy boolean kept for backward compatibility with older backups
  smartSpeedLevel: SmartSpeedLevel; // 'gentle' (default, natural) | 'balanced' | 'strong'
  smartSpeedSavedSeconds: number; // Cumulative seconds saved by Smart Speed
  speedCyclePresets: number[];
  skipBackwardSeconds: number;
  skipForwardSeconds: number;
  resumeBackSeconds: number;
  defaultSkipIntroSeconds: number;
  defaultSkipOutroSeconds: number;
  continuousPlayback: boolean;
  loopLists: boolean;
  priorityPlay: boolean;
  forceLandscapeVideo: boolean;
  lockScreenArtwork: boolean;
  showActionsButton: boolean;
  showSkipButtonsOnPlayer: boolean;
  remoteMediaSkip: boolean;
  volumeAdjustment: number; // -3 .. +3
  localEpisodesSort: 'date_asc' | 'date_desc';
  discoveryRegion: string;
  markPlayedThresholdPercent: number;
  gesturesEnabled: boolean;
  singleFingerSwipeSkip: boolean;
  hapticFeedback: boolean;
  /** Super Search: send only the typed words to Spruce for related terms when online. */
  superSearch: boolean;

  // Automatic OS Cloud Backup (iOS iCloud Backup & Android Google Auto Backup — lost-phone recovery)
  cloudBackup: CloudBackupConfig;

  // Zero-server P2P Sync (Pear / Holepunch — Primary)
  pearSync: PearSyncConfig;

  // Optional legacy gPodder / Nextcloud Sync
  gpodder: GPodderSyncConfig;
}

export type SleepTimerMode =
  | { type: 'off' }
  | { type: 'duration'; endsAtMs: number; durationMinutes: number }
  | { type: 'end_of_episode' }
  | { type: 'end_of_chapter' };

export interface DirectoryPodcast {
  id: string;
  title: string;
  author: string;
  artworkUrl: string;
  feedUrl: string;
  genres: string[];
  episodeCount?: number;
  description?: string;
  explicit?: boolean;
  hasVideo?: boolean;
  newestItemPublishTime?: number;
  valueBlock?: ValueBlock;
  source?: 'podcastindex' | 'itunes' | 'fyyd';
}

export interface ListeningStatEntry {
  podcastId: string;
  totalListenedSeconds: number;
  episodesCompleted: number;
  lastListenedAt: number;
}

export interface DiagnosticLogEntry {
  id: string;
  timestamp: number;
  level: 'info' | 'warn' | 'error';
  category: string;
  message: string;
}

export const AUDIO_MIN_SPEED = 0.5;
export const AUDIO_MAX_SPEED = 2.0; // Expo SDK 58 expo-audio native rate ceiling on iOS & Android
export const VIDEO_MAX_SPEED = 3.0; // Expo SDK 58 expo-video supports up to 16x

export const DEFAULT_PODCAST_SETTINGS: PodcastOverrideSettings = {
  autoDownload: 'global',
  episodesToKeep: 'global',
  autoDeletePlayed: 'global',
  playbackSpeed: null,
  voiceBoost: null,
  smartSpeed: null,
  smartSkipMode: null,
  skipIntroSeconds: null,
  skipOutroSeconds: null,
  skipBackwardSeconds: null,
  skipForwardSeconds: null,
  episodeSortOrder: 'newest_first',
  notificationsEnabled: false,
  priority: DEFAULT_PRIORITY_VALUE,
};

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = {
  theme: 'system',
  accentTint: 'slate',
  defaultOpenScreen: DEFAULT_OPEN_SCREEN,
  rowDensity: 'compact',
  episodeListSize: 2,
  podcastsSortOrder: 'recent_desc',
  showEpisodeDescriptions: true,
  showTabBadges: false,
  showRemainingTime: true,
  textSizes: DEFAULT_TEXT_SIZES,

  autoRefreshIntervalMinutes: 30,
  wifiOnlyRefresh: false,
  adaptiveRefreshEnabled: true,
  autoDownloadDefault: 'latest_1',
  playableDownloads: true,
  concurrentDownloads: 2,
  downloadQueuePaused: false,
  wifiOnlyDownloads: true,
  wifiOnlyStreaming: false,
  episodesToKeepDefault: 'all_unplayed',
  autoDeletePlayedDefault: 'after_24h',

  defaultPlaybackSpeed: 1.0,
  voiceBoost: true,
  smartSpeed: true,
  smartSkipMode: 'auto',
  smartSpeedLevel: 'gentle',
  smartSpeedSavedSeconds: 0,
  speedCyclePresets: [1.0, 1.25, 1.5, 1.75, 2.0],
  skipBackwardSeconds: 15,
  skipForwardSeconds: 30,
  resumeBackSeconds: 3,
  defaultSkipIntroSeconds: 0,
  defaultSkipOutroSeconds: 0,
  continuousPlayback: true,
  loopLists: false,
  priorityPlay: true,
  forceLandscapeVideo: false,
  lockScreenArtwork: true,
  showActionsButton: false,
  showSkipButtonsOnPlayer: false,
  remoteMediaSkip: true,
  volumeAdjustment: 0,
  localEpisodesSort: 'date_asc',
  discoveryRegion: 'us',
  markPlayedThresholdPercent: 95,
  gesturesEnabled: true,
  singleFingerSwipeSkip: false,
  hapticFeedback: true,
  superSearch: true,

  cloudBackup: {
    settings: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
    episodes: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
    podcasts: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
    playlists: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
  },

  pearSync: {
    enabled: false,
    deviceId: '',
    deviceName: 'Spruce Mobile',
    hasSyncKey: false,
    lastSyncedAt: null,
  },

  gpodder: {
    enabled: false,
    serverType: 'gpodder',
    serverUrl: 'https://gpodder.net',
    username: '',
    hasPassword: false,
    deviceId: '',
    lastSyncedAt: null,
    lastSubscriptionsTimestamp: 0,
    lastActionsTimestamp: 0,
  },
};

export function getEpisodePlayStatus(episode: Episode): PlayStatus {
  if (episode.isPlayed) return 'played';
  if (episode.positionMs > 0) return 'in_progress';
  return 'unplayed';
}

/**
 * Central Pine State Store (Zustand).
 * Coordinates:
 *  - Serialized SQLite persistence (zero cascade-delete, narrow updates, schema migrations)
 *  - Unified native Audio + Video playback controller with generation-token race protection
 *  - Pear / Holepunch zero-server P2P device sync (primary) + optional gPodder/Nextcloud sync
 *  - Adaptive per-podcast background & cold-start refresh with ETag/304 & local notifications
 *  - Bounded Wi-Fi-aware download queue, retention cleanup, Downcast smart playlists & bookmarks
 */

import { fetchPreviewFeed } from '../engine/discovery/previewModel';
import { normalizeBackupPodcast, restoredPodcastSettings } from '../engine/sync/backupValidation';
import {
  deferSubscription, type DeferredSubscription, hiddenShowIdsToRemove, hiddenShowRows, includeNewEpisodes, isSubscribedShow, keepLocalPlaylistEntries,
  promotionPlaylistRevisions, savedFeedParseOptions, syncsAsSubscription, visibleEpisodeIds,
} from '../engine/library/hiddenShows';
import { AppState, Platform } from 'react-native';
import { create } from 'zustand';
import { File, FileMode } from 'expo-file-system';
import { cacheChapterImages, isChapterImageMissing, releaseChapterImages, sweepUnusedChapterImages } from '../engine/storage/chapterImages';
import { localFileSize } from '../engine/storage/localFileSize';
import { ChapterAudio, createChapterLoader } from '../engine/parser/embeddedChapters';
import { chapterSkipRule, isEmbeddedChapter, PlayingFile } from '../engine/parser/chapterSource';
import { readLocalId3Chapters } from '../engine/parser/id3Readers';
import {
  AUDIO_MAX_SPEED,
  VIDEO_MAX_SPEED,
  CloudBackupCategory,
  CloudBackupConfig,
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PODCAST_SETTINGS,
  DiagnosticLogEntry,
  DownloadTransferMetrics,
  Episode,
  EpisodeBookmark,
  EpisodeListSize,
  GlobalSettings,
  ListeningStatEntry,
  MediaType,
  PendingSubscriptionDelta,
  Playlist,
  Podcast,
  PodcastOverrideSettings,
  SleepTimerMode,
  SmartSkipMode,
  SyncEpisodeAction,
  ValueBlock,
} from '../models/types';
import { PineDatabase } from '../engine/storage/database';
import { SecureSecrets } from '../engine/storage/secureSecrets';
import {
  isAnyCloudBackupEnabled,
  readCloudBackupSnapshot,
  shouldAutoRestoreCloudBackup,
  shouldScheduleCloudBackupForSettingsChange,
  writeCloudBackupSnapshot,
} from '../engine/storage/cloudBackup';
import { shouldAdoptRestoredCreditKey } from '../engine/storage/cloudBackupModel';
import { ArchivedEpisodeItem, getNotesWalletBalanceApi } from '../engine/notes/notesModel';
import {
  ARCHIVE_LINK_UNAVAILABLE_MESSAGE,
  archiveKeyForEpisode,
  archivePlaybackEpisodeId,
  archiveRecoveryKey,
  isArchivePlaybackEpisode,
  noteKeyForEpisode,
  withArchivePlaybackEpisode,
  withArchivePlaybackLink,
  withLatePlayedState,
} from '../engine/notes/archivePlayback';
import { ArchiveProgressKeeper } from '../engine/notes/archiveProgressKeeper';
import { archiveWalletTag } from '../engine/notes/walletTag';
import {
  ARCHIVE_PAYMENT_DUE_MESSAGE,
  ArchiveKeyChangedError,
  ArchiveLinkResult,
  ArchivePaymentDueError,
  currentArchiveLink,
  requireArchiveLink,
} from '../engine/notes/archiveLink';
import { walletEpoch } from '../engine/notes/walletEpoch';
import { restoredCopyArchiveKey } from '../engine/notes/archiveIdentity';
import {
  adTimesEpisodeFor,
  buildCaptureInputFromStoreEpisode,
  loadPersistedCreditKey,
  normalizeCreditKey,
  registerNotesWalletBackupCallback,
  usePineNotesStore,
} from '../engine/notes/notesService';
import { PodcastIndexCredentials } from '../engine/discovery/podcastIndexClient';
import {
  askFeedListings,
  searchDirectoryFeedUrls,
  getEnvPodcastIndexCredentials,
  isPrivateFeedUrl,
  lookupFreshPodcastArtwork,
  lookupPodcastIndexValueBlockDetailed,
  seedV4vNegativeCache,
  upgradeArtworkResolution,
  V4V_NEGATIVE_CACHE_TTL_MS,
} from '../engine/discovery/directoryService';
import { DirectoryShowIdentity } from '../engine/discovery/showIdentity';
import { createFeedListingService } from '../engine/discovery/feedListingService';
import type { ListingShow } from '../engine/discovery/feedListing';
import { onListedFeedsChange } from '../engine/discovery/listedFeeds';

import {
  exceedsStoredIdentityLimit,
  MAX_STORED_IDENTITIES,
  mergeDirectoryIdentities,
  parseStoredDirectoryIdentities,
  retainShowIdentity,
  identitiesAfterFeedMove,
} from '../engine/discovery/savedShowIdentities';
import {
  fetchAndParseFeed,
  fetchExternalChapters,
} from '../engine/parser/feedParser';
import {
  buildPodcastsMap,
  findEpisodeById,
  findPodcastById,
} from '../engine/library/lookupIndex';
import {
  createBuiltInPlaylists,
  DEFAULT_SMART_RULES,
  episodeMatchesSmartRules,
  evaluatePlaylist,
} from '../engine/playlists/smartPlaylistEngine';
import {
  clampSpeedForMediaType,
  planLibraryRetentionCleanup,
  resolveEffectivePlaybackRules,
  RetentionShield,
  retentionShieldIds,
  selectEpisodesForAutoDownload,
  selectInitialSubscribeDownloads,
  selectSmartPlaylistAutoDownloadIds,
} from '../engine/downloads/retentionRules';
import {
  cancelEpisodeDownload,
  canDownloadOnCurrentNetwork,
  canStreamOnCurrentNetwork,
  copyImportedMediaFile,
  deleteLocalMediaFile,
  deletePearStorageDirectory,
  downloadDirectMediaToLibrary,
  downloadEpisodeMedia,
  getMediaDirectoryUri,
  localFileExists,
  pauseEpisodeDownload,
  reconcileMediaDirectoryOnStartup,
  setMaxConcurrentDownloads,
  subscribeToNetworkState,
} from '../engine/downloads/downloadManager';
import {
  planRefreshedDownload,
  rebaseMediaUri,
  refreshedDownloadFields,
  selectTransfersToStop,
  shouldCommitDownload,
  shouldStopTransfersOnNetworkChange,
  TransferStopReason,
} from '../engine/downloads/transferPolicy';
import { refreshedFeedFields } from '../engine/parser/refreshedEpisode';
import {
  appendQueueEditLog,
  applyQueueEdit,
  compactQueueEdits,
  consumePinnedEpisode,
  dropQueuePins,
  EMPTY_QUEUE_EDIT_LOG,
  EMPTY_QUEUE_EDITS,
  isPlacedByListener,
  keepLiveQueueIds,
  QueueEditAction,
  queueEditActionsAfter,
  QueueEditLog,
  queueEditMarkForLoad,
  QueueEdits,
  recordQueueEditAction,
  reinsertQueueEpisode,
  replayQueueEdits,
  sanitizeQueueEdits,
} from '../engine/playback/queueEdits';
import { normalizeSmartSpeedLevel } from '../engine/playback/smartSpeedProfiles';
import { patchedTextSizes } from '../theme/textScale';
import {
  APP_SEEK_LANDING_LIMIT_MS,
  AppSeekMarker,
  consumeAppSeekForStatus,
  HeldEnd,
  heldEndAfterStatus,
  LastStatus,
  positionToSave,
  rewoundOutsideApp,
} from '../engine/playback/heldEnd';
import {
  compactRunIds,
  ContinuousNextSelection,
  needsUnplayedAtCommit,
  resolveContinuousNext,
  sanitizeRunIds,
} from '../engine/playback/showContinuation';
import { buildShowQueueIds } from '../engine/playback/showQueue';
import { hasNativeAlternateMedia } from '../engine/playback/videoSources';
import { requestBackgroundVideoLookup } from '../engine/playback/videoLookup';
import { sharedVideoLookup } from '../engine/playback/videoLookupService';
import {
  currentInlineTransport,
  InlineTransport,
  leaveInlineVideo,
  stopInlineVideo,
} from '../engine/playback/inlineYoutube';
import { planPlaylistStart } from '../engine/playback/playlistQueue';
import { NextEpisodeInput, upNextQueue } from '../engine/playback/queueSelection';
import {
  flushedProgress,
  holdAfterStatus,
  holdForClearedLoad,
  keepOnUnmark,
  PendingStart,
  pendingStartAfterSeek,
  pendingStartOf,
  playedMarkPosition,
  progressForSave,
  reachesPlayedThreshold,
  reachesSkipOutro,
  resolveStartPositionMs,
  SavedEndHold,
  settleStartPosition,
  startCheckFor,
} from '../engine/playback/startPosition';
import {
  GPodderMarkHold,
  gpodderPlaySeconds,
  liveMarkDurations,
  markHoldsPlayActions,
} from '../engine/playback/gpodderMarkHold';
import { KeptPlace, MarkedPlaces, restoredPlaceOnUnmark } from '../engine/playback/markedPlaces';
import { AUDIO_UPDATE_INTERVAL_MS, wantsPlayback } from '../engine/playback/playbackGuards';
import { canSeekInPlace, PendingPlaySlot } from '../engine/playback/pendingPlays';
import {
  AdvanceTarget,
  classifyExternalTransition,
  externalChangeIsListenerAction,
  classifyLoadFailure,
  advanceStillWanted,
  classifyLoadOutcome,
  CompletionMarks,
  completionMayAdvance,
  CompletionOutcome,
  completionRetentionShield,
  replacedEpisodeCleanup,
  isListenedForNotes,
  nextStillWanted,
  PlayedMarkTrigger,
  resolveResumeBackTargetMs,
  selfPauseSettled,
  StreamErrorMark,
  streamRecovered,
} from '../engine/playback/playbackTransitions';
import {
  clipBoundaryStep,
  clipEndsEpisode,
  clipStopMark,
  ClipStopMark,
  echoesClipStop,
  resumeClipEndMs,
} from '../engine/playback/clipWindow';
import {
  applyBulkPlayedState,
  appendPodcastOnce,
  boundedLearnedTime,
  captureDismissSnapshot,
  DISMISS_UNDO_WINDOW_MS,
  DismissSnapshot,
  isMembershipNotSaved,
  isReusedFeedAddress,
  isReusedFeedAddressError,
  learnedMembershipTime,
  LiveUnmark,
  raiseMembershipRowFirst,
  refreshNewEpisodeEffects,
  restoredArtworkPatch,
  refreshValidators,
  removeEpisodeFromPlaylists,
  restoredShowAnchors,
  reusedFeedAddressError,
  restoreDismissSnapshot,
  syncCarriesEpisodeStates,
  withEpisodesAddedDuringRefresh,
  withLiveShowSettings,
  withPeerSubscribedAt,
  withPlaylistPatch,
  withPodcastSettingsPatch,
} from '../engine/library/libraryEdits';
import {
  anchoredSubscribeTimes,
  countsAsUnplayed,
  getBacklogIndex,
  isBacklogEpisode,
  isConfirmedPlaybackStart,
  nextPlayedForToggle,
  withPlayTouch,
  withQueueTouch,
} from '../engine/library/backlog';
import {
  DEFAULT_PRIORITY_VALUE,
  isPriorityOnlyPatch,
  PodcastPriorityLevel,
  priorityValueOf,
} from '../engine/library/podcastPriority';
import {
  getNetworkDownloadBlockKind,
  isHlsStreamUrl,
  isNetworkDefinitelyCellular,
  NetworkBlockKind,
  SimpleNetworkState,
} from '../engine/downloads/networkPolicy';
import {
  audioController,
  getActiveChapterIndex,
  getNextChapter,
  getPreviousChapter,
  PlaybackStatusCallbackPayload,
} from '../engine/playback/audioController';
import {
  doesEpisodeAdDurationMatch,
  findActiveManualAdSegment,
  findContainingAdSegment,
  findRewoundAdSegment,
  findSmartSkipTarget,
  isSmartSkipSegmentDismissed,
  resolveEpisodeAdSegments,
  alignedFileKey,
  exactMatchApplies,
  resolveAlignedAdSegments,
  resolveAlignedContentHash,
  resolveDownloadDaiState,
  resolveExactAudioHash,
  resolveFallbackEpisodeAdSegments,
  SmartSkipDismissedRange,
  SmartSkipNotice,
  SmartSkipSegment,
} from '../engine/playback/smartSkip';
import {
  computeNextRefreshAtError,
  computeNextRefreshAtSuccess,
  selectDuePodcasts,
} from '../engine/refresh/adaptiveScheduler';
import {
  notifyNewEpisodes,
  setAppBadgeCount,
  setBackgroundRefreshExecutor,
  syncBackgroundRefreshRegistration,
} from '../engine/refresh/backgroundTask';
import { exportOpml, parseOpml } from '../engine/parser/opml';
import {
  applyRemoteActions,
  buildGPodderStateAction,
  buildPlayedStateActions,
  canonicalizeGPodderServerUrl,
  createSingleFlight,
  gpodderAddSubscribedAt,
  gpodderIdentityKey,
  GPodderPendingAdd,
  GPodderRemoteEpisodeAction,
  GPodderSyncResult,
  parsePineBackup,
  performGPodderSync,
  planAnchoredRemoteAdds,
  pruneAcknowledgedActions,
  RemoteActionContext,
  serializePineBackup,
} from '../engine/sync/gpodderSync';
import { isSameGPodderIdentity, unlockGPodderSecret } from '../engine/sync/gpodderCredentials';
import {
  buildLocalPearSnapshot,
  formatPearPairingLink,
  generatePearSyncKey,
  membershipSubscribedAt,
  mergePearSnapshots,
  parsePearPairingInput,
  PearMergeResult,
  PearSyncSnapshot,
} from '../engine/sync/pearSyncModel';
import {
  applyPearEpisodeStates,
  isMergeWinnerApplicable,
  shouldReseekLoadedPlayer,
} from '../engine/sync/pearApply';
import {
  LibrarySlice,
  mergeSyncTombstones,
  planHiddenShowRemoval,
  planUnsubscribe,
  reorderPlaylistsByIds,
  UnsubscribePlan,
  withLivePlaybackPosition,
} from '../engine/sync/libraryState';
import {
  applyRestoredState,
  movePendingStatesToFeed,
  normalizeRestoredStates,
  partitionEpisodeStates,
  PendingEpisodeState,
  pendingFromGPodderActions,
  pendingFromRestoreStates,
  pendingRestoreStates,
  prunePendingStates,
  feedUrlsOfRestoredShows,
  MovedShowRef,
  resolvePendingStates,
  skippedShowStatesTarget,
  statesOfSkippedShows,
} from '../engine/sync/pendingEpisodeStates';
import { pearSyncClient, PearSwarmStatus } from '../engine/sync/pearSyncClient';
import { registerHapticsEnabledGetter } from '../engine/utils/haptics';
import {
  extractCredentialsFromUrl,
  formatKilobytes,
  generateUid,
  IMPORTED_MEDIA_FEED_URL,
  normalizeFeedUrl,
  stableId,
} from '../engine/utils/formatters';

// How long a new show waits for its listing answer before its first downloads (ADR-047).
const FEED_LISTING_SUBSCRIBE_WAIT_MS = 4_000;

export const IMPORTED_MEDIA_PODCAST_ID = 'pod_imported_local_media';
/** Names no feed: logs stay free of the listener's library. */
const MEMBERSHIP_NOT_RESTORED_LOG =
  'Could not save a restored show membership time. The show stays as it was; restore again to retry.';

export interface PlaybackState {
  currentEpisodeId: string | null;
  queueEpisodeIds: string[];
  activePlaylistId: string | null;
  activeMediaType: MediaType;
  usingAlternateMedia: boolean;
  isPlaying: boolean;
  isBuffering: boolean;
  /**
   * Display only: the audio episode whose sound the listener waits for, or null. Only
   * `PlaybackLoading.tsx` (the loading sign of the row and the mini player) may read it. Taps,
   * listening time, Notes, sync, CarPlay and the lock screen use `isPlaying` and `isBuffering`.
   * The controller alone sets it, so its load, pause and stop clear it wherever they come from.
   */
  awaitingSoundEpisodeId: string | null;
  positionMs: number;
  durationMs: number;
  playbackSpeed: number;
  smartSpeedTrimming: boolean;
  sleepTimer: SleepTimerMode;
  sleepRemainingMs: number | null;
  clipEndMs: number | null;
  activeAdSegment: SmartSkipSegment | null;
  activePossibleAdSegment: SmartSkipSegment | null;
  lastSmartSkipNotice: SmartSkipNotice | null;
  playbackError: string | null;
}

export interface PearRuntimeState {
  status: PearSwarmStatus;
  peerCount: number;
  lastError: string | null;
}

export interface PineStoreState {
  initialized: boolean;
  isRefreshingAll: boolean;
  isRefreshingArtwork: boolean;
  refreshingPodcastIds: Record<string, boolean>;
  isSyncingGPodder: boolean;
  artworkCacheEpoch: number;
  podcastIndexConfigured: boolean;

  podcasts: Podcast[];
  episodes: Episode[];
  playlists: Playlist[];
  settings: GlobalSettings;
  /** Dedicated scalar updated by Smart Speed without cloning root `settings`. */
  smartSpeedSavedSeconds: number;
  stats: Record<string, ListeningStatEntry>;
  syncActions: SyncEpisodeAction[];
  subscriptionDeltas: PendingSubscriptionDelta[];
  tombstones: {
    unsubscribedFeeds: Record<string, number>;
    deletedPlaylists: Record<string, number>;
    deletedBookmarks: Record<string, number>;
  };
  logs: DiagnosticLogEntry[];
  /**
   * iTunes ids, GUIDs and feeds of shows added from a directory row, by podcast id, so the
   * Add tab still reads "Added" for a row under another feed URL. Device-only.
   */
  directoryIdentities: Record<string, DirectoryShowIdentity>;
  /** Bumped when the listed feed addresses change (ADR-047): screens that read feed privacy re-read it. */
  listedFeedsEpoch: number;

  // Dedicated high-frequency progress maps so downloads NEVER clone the episodes array
  downloadProgressById: Record<string, number>;
  downloadMetricsById: Record<string, DownloadTransferMetrics>;
  silentStreamCacheById: Record<string, boolean>;
  networkBlockKind: NetworkBlockKind;

  pearRuntime: PearRuntimeState;
  playback: PlaybackState;

  // Initialization & Logging
  initialize: (options?: { headless?: boolean }) => Promise<void>;
  flushLivePlaybackState: () => void;
  handleAppBackground: () => void;
  flushPearPushIfPending: () => void;
  resumeOrStartPearSync: () => Promise<void>;
  addLog: (level: DiagnosticLogEntry['level'], category: string, message: string) => void;
  clearLogs: () => Promise<void>;

  // Subscriptions & Adaptive Feed Refresh
  saveHiddenEpisode: (
    parsed: { podcast: Podcast; episodes: Episode[] },
    episodeId: string,
    directoryIdentity?: DirectoryShowIdentity
  ) => Promise<string | null>;
  sweepHiddenShows: () => Promise<void>;
  subscribeToFeed: (
    feedUrl: string,
    credentials?: { username?: string; password?: string },
    options?: {
      suppressSyncDelta?: boolean;
      fallbackArtworkUrl?: string;
      fallbackValueBlock?: ValueBlock;
      skipAutoDownload?: boolean;
      /**
       * Subscribe time a peer or a backup recorded: the backlog line and membership start
       * there. A show already here keeps its line; only its membership may rise.
       */
      remoteSubscribedAt?: number;
      /** A backup's membership time, later than `remoteSubscribedAt`; never the backlog line. */
      remotePeerSubscribedAt?: number;
      /**
       * A gPodder add: the backlog line starts here when every episode is dated and one is at
       * or before it (`anchoredSubscribeTimes`); membership stays at the subscribe time.
       */
      backlogAnchor?: number;
      /**
       * A backup's or a peer's saved login for the show, set before anything reads its privacy:
       * a feed whose login is still being restored is never classified as public (ADR-047).
       */
      restoredLogin?: { username?: string; hasPassword?: boolean };
      /** The directory row the show was added from: evidence its exact address is listed (ADR-047). */
      directoryIdentity?: DirectoryShowIdentity;
      directoryFeedUrl?: string;
      /** A bulk add: its listing questions are asked once for the batch, by the caller (ADR-047). */
      deferListing?: boolean;
    }
  ) => Promise<Podcast>;
  unsubscribeFromPodcast: (
    podcastId: string,
    /** `remoteDeletedAt`: a peer's unsubscribe time, stored instead of the receipt time. */
    options?: { suppressSyncDelta?: boolean; remoteDeletedAt?: number }
  ) => Promise<void>;
  /** Saves the directory identity of a show just added from a directory row. */
  rememberDirectoryIdentity: (podcastId: string, identity: DirectoryShowIdentity) => Promise<void>;
  /**
   * Reads the saved directory identities if launch could not; true once they are read. The
   * Add tab calls it before matching rows, so a failed read never offers a duplicate.
   */
  ensureDirectoryIdentitiesLoaded: () => Promise<boolean>;
  /** Asks the server, by hash, about every due token-shaped library feed (ADR-047). */
  refreshFeedListings: () => void;
  refreshPodcast: (
    podcastId: string,
    force?: boolean,
    options?: { headless?: boolean }
  ) => Promise<{ newCount: number }>;
  refreshDuePodcasts: (options?: {
    headless?: boolean;
    skipFeedListings?: boolean;
  }) => Promise<{ updatedShows: number; newEpisodes: number }>;
  refreshAllPodcasts: () => Promise<{ updatedShows: number; newEpisodes: number }>;
  refreshPodcastArtwork: (
    podcastId: string
  ) => Promise<{ updated: boolean; artworkUrl: string }>;
  refreshAllArtwork: () => Promise<{ refreshed: number; updated: number }>;
  savePodcastIndexCredentials: (apiKey: string, apiSecret: string) => Promise<void>;
  clearPodcastIndexCredentials: () => Promise<void>;
  getPodcastIndexCredentials: () => Promise<PodcastIndexCredentials | undefined>;
  updatePodcastSettings: (
    podcastId: string,
    patch: Partial<PodcastOverrideSettings>,
    newPassword?: string | null,
    options?: { fromRemote?: boolean; remoteUpdatedAt?: number }
  ) => Promise<void>;
  setPodcastPriorityLevel: (podcastId: string, level: PodcastPriorityLevel) => Promise<void>;
  markAllEpisodesPlayed: (podcastId: string, played: boolean) => Promise<void>;
  liveUnmark: () => LiveUnmark | undefined;
  batchMarkEpisodesPlayed: (episodeIds: string[], played: boolean) => Promise<void>;
  batchSetEpisodesLocked: (episodeIds: string[], locked: boolean) => Promise<void>;
  batchDeleteEpisodeDownloads: (episodeIds: string[]) => Promise<number>;
  batchDownloadEpisodes: (
    episodeIds: string[],
    bypassWifiCheck?: boolean
  ) => Promise<number>;
  cycleEpisodeListSize: () => Promise<EpisodeListSize>;

  // Episodes
  toggleEpisodePlayed: (episodeId: string) => Promise<void>;
  setEpisodePlayed: (
    episodeId: string,
    played: boolean,
    options?: {
      preservePositionMs?: boolean;
      skipNotesCapture?: boolean;
      /** Why it is marked played. Only real listening ('threshold', 'finished') may start paid Notes capture; the default is 'manual'. */
      trigger?: PlayedMarkTrigger;
      /** Completion runs one cleanup itself, once it knows the next episode. */
      skipRetention?: boolean;
      /** The check box: its Mark Unplayed may give back the place its Mark Played took (`markedPlaces.ts`). */
      fromCheckBox?: boolean;
    }
  ) => Promise<SyncEpisodeAction[]>;
  /**
   * Downcast-style Delete on an episode list (Unplayed, Smart Playlists, Podcast Detail):
   * stops playback if current, marks played without triggering paid Notes transcription so
   * the episode clears cleanly from Unplayed, and offers Undo. The local download file is
   * deleted only after the Undo window ends.
   */
  dismissEpisode: (episodeId: string) => Promise<void>;
  /** Restores the episode the last swipe Delete removed, while its Undo is still offered. */
  undoDismissEpisode: () => Promise<void>;
  /** The last swipe Delete that can still be undone (for the Undo HUD). */
  pendingDismissUndo: { episodeId: string; title: string; expiresAtMs: number } | null;
  /**
   * Dry run of retention cleanup: the downloads that cleanup would delete if these settings
   * were saved. Global settings apply to every show; podcast settings to that show only.
   */
  previewRetentionCleanup: (change: {
    globalPatch?: Partial<GlobalSettings>;
    podcastId?: string;
    podcastPatch?: Partial<Podcast['settings']>;
  }) => string[];
  toggleEpisodeStarred: (episodeId: string) => Promise<void>;
  addBookmark: (episodeId: string, positionMs: number, note: string) => Promise<void>;
  deleteBookmark: (episodeId: string, bookmarkId: string) => Promise<void>;
  loadChaptersForEpisode: (episodeId: string) => Promise<void>;

  // Downloads, Queue & Retention
  downloadEpisode: (
    episodeId: string,
    options?: {
      bypassWifiCheck?: boolean;
      automatic?: boolean;
      queueIfBlocked?: boolean;
      bypassQueueLimit?: boolean;
      silentStreamCache?: boolean;
    }
  ) => Promise<void>;
  drainQueuedDownloads: () => Promise<void>;
  toggleDownloadQueuePaused: () => Promise<void>;
  cancelDownload: (episodeId: string) => void;
  deleteDownload: (episodeId: string) => Promise<void>;
  deleteImportedEpisode: (episodeId: string) => Promise<void>;
  deleteAllPlayedDownloads: () => Promise<number>;
  deleteAllDownloads: () => Promise<number>;
  deleteDownloadsForPodcast: (
    podcastId: string
  ) => Promise<{ deletedCount: number; skippedCurrent: boolean }>;
  /** `shield` keeps one episode, several, or none (`null`); omitted, what plays or loads. */
  runRetentionCleanupForPodcast: (podcastId: string, shield?: RetentionShield) => Promise<number>;
  runRetentionCleanupAll: () => Promise<number>;
  importLocalMediaFile: (params: {
    uri: string;
    name: string;
    mimeType?: string;
    size?: number;
  }) => Promise<Episode>;
  importMediaFromUrl: (params: {
    url: string;
    title?: string;
    onProgress?: (progress: number, bytesWritten: number, totalBytes: number) => void;
  }) => Promise<Episode>;

  // Playlists
  createPlaylist: (
    playlist: Omit<Playlist, 'id' | 'displayOrder' | 'createdAt' | 'updatedAt'>
  ) => Promise<Playlist>;
  updatePlaylist: (playlistId: string, patch: Partial<Playlist>) => Promise<void>;
  deletePlaylist: (playlistId: string) => Promise<void>;
  reorderPlaylists: (orderedIds: string[]) => Promise<void>;
  addEpisodeToManualPlaylist: (playlistId: string, episodeId: string) => Promise<void>;
  removeEpisodeFromManualPlaylist: (playlistId: string, episodeId: string) => Promise<void>;
  moveEpisodeInManualPlaylistById: (
    playlistId: string,
    episodeId: string,
    direction: -1 | 1
  ) => Promise<void>;

  // Unified Audio & Video Playback
  playEpisode: (
    episodeId: string,
    options?: {
      playlistId?: string | null;
      queueIds?: string[];
      startPositionMs?: number;
      clipEndMs?: number | null;
      /** Internal: auto-advance and Next/Previous keep the user's Play Next and queue removals. */
      keepQueueEdits?: boolean;
      /** Internal: the queue-edit log position at the tap, for a play that waited before loading. */
      queueEditsSince?: number;
      /**
       * Internal: Next, auto-advance and Notes plays check this at each load step. False stops
       * quietly and gives the player back to the store's episode.
       */
      stillWanted?: () => boolean;
      /** Internal: an app-started advance; it leaves the listener's play-intent mark alone. */
      automatic?: boolean;
      /** Internal: a Loop Lists step; once it commits, its queue counts as wrapped. */
      wrapsQueue?: boolean;
      /**
       * Passed ONLY by in-app Play/Resume UI taps: schedules a quiet background Watch Video
       * lookup after playback commits. CarPlay, lock-screen, headset, shortcut, and auto-advance
       * paths leave this unset so they never query the server on Play (Carbon F1, Astra F3).
       */
      warmVideoLookup?: boolean;
      /** Internal: this play took over from older ones. A stream waits for its network check first. */
      onClaimed?: () => void;
      /** Internal: the player holds the episode and the store shows it. Never for a dropped load. */
      onCommitted?: () => void;
    }
  ) => Promise<void>;
  playEpisodeClip: (
    episodeId: string,
    startMs: number,
    endMs: number
  ) => Promise<void>;
  /**
   * Sets a Notes clip end, only while that episode and item still play. Returns the clip's
   * window, for `clearClipEnd`, or null when it was not set.
   */
  setActiveClipEndMs: (episodeId: string, endMs: number, generation: number) => number | null;
  /** Clears a clip end set by `setActiveClipEndMs`, unless a newer clip replaced it. */
  clearClipEnd: (clip: number) => void;
  /** Arms the clip end once its seek has landed, while the listener started nothing since. */
  armClipEnd: (episodeId: string, intent: PlayIntentMark) => void;
  playPlaylist: (
    playlistId: string,
    startEpisodeId?: string,
    options?: { warmVideoLookup?: boolean }
  ) => Promise<boolean>;
  /** Streams an archived copy that is not in the library; its progress is kept on this device. */
  playArchivedEpisode: (item: ArchivedEpisodeItem) => Promise<void>;
  /** An Archive row plays this library episode: its recovery and link renewal use that row's copy. */
  preferArchiveCopy: (episodeId: string, episodeKey: string) => void;
  /**
   * An archived copy deleted from the Archive in wallet `epoch`: its saved progress goes, for
   * good this session, and an Archive row's choice of it too.
   */
  forgetArchiveProgress: (episodeKey: string, epoch: number) => void;
  /**
   * The recovery key was disconnected or replaced: its archive progress goes (written at once),
   * and so do its session-only streams (playback stops if one plays, and a stream's play in
   * flight is cancelled; a library play is not).
   */
  clearArchiveProgress: () => Promise<void>;
  /**
   * The recovery key now (null while none is known): saved archive progress of another
   * wallet, or with no wallet, goes. Only a one-way tag of the key is kept with it.
   */
  setArchiveProgressWallet: (creditKey: string | null) => void;
  /** The Archive lists these keys now: a copy deleted this session and archived again saves progress again. */
  archiveListChanged: (episodeKeys: readonly string[]) => void;
  /** Recounts the icon badge; touching an older episode (star, download, play) can change it. */
  refreshAppIconBadge: () => void;
  /** Flushes any coalesced badge timer and awaits completion of the latest OS badge write. */
  flushAppIconBadge: () => Promise<void>;
  /**
   * Takes queued gPodder actions back before they are sent, when the change they report was
   * undone. One already sent is gone from the queue: nothing to take back.
   */
  withdrawSyncActions: (actions: readonly SyncEpisodeAction[]) => Promise<void>;
  playNextInQueue: (episodeId: string) => void;
  addToQueueEnd: (episodeId: string) => void;
  removeFromQueue: (episodeId: string) => void;
  togglePlayPause: (options?: { warmVideoLookup?: boolean }) => Promise<void>;
  /** Plays the paused current episode exactly where it is: a note's or link's time, no Resume-Back. */
  resumeAtPosition: () => Promise<void>;
  pausePlayback: () => void;
  /**
   * While YouTube plays inline, the paused podcast's place follows the video (its mapped time):
   * the live marker skips, chapter jumps and saves read, and the shown position.
   */
  showInlineVideoPosition: (episodeId: string, positionMs: number) => void;
  /**
   * Stops a YouTube video playing inline before an action that sets the podcast's place itself
   * (a play, the next episode, a mark, a clip, a note): the episode keeps the video's place,
   * saved, and the paused podcast moves there, with no handback seek to race the action's own.
   * Returns true when an inline session handed its position back.
   */
  stopInlineVideoHere: () => boolean;
  seekToMs: (positionMs: number) => Promise<void>;
  skipForward: () => Promise<void>;
  skipBackward: () => Promise<void>;
  skipToNextChapter: () => Promise<void>;
  skipToPreviousChapter: () => Promise<void>;
  playNextEpisode: () => Promise<void>;
  playPreviousEpisode: () => Promise<void>;
  setPlaybackSpeed: (rate: number, saveToCurrentPodcast?: boolean) => Promise<void>;
  clearCurrentPodcastSpeedOverride: () => Promise<void>;
  cyclePlaybackSpeed: () => Promise<number>;
  setSmartSpeedEnabled: (enabled: boolean) => Promise<void>;
  setVoiceBoostEnabled: (enabled: boolean, saveToCurrentPodcast?: boolean) => Promise<void>;
  setSmartSkipMode: (mode: SmartSkipMode, saveToCurrentPodcast?: boolean) => Promise<void>;
  skipActiveAdSegment: () => Promise<void>;
  skipActivePossibleAdSegment: () => Promise<void>;
  undoLastSmartSkip: () => Promise<void>;
  dismissSmartSkipNotice: () => void;
  toggleContinuousPlayForActiveContext: () => Promise<boolean>;
  setSleepTimer: (mode: SleepTimerMode) => void;
  extendSleepTimer: (minutes: number) => void;
  /** Null when nothing switched; with `expectedEpisodeId`, nothing switches for another episode. */
  switchCurrentEpisodeMediaVariant: (expectedEpisodeId?: string) => Promise<MediaType | null>;

  // Automatic OS Cloud Backup (iOS iCloud Backup / Android Google Auto Backup — lost-phone recovery)
  setCloudBackupCategoryEnabled: (
    category: CloudBackupCategory,
    enabled: boolean
  ) => Promise<void>;
  runCloudBackupNow: () => Promise<{
    backedUpAt: number;
    sizeBytes: number;
    written: boolean;
  }>;
  restoreFromCloudBackupSnapshot: () => Promise<{
    podcastsRestored: number;
    /** Shows refused because a moved show in the library holds their id. */
    podcastsSkipped: number;
    podcastsDeferred: number;
    playlistsRestored: number;
    episodeStatesApplied: number;
  }>;
  restoreFromOsCloudBackup: () => Promise<{
    podcastsRestored: number;
    podcastsSkipped: number;
    podcastsDeferred: number;
    playlistsRestored: number;
    episodeStatesApplied: number;
  }>;

  // Pear / Holepunch P2P Sync (Primary Zero-Server Sync)
  createPearSyncGroup: () => Promise<{ syncKey: string; pairingLink: string }>;
  joinPearSyncGroup: (keyOrLink: string) => Promise<void>;
  triggerPearSyncNow: () => Promise<void>;
  leavePearSyncGroup: () => Promise<void>;
  getPearSyncKeyForDisplay: () => Promise<string | null>;

  // Settings, OPML, Backup & Optional gPodder Sync
  updateGlobalSettings: (patch: Partial<GlobalSettings>) => Promise<void>;
  importOpmlXml: (
    xml: string,
    onProgress?: (done: number, total: number) => void
  ) => Promise<{ imported: number; skipped: number; failed: number }>;
  exportOpmlXml: () => string;
  exportFullBackupJson: () => string;
  importFullBackupJson: (
    jsonText: string
  ) => Promise<{ podcastsRestored: number; podcastsSkipped: number; podcastsDeferred: number; playlistsRestored: number }>;
  syncWithGPodder: (
    options?: { allowManual?: boolean }
  ) => Promise<{ added: number; removed: number; actionsApplied: number }>;
}

// Module-level coordination state
let initInFlightPromise: Promise<void> | null = null;
let uiStartupMaintenanceRan = false;
const isAppForegroundActive = () => (AppState?.currentState ?? 'active') === 'active';
const hiddenSaves = new Map<string, Promise<string | null>>();
// A cellular prompt or network check can outlive the save. Each tap holds its own slot.
const previewActions = new Set<{ id: string }>();
export function holdPreviewAction(id: string) {
  const slot = { id };
  previewActions.add(slot);
  return () => previewActions.delete(slot);
}
const inFlightSubscribeByUrl = new Map<string, Promise<Podcast>>();
const inFlightRefreshByPodcast = new Map<string, Promise<{ newCount: number }>>();
const refreshGenByPodcast = new Map<string, number>();
const activeDownloadTokens = new Map<string, number>();
const pendingDownloadClaims = new Set<string>();
let downloadOpCounter = 1;
let drainingQueueInFlight = false;
let pendingDrainRequested = false;
// Allocate an order for preflight without taking playback away from an accepted load.
// Pause and other immediate actions take a newer order, invalidating older checks.
let playOrder = 0;
let playRequestCounter = 0;
/** The request whose controller load started last. Pause bumps `playRequestCounter` only. */
let lastLoadStartReqId = 0;
/** The last play request for a session-only archive stream: a key change cancels it. */
let archiveStreamReqId = 0;
/** The play request still loading: completion yields to it, retention keeps its episode. */
const pendingPlay = new PendingPlaySlot();
/**
 * Bumped by each listener action on the player or the current episode (pause, resume, seek,
 * clip, sleep timer, Mark Played, delete, dismiss): completion yields.
 */
let listenerActionCounter = 0;
/** A failed advance's message stays until the next explicit play, resume or episode change. */
let stickyPlaybackError = false;
/** Where the native stream error on screen hit; a stream that plays on past it clears it. */
let streamErrorMark: StreamErrorMark | null = null;
/** The generation Skip Outro paused itself; its queued playing statuses are not a resume. */
let selfPauseGen = 0;
/** The latest controller item that sent a settled playing status: its load has started it. */
let playedGen = 0;
/** Bumped by every play request the listener makes; app-started advances leave it alone. */
let listenerPlayCounter = 0;
/** The episode a Notes clip end belongs to; read only while `clipEndMs` is set. */
let clipEpisodeId: string | null = null;
/** A new clip end counts only once a status shows the player inside the clip (its seek landed). */
let clipEndArmed = false;
/**
 * Where a clip last stopped playback: statuses that item still sends with no listener action
 * since are that stop's echo, not Skip Outro's cue and not an episode end.
 */
let clipStoppedAt: ClipStopMark | null = null;
/** Bumped by each clip end installed: a superseded clip clears only its own window. */
let clipWindowSeq = 0;
/**
 * Unplayed episodes the listener passed with Next in this run. The Unplayed fallback leaves
 * them out; a new queue (a tap, a playlist) starts a new run.
 */
const passedEpisodeIds = new Set<string>();
/**
 * Episodes the Unplayed fallback appended in this run. Next or an advance to one of them
 * still needs it unplayed when it commits: a sync may mark it played meanwhile.
 */
const fallbackAppendedIds = new Set<string>();
/**
 * Loop Lists wrapped the current queue: until a new queue, Next and the advance follow its
 * order and play played entries again, so every entry stays reachable (round 10).
 */
let queueWrapped = false;

/** Adds ids to a run's set as its newest, so a saved session keeps the newest ones. */
function rememberRunIds(run: Set<string>, ids: readonly string[]): void {
  for (const id of ids) {
    run.delete(id);
    run.add(id);
  }
}

/** Replaces a run's set with the ids a saved session restored. */
function restoreRunIds(run: Set<string>, ids: readonly string[]): void {
  run.clear();
  rememberRunIds(run, ids);
}

/** What the listener had started at one moment: their play requests and actions. */
export interface PlayIntentMark {
  listenerPlay: number;
  listenerAction: number;
}

/** True while no listener action (pause, resume, seek, clip, timer, mark) came after the mark. */
export function noListenerActionSince(mark: PlayIntentMark): boolean {
  return mark.listenerAction === listenerActionCounter;
}

/** Taken before a slow step (a feed refresh, a seek) that ends in playing something. */
export function getPlayIntentMark(): PlayIntentMark {
  return { listenerPlay: listenerPlayCounter, listenerAction: listenerActionCounter };
}

/**
 * True while the listener started nothing new since the mark: no play, pause, resume, seek or
 * clip. An auto-advance does not count: it must not cancel a play the listener asked for.
 */
export function isPlayIntentCurrent(mark: PlayIntentMark): boolean {
  return (
    mark.listenerPlay === listenerPlayCounter && mark.listenerAction === listenerActionCounter
  );
}

/** The controller item playing now, so a Notes clip end binds to the item it was set for. */
export function getPlaybackGeneration(): number {
  return activePlaybackGen;
}

let peekNextEpisodeId: () => string | null = () => null;

/** The episode Next would play after the current one (never the queue's history), or null. */
export function nextEpisodeIdToPlay(): string | null {
  return peekNextEpisodeId();
}

function noteListenerAction(): void {
  listenerActionCounter++;
}

/** The native player holds this episode as the store's live item: no load replaced it. */
function playerHoldsLiveItem(episodeId: string, requestLoading: boolean): boolean {
  if (audioController.needsVideoReload()) return false;
  return canSeekInPlace({
    episodeId,
    storeGeneration: activePlaybackGen,
    playerGeneration: audioController.getGeneration(),
    playerEpisodeId: audioController.getActiveEpisodeId(),
    requestLoading,
  });
}

/**
 * Whether a Notes tap may seek this (current) episode in place: the native player holds it as
 * the store's live item and no play request is loading. Otherwise the tap reloads it.
 */
export function canSeekCurrentInPlace(episodeId: string): boolean {
  return playerHoldsLiveItem(episodeId, pendingPlay.hasRequest);
}

/** The live episode's length as its player measured it for this load; 0 until it has. */
function measuredDurationFor(currentEpisodeId: string | null, episodeId: string): number {
  return currentEpisodeId === episodeId &&
    activeMeasuredDurationGen !== 0 &&
    activeMeasuredDurationGen === activePlaybackGen
    ? activeMeasuredDurationMs
    : 0;
}

/** The measured length of `episodeId` when it is the live episode; 0 otherwise or not yet. */
export function getMeasuredDurationMs(episodeId: string): number {
  return measuredDurationFor(usePineStore.getState().playback.currentEpisodeId, episodeId);
}

/** True while the player holds `episodeId`'s downloaded file, not a stream of it. */
export function isPlayingDownloadedFile(episodeId: string): boolean {
  return (
    usePineStore.getState().playback.currentEpisodeId === episodeId &&
    activeSourceLocalGen !== 0 &&
    activeSourceLocalGen === activePlaybackGen
  );
}

/** A play is loading, or a listener tap holds the slot for one (a Watch Video tap then yields). */
export function isPlayLoading(): boolean {
  return pendingPlay.isLoading;
}

/** A listener tap whose play request comes after a slow step (a Notes feed refresh). */
export interface ListenerTap {
  /** Taken after the tap counted itself, so the tap does not cancel its own play. */
  intent: PlayIntentMark;
  /** Ends the tap's hold on the pending-play slot; call it once its request has started. */
  release: () => void;
}

/**
 * Starts a listener tap. It counts as a listener action at once, so a completion running
 * meanwhile yields, and it holds the pending-play slot, so a completion that starts before
 * the tap's request yields too.
 */
export function beginListenerTap(): ListenerTap {
  noteListenerAction();
  return { intent: getPlayIntentMark(), release: pendingPlay.holdForTap() };
}

/** Claims the next play request; the listener's own requests also move the play-intent mark. */
function claimPlayRequest(reqId: number, origin: 'listener' | 'automatic'): void {
  if (origin === 'listener') listenerPlayCounter++;
  playRequestCounter = reqId;
  pendingPlay.accept(reqId);
}

function supersedePendingPlays(): number {
  playRequestCounter = ++playOrder;
  return playRequestCounter;
}
let clipOpSeq = 0;
let lastKnownNetworkState: SimpleNetworkState | null = null;
let pearMergeChain: Promise<void> = Promise.resolve();
// Episode states waiting for their episode to appear; mirrors `pending_episode_states`.
let pendingEpisodeStates: PendingEpisodeState[] = [];
// Only the original records from a restore, never the hidden rows on this device.
const deferredSubscriptions = new Map<string, DeferredSubscription>();
type GPodderSyncSummary = { added: number; removed: number; actionsApplied: number };
type GPodderCredential = { config: GlobalSettings['gpodder']; password: string };
const gpodderSyncFlight = createSingleFlight<GPodderSyncSummary>();
const POSITION_DB_PERSIST_INTERVAL_MS = 12_000;
const SMART_SPEED_DB_PERSIST_INTERVAL_MS = 60_000;
const CLOUD_BACKUP_PLAYBACK_THROTTLE_MS = 5 * 60_000;
const SILENT_STREAM_CACHE_DELAY_MS = 45_000;
/** A playback error asks the Archive again this long after an ask that got no answer. */
const ARCHIVE_RECOVERY_RETRY_MS = 15_000;
const STREAM_BLOCKED_MESSAGE = 'Streaming blocked by network settings.';
const V4V_NEGATIVE_PRUNE_AGE_MS = 60 * 24 * 60 * 60 * 1000;
let accumulatedSmartSpeedMs = 0;
let lastSmartSpeedFlushAt = 0;
let lastSmartSpeedDbWriteAt = 0;
let smartSpeedSavedDirty = false;

let activePlaybackGen = 0;
let latestPlaybackEpisodeId: string | null = null;
let latestPlaybackPosMs = 0;
/** How often a YouTube video playing inline saves the podcast's place (`showInlineVideoPosition`). */
const INLINE_PROGRESS_SAVE_MS = 10_000;
let lastInlineCommitAt = 0;
/**
 * A video started inline pauses the podcast, and a playing status already on its way reads as
 * the listener's play: until a paused status lands, or this long, it is that echo (final check,
 * Neon F3), never a play that hands the video back.
 */
const INLINE_PAUSE_ECHO_MS = 2_000;
/** The inline start (`InlineTransport.startedAt`) whose pause a status confirmed. */
let inlinePauseSeenFor = -1;

function inlinePauseEcho(inline: InlineTransport): boolean {
  const startedAt = inline.startedAt();
  return inlinePauseSeenFor !== startedAt && Date.now() - startedAt < INLINE_PAUSE_ECHO_MS;
}
/** A completion's saved end for the live load: no position write of that load undercuts it. */
let savedEndHold: SavedEndHold | null = null;
/**
 * The live episode a played mark reported finished to gPodder: its later play actions wait
 * until the listener plays, moves, reloads or unmarks it (rounds 16–18, `gpodderMarkHold.ts`).
 */
const gpodderMarkHold = new GPodderMarkHold();
/** Places the check box's Mark Played took, for its Mark Unplayed this session (`markedPlaces.ts`). */
const markedPlaces = new MarkedPlaces();

/** The listener is back on this episode: its gPodder play actions report again. */
function releaseGPodderMark(episodeId: string | null): void {
  gpodderMarkHold.release(episodeId);
}

/**
 * The app moves the live marker itself (a seek, a reset, a clip, a load): the hold ends, and
 * so does a gPodder mark hold of that episode. A load of another episode leaves it.
 * `keepHolds`: the marker only takes the saved position after a refused replay, which played
 * nothing (`stopForRefusedPlay`), so both holds stay.
 */
function moveLiveMarker(positionMs: number, keepHolds = false): void {
  latestPlaybackPosMs = positionMs;
  if (keepHolds) return;
  savedEndHold = null;
  releaseGPodderMark(latestPlaybackEpisodeId);
}

/**
 * The native load was cleared (dropped or failed): the next Play loads cold. A saved end of the
 * live episode stays with it (round 14), so a later background write still keeps the end.
 */
function clearPlaybackGeneration(): void {
  const live = { episodeId: latestPlaybackEpisodeId, generation: activePlaybackGen };
  savedEndHold = holdForClearedLoad(savedEndHold, live);
  activePlaybackGen = 0;
  playTouchGen = 0;
  playTouchBaselineMs = null;
  touchedPlaybackGen = 0;
}

/**
 * What a write of this episode's position saves: every write of the current episode (periodic,
 * background, pause, switch, flush, gPodder) goes through here, so the saved end holds.
 */
function positionForSave(episodeId: string, positionMs: number, durationMs: number) {
  const write = { episodeId, generation: activePlaybackGen, positionMs, durationMs };
  return progressForSave(savedEndHold, write);
}
let latestPlaybackDurationMs = 0;
let latestSmartSpeedTrimming = false;
let latestSleepRemainingMs: number | null = null;
let lastLiveChapterEpisodeId: string | null = null;
let lastLiveChapterIdx = -1;
let lastPersistedPosMs = 0;
let lastPosDbWriteAt = 0;
let lastStatTickAt = 0;
let accumulatedStatMs = 0;
let lastStatDbWriteAt = 0;
let pausedAtMs: number | null = null;
// Pin the requested boundary even if a feed refresh later withdraws those chapters.
let chapterSleepBoundaryMs: number | undefined;
function nextChapterStart(chapters: Episode['chapters'], positionMs: number) {
  return chapters[getActiveChapterIndex(chapters, positionMs) + 1]?.startMs;
}
let chapterSleepArmed = false;
let finishingGuardEpisodeId: string | null = null;
const notesNotifiedEpisodeIds = new Set<string>();
const notesRetryAfterMsByEpisodeId = new Map<string, number>();
let v4vFeedCheckedAt: Record<string, number> = {};
let v4vDirNegativeAt: Record<string, number> = {};
let v4vCacheSaveTimer: ReturnType<typeof setTimeout> | null = null;
let streamCacheEpisodeId: string | null = null;
let streamCacheAccumulatedMs = 0;
let streamCacheLastTickAt = 0;
let streamCacheTriggeredForGen = 0;
let pendingLocalSwitchEpisodeId: string | null = null;
let localSwitchInFlight = false;
let notesListenEpisodeId: string | null = null;
let notesListenAccumulatedMs = 0;
let notesListenLastTickAt = 0;
let smartSkipEpisodeId: string | null = null;
const dismissedSmartSkipKeys = new Set<string>();
let dismissedSmartSkipRanges: SmartSkipDismissedRange[] = [];
/** Ads of this episode the listener rewound into: auto-skip passes over them, the button stays. */
let rewoundSmartSkipRanges: SmartSkipDismissedRange[] = [];
/**
 * Ads of this episode auto-skip took: never taken again, yet, unlike a dismissed ad (the
 * listener's Skip Ad or Undo), one the listener rewinds into offers its Skip Ad button.
 */
let autoSkippedSmartSkipRanges: SmartSkipDismissedRange[] = [];
let smartSkipCacheKey = '';
// Different cuts can carry the same number of chapters at different times.
let smartSkipLastChapters: Episode['chapters'] | undefined;
/** The playing download's size, read once per download: Smart Skip runs on every status tick. */
let playingFileSize: { key: string; size: number | undefined } | null = null;
let smartSkipLastExactAdRef: unknown = null;
let smartSkipLastExactPossibleAdRef: unknown = null;
let smartSkipLastAdCacheRef: unknown = null;
let smartSkipLastPossibleAdCacheRef: unknown = null;
let smartSkipLastNoteAdRef: unknown = null;
let smartSkipLastNotePossibleAdRef: unknown = null;
let smartSkipLastAlignedAdRef: unknown = null;
let smartSkipLastAlignedPossibleAdRef: unknown = null;
let smartSkipLastAlignedShowRunsRef: unknown = null;
let smartSkipCachedSegments: SmartSkipSegment[] = [];
let smartSkipCachedPossibleSegments: SmartSkipSegment[] = [];
let thresholdFiredForEpisodeId: string | null = null;
let archiveFallbackTriedForGen = 0;
let usingArchivedMediaForGen = 0;
/** When each session-only archive stream got its current signed link. */
const archiveLinkFetchedAtById = new Map<string, number>();
// Session-only archive streams have no episode row; their progress is kept on this device here.
const archiveProgress = new ArchiveProgressKeeper({
  load: () => PineDatabase.loadArchivePlaybackProgress(),
  save: (map) => PineDatabase.saveArchivePlaybackProgress(map),
  now: () => Date.now(),
  isForeground: () => isAppForegroundActive(),
  setTimer: (run, delayMs) => setTimeout(run, delayMs),
  clearTimer: (handle) => clearTimeout(handle),
  epoch: () => walletEpoch.current(),
  onLatePlayed: (episodeKey, entry) =>
    usePineStore.setState((s) => ({ episodes: withLatePlayedState(s.episodes, episodeKey, entry.playedAt) })),
});
/**
 * A source whose archive link renewal was refused (or, for a stream, got no answer): status
 * events of its generation show `message`, not the player's own error, and the next Play
 * loads it again, at `resumeMs` when the listener seeked since.
 */
let deadArchiveSource: { gen: number; message: string; resumeMs?: number } | null = null;
// A resumed load reports position 0 until its seek to the resume point lands; saving that 0
// would erase the resume point. Set by every load (`beginLoadAt`); cleared once the seek
// lands or on a user seek.
let unappliedStart: PendingStart | null = null;
// A stream marked played while loaded is saved at its end, however the player plays on and
// also once the player was cleared (`heldEnd.ts`). Cleared by a listener seek (in the app, or
// a jump a status shows), Mark Unplayed or a new play of that episode.
let heldEnd: HeldEnd | null = null;
/** Where the app itself last seeked: a status landing there is no listener seek. */
let lastAppSeek: (AppSeekMarker & { handback?: boolean }) | null = null;
/** The last status of the loaded player, for telling a seek outside the app from playback. */
let lastStatus: (LastStatus & { episodeId: string; gen: number }) | null = null;
/** The newest player generation that has reported a loaded status. */
let loadedGen = 0;
/** Confirmed playback touch tracking: once per generation, advancing past the observed loaded baseline. */
let playTouchGen = 0;
let playTouchBaselineMs: number | null = null;
let touchedPlaybackGen = 0;
/** Inline YouTube session already play-touched, so repeated position ticks touch once per session. */
let touchedInlineSession: { transport: InlineTransport; episodeId: string; startedAt: number } | null = null;
/** Monotonic badge sync sequence so a stale permission await cannot overwrite a newer badge count. */
let badgeSyncSeq = 0;
let badgeSyncTimer: ReturnType<typeof setTimeout> | null = null;
let badgeSyncInFlight: Promise<void> = Promise.resolve();
const BADGE_SYNC_COALESCE_MS = 100;
/** An Archive row played this episode: recovery and renewal use that row's copy, not a twin. */
let preferredArchiveCopy: { episodeId: string; episodeKey: string } | null = null;
let pearPushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let pearPushPendingOnResume = false;
let cloudBackupDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let cloudBackupWriteChain: Promise<unknown> = Promise.resolve();
let cloudBackupRestoreInFlight = false;
/**
 * A device backup's recovery key that should be in use but is not, with the wallet epoch
 * then: its save failed (it was to replace the key in use, or there was none), or, with no key
 * in use, a wallet change won or Notes could not load. Backup writes keep it, so a later
 * restore can still adopt it, until the next key change.
 */
let unadoptedBackupKey: { key: string; epoch: number } | null = null;

/**
 * The recovery key a backup write keeps: a backup's key not adopted yet while no key change
 * came since (the key in use is still the one it was to replace), else the key in use.
 */
function backupCreditKey(notes: { initialized: boolean; wallet: { creditKey: string | null } }) {
  if (unadoptedBackupKey && walletEpoch.isCurrent(unadoptedBackupKey.epoch)) return unadoptedBackupKey.key;
  // Undefined (notes not loaded yet): the writer reads the saved key itself.
  return notes.initialized ? notes.wallet.creditKey : undefined;
}
let lastCloudBackupWriteAt = 0;
let cloudBackupPlaybackDirty = false;
let sessionSaveTimer: ReturnType<typeof setTimeout> | null = null;
let wifiUnsubscribe: (() => void) | null = null;
// Playback/transfer review fixes (C2): explicit queue edits, Wi-Fi bypass, source tracking
let queueEdits: QueueEdits = EMPTY_QUEUE_EDITS;
// The same edits in order, so a load that ends later replays the ones made during it.
let queueEditLog: QueueEditLog = EMPTY_QUEUE_EDIT_LOG;
const wifiBypassEpisodeIds = new Set<string>();
let lastListenerBlock: NetworkBlockKind | null = null;
let activeSourceLocalGen = 0;
let activeMeasuredDurationGen = 0;
let activeMeasuredDurationMs = 0;
let lastStatusPlaying = false;
let lastStatusPlayingGen = 0;
let pendingDismissTimer: ReturnType<typeof setTimeout> | null = null;
let pendingDismissSnapshot: DismissSnapshot | null = null;

/**
 * For an import's database writes: on failure the imported file goes too, then the error goes
 * on. No episode would point to the file, and no sweep looks for imports.
 */
function discardImportedFile(localFileUri: string): (err: unknown) => never {
  return (err) => {
    deleteLocalMediaFile(localFileUri);
    throw err;
  };
}

export const usePineStore = create<PineStoreState>((set, get) => {
  registerHapticsEnabledGetter(() => get().settings.hapticFeedback);

  const recordLog = (
    level: DiagnosticLogEntry['level'],
    category: string,
    message: string
  ) => {
    const entry: DiagnosticLogEntry = {
      id: generateUid('log'),
      timestamp: Date.now(),
      level,
      category,
      message,
    };
    set((s) => ({ logs: [entry, ...s.logs].slice(0, 200) }));
    PineDatabase.addLog(entry).catch(() => {});
  };

  const scheduleSessionSave = () => {
    if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
    sessionSaveTimer = setTimeout(() => {
      const pb = get().playback;
      PineDatabase.savePlaybackSession({
        lastEpisodeId: pb.currentEpisodeId,
        lastQueueIds: pb.queueEpisodeIds,
        lastPlaylistId: pb.activePlaylistId,
        // Play Next and queue removals must survive a restart with the queue they edit.
        queueEdits: compactQueueEdits(queueEdits),
        // So must the run: what Next passed, and what the Unplayed fallback appended.
        passedIds: compactRunIds(passedEpisodeIds),
        fallbackIds: compactRunIds(fallbackAppendedIds),
        wrapped: queueWrapped,
      }).catch(() => {});
    }, 300);
  };

  const getLivePlaybackPosition = (
    pb: PlaybackState
  ): { positionMs: number; durationMs: number } => {
    if (pb.currentEpisodeId && pb.currentEpisodeId === latestPlaybackEpisodeId) {
      return {
        positionMs: latestPlaybackPosMs,
        durationMs: latestPlaybackDurationMs > 0 ? latestPlaybackDurationMs : pb.durationMs,
      };
    }
    return { positionMs: pb.positionMs, durationMs: pb.durationMs };
  };

  // The player can learn the full duration before either the next position
  // flush or an update to the episode list. Only the same enclosure inherits it.
  const withPlaybackDuration = (ep: Episode, playback: PlaybackState): Episode => {
    if (ep.id !== playback.currentEpisodeId) return ep;
    const { durationMs } = getLivePlaybackPosition(playback);
    return durationMs > ep.durationMs ? { ...ep, durationMs } : ep;
  };

  // Read before a bulk edit has any side effects. The row may still be at zero.
  const planUnmark = (ep: Episode, inline: boolean): LiveUnmark | undefined => {
    if (!inline && !playerHoldsLiveItem(ep.id, false)) return undefined;
    const { playback, podcasts, settings } = get();
    const live = getLivePlaybackPosition(playback);
    const show = podcasts.find(p => p.id === ep.podcastId);
    const rules = resolveEffectivePlaybackRules(show, settings, playback.activeMediaType);
    const maxRate = playback.activeMediaType === 'video' ? VIDEO_MAX_SPEED : AUDIO_MAX_SPEED;
    const kept = keepOnUnmark(live, ep.durationMs, settings.markPlayedThresholdPercent, {
      skipOutroSeconds: rules.skipOutroSeconds,
      endHeld: heldEnd?.episodeId === ep.id ||
        (savedEndHold?.episodeId === ep.id && savedEndHold.generation === activePlaybackGen),
      advanceMs: playback.isPlaying && !inline ? AUDIO_UPDATE_INTERVAL_MS * maxRate : 0,
      gpodder: settings.gpodder.enabled,
    });
    return { id: ep.id, positionMs: live.positionMs, kept };
  };

  const unmarkCurrent = (live?: LiveUnmark) => {
    thresholdFiredForEpisodeId = null;
    lastPersistedPosMs = live?.kept?.positionMs ?? 0;
    moveLiveMarker(lastPersistedPosMs);
    return live?.kept;
  };

  /**
   * Mark Played: the check box remembers the saved place of an unplayed episode that is not the
   * current one (`markedPlaces.ts`); any other change to played forgets a place.
   */
  const markPlace = (ep: Episode, fromCheckBox: boolean) => {
    if (ep.isPlayed) return;
    const notCurrent = ep.id !== get().playback.currentEpisodeId;
    if (fromCheckBox && notCurrent) markedPlaces.remember(ep.id, ep.positionMs);
    else markedPlaces.forget(ep.id);
  };

  /**
   * Mark Unplayed: the check box gives the remembered place back to a played episode that is not
   * the current one, under the live path's near-end rules (`restoredPlaceOnUnmark`, with the
   * show's Skip Outro). Any other Mark Unplayed only forgets the place.
   */
  const unmarkPlace = (ep: Episode, fromCheckBox: boolean): KeptPlace | undefined => {
    const rememberedMs = markedPlaces.take(ep.id);
    const { podcasts, settings, playback } = get();
    if (!fromCheckBox || !ep.isPlayed || ep.id === playback.currentEpisodeId) return undefined;
    const show = podcasts.find((p) => p.id === ep.podcastId);
    const rules = resolveEffectivePlaybackRules(show, settings, ep.mediaType);
    return restoredPlaceOnUnmark(rememberedMs, ep.durationMs, settings.markPlayedThresholdPercent, {
      skipOutroSeconds: rules.skipOutroSeconds,
      gpodder: settings.gpodder.enabled,
    });
  };

  /** The place a mark of `ep` keeps: one the check box gives back on Mark Unplayed, else none. */
  const checkBoxPlace = (ep: Episode, played: boolean, fromCheckBox = false): KeptPlace | undefined => {
    if (!played) return unmarkPlace(ep, fromCheckBox);
    markPlace(ep, fromCheckBox);
    return undefined;
  };

  /** Where a reload of `ep` starts: the live position, a real 0 included, else the saved one. */
  const livePositionOr = (ep: Episode): number => {
    const live = getLivePlaybackPosition(get().playback).positionMs;
    return Number.isFinite(live) ? live : ep.positionMs;
  };

  const isStartSeekPending = (gen: number): boolean => unappliedStart?.gen === gen;

  /** Every load that commits a generation says where it starts, so its early 0 is never saved. */
  const beginLoadAt = (gen: number, startMs: number, correction = false) => {
    unappliedStart = pendingStartOf(gen, startMs);
    playTouchGen = gen;
    playTouchBaselineMs = null;
    if (!correction) touchedPlaybackGen = 0;
  };

  /** The player moved a start past the real end back (`startCheckFor`): protect that start instead. */
  const takeStartCorrection = (gen: number) => {
    const startMs = audioController.takeStartCorrection(gen);
    if (startMs === undefined) return;
    beginLoadAt(gen, startMs, true);
    moveLiveMarker(startMs);
  };

  /**
   * Every seek goes through here. A loaded player with nothing pending lands it at once.
   * Before the player has loaded, or while a start has not landed yet, the seek target is
   * the new start to protect (`pendingStartAfterSeek`).
   */
  const seekPlayer = (positionMs: number, generation = activePlaybackGen, handback = false): Promise<void> => {
    // A dead source can't seek; its reload starts there, even when it is already on its way.
    if (deadArchiveSource?.gen === activePlaybackGen) deadArchiveSource = { ...deadArchiveSource, resumeMs: positionMs };
    const marker = { gen: activePlaybackGen, positionMs, atMs: Date.now(), handback };
    lastAppSeek = marker;
    if (!handback && playTouchGen === generation && touchedPlaybackGen !== generation) {
      playTouchBaselineMs = null;
    }
    unappliedStart = pendingStartAfterSeek(
      unappliedStart,
      activePlaybackGen,
      loadedGen === activePlaybackGen,
      positionMs
    );
    // A seek that failed never lands: its marker would take a listener's later seek there for the app's.
    const dropMarker = () => {
      if (lastAppSeek === marker) lastAppSeek = null;
    };
    return audioController.seekToMs(positionMs, generation).then(
      (accepted) => {
        if (!accepted || handback) dropMarker();
      },
      (err: unknown) => {
        dropMarker();
        throw err;
      }
    );
  };

  /** A restored copy or an archive stream names its own copy; the cached list need not list it. */
  const hasOwnArchiveKey = (ep: Episode): boolean =>
    isArchivePlaybackEpisode(ep) || restoredCopyArchiveKey(ep) !== null;

  /** The copy an Archive row chose for this episode, if one did. */
  const preferredArchiveKey = (ep: Episode): string | null =>
    preferredArchiveCopy?.episodeId === ep.id ? preferredArchiveCopy.episodeKey : null;

  /**
   * The position a status stands for: the resume point until the resume seek lands, and the
   * last live position while the player has none (not loaded, or failed).
   */
  const settleStartSeek = (status: PlaybackStatusCallbackPayload): number => {
    const lastPositionMs =
      latestPlaybackEpisodeId === status.episodeId ? latestPlaybackPosMs : get().playback.positionMs;
    const settled = settleStartPosition(unappliedStart, status, lastPositionMs);
    unappliedStart = settled.pending;
    return settled.positionMs;
  };

  const syncLivePlaybackRef = (
    episodeId: string | null,
    positionMs: number,
    durationMs: number,
    smartSpeedTrimming?: boolean,
    keepHolds = false
  ) => {
    latestPlaybackEpisodeId = episodeId;
    moveLiveMarker(positionMs, keepHolds);
    latestPlaybackDurationMs = durationMs;
    if (smartSpeedTrimming !== undefined) {
      latestSmartSpeedTrimming = smartSpeedTrimming;
    }
  };

  /**
   * A played mark saved the end as the position. The live marker stays with the player, so a
   * Skip Backward starts where it is; the end holds for saving instead (round 13): no later
   * pause, background or switch write of this load writes an earlier point (Skip Outro's) or a
   * shorter duration (the player's, under a longer feed duration) over it.
   */
  const holdSavedEnd = (episodeId: string, positionMs: number, durationMs: number) => {
    if (latestPlaybackEpisodeId !== episodeId) return;
    // The played mark wrote it: the periodic write has nothing new to save.
    lastPersistedPosMs = positionMs;
    const generation = activePlaybackGen;
    const heldDurationMs = Math.max(durationMs, positionMs);
    savedEndHold = { episodeId, generation, positionMs, durationMs: heldDurationMs };
  };

  /** Episodes with the live player position: position ticks reach SQLite, not this list. */
  const episodesWithLivePosition = (): Episode[] => {
    const { episodes, playback } = get();
    const live = getLivePlaybackPosition(playback);
    return withLivePlaybackPosition(
      episodes,
      { ...playback, positionMs: live.positionMs, durationMs: live.durationMs },
      Date.now()
    );
  };

  const pushPearSnapshotImmediate = () => {
    const s = get();
    if (!s.settings.pearSync.enabled || !s.settings.pearSync.hasSyncKey) return;
    if (!pearSyncClient.isSessionActive() || pearSyncClient.isSuspended()) {
      pearPushPendingOnResume = true;
      return;
    }
    pearPushPendingOnResume = false;
    const snap = buildLocalPearSnapshot({
      deviceId: s.settings.pearSync.deviceId,
      podcasts: s.podcasts,
      episodes: episodesWithLivePosition(),
      playlists: s.playlists,
      tombstones: s.tombstones,
    });
    pearSyncClient.pushSnapshot(snap);
  };

  const flushPearPushIfPending = () => {
    const hadTimer = pearPushDebounceTimer !== null;
    if (pearPushDebounceTimer) {
      clearTimeout(pearPushDebounceTimer);
      pearPushDebounceTimer = null;
    }
    if (!hadTimer && !pearPushPendingOnResume) return;
    pushPearSnapshotImmediate();
  };

  const schedulePearSnapshotPush = () => {
    const state = get();
    if (!state.settings.pearSync.enabled || !state.settings.pearSync.hasSyncKey) return;
    if (!pearSyncClient.isSessionActive() || pearSyncClient.isSuspended()) {
      pearPushPendingOnResume = true;
      return;
    }
    if (pearPushDebounceTimer) clearTimeout(pearPushDebounceTimer);
    pearPushDebounceTimer = setTimeout(() => {
      pearPushDebounceTimer = null;
      pushPearSnapshotImmediate();
    }, 900);
  };

  const scheduleV4vCachePersist = () => {
    if (v4vCacheSaveTimer) clearTimeout(v4vCacheSaveTimer);
    v4vCacheSaveTimer = setTimeout(() => {
      v4vCacheSaveTimer = null;
      const now = Date.now();
      const activePodIds = new Set(get().podcasts.map((p) => p.id));
      const prunedFeedCheckedAt: Record<string, number> = {};
      for (const [id, ts] of Object.entries(v4vFeedCheckedAt)) {
        if (activePodIds.has(id) && ts > 0) prunedFeedCheckedAt[id] = ts;
      }
      const prunedDirNegativeAt: Record<string, number> = {};
      for (const [url, ts] of Object.entries(v4vDirNegativeAt)) {
        if (ts > 0 && now - ts < V4V_NEGATIVE_PRUNE_AGE_MS) {
          prunedDirNegativeAt[url] = ts;
        }
      }
      v4vFeedCheckedAt = prunedFeedCheckedAt;
      v4vDirNegativeAt = prunedDirNegativeAt;
      PineDatabase.saveV4vCheckCache({
        feedCheckedAt: prunedFeedCheckedAt,
        dirNegativeAt: prunedDirNegativeAt,
      }).catch(() => {});
    }, 500);
  };

  const markV4vFeedChecked = (podcastId: string, nowMs = Date.now()) => {
    if (v4vFeedCheckedAt[podcastId]) return;
    v4vFeedCheckedAt[podcastId] = nowMs;
    scheduleV4vCachePersist();
  };

  const isV4vDirNegativeFresh = (feedUrl: string, nowMs = Date.now()): boolean => {
    const norm = normalizeFeedUrl(feedUrl);
    const ts = v4vDirNegativeAt[norm];
    return Boolean(ts && nowMs - ts < V4V_NEGATIVE_CACHE_TTL_MS);
  };

  const recordV4vDirNegative = (feedUrl: string, nowMs = Date.now()) => {
    const norm = normalizeFeedUrl(feedUrl);
    v4vDirNegativeAt[norm] = nowMs;
    scheduleV4vCachePersist();
  };

  const persistCloudBackupSnapshotNow = async (options?: {
    updateSettingsState?: boolean;
  }): Promise<{
    backedUpAt: number;
    sizeBytes: number;
    written: boolean;
  }> => {
    const run = async () => {
      const s = get();
      const notesState = usePineNotesStore.getState();
      const settingsForBackup: GlobalSettings = {
        ...s.settings,
        smartSpeedSavedSeconds: s.smartSpeedSavedSeconds,
      };
      const result = await writeCloudBackupSnapshot({
        deviceId: s.settings.pearSync.deviceId,
        settings: settingsForBackup,
        podcasts: s.podcasts,
        episodes: episodesWithLivePosition(),
        playlists: s.playlists,
        pendingEpisodeStates: pendingRestoreStates(pendingEpisodeStates),
        deferredSubscriptions: [...deferredSubscriptions.values()],
        notesCreditKey: backupCreditKey(notesState),
      });

      if (result.written) {
        lastCloudBackupWriteAt = result.backedUpAt;
        cloudBackupPlaybackDirty = false;

        const cur = get().settings;
        const cb = cur.cloudBackup;
        const nextMeta = {
          settings: cb.settings.enabled ? result.backedUpAt : cb.settings.lastBackedUpAt,
          episodes: cb.episodes.enabled ? result.backedUpAt : cb.episodes.lastBackedUpAt,
          podcasts: cb.podcasts.enabled ? result.backedUpAt : cb.podcasts.lastBackedUpAt,
          playlists: cb.playlists.enabled ? result.backedUpAt : cb.playlists.lastBackedUpAt,
        };
        // Persist timestamp metadata in lightweight kv_store so automatic backups never
        // clone root `s.settings` or rewrite `global_settings`.
        await PineDatabase.saveCloudBackupMeta(nextMeta).catch(() => {});

        const missingInitialTimestamp =
          (cb.settings.enabled && !cb.settings.lastBackedUpAt) ||
          (cb.episodes.enabled && !cb.episodes.lastBackedUpAt) ||
          (cb.podcasts.enabled && !cb.podcasts.lastBackedUpAt) ||
          (cb.playlists.enabled && !cb.playlists.lastBackedUpAt);

        if (options?.updateSettingsState || missingInitialTimestamp) {
          // Read again after the await: a setting changed meanwhile (a Text Size step, a theme)
          // must not be put back by this older copy. Only the backup times come from here.
          const latest = get().settings;
          const lcb = latest.cloudBackup;
          const nextCloudBackup: CloudBackupConfig = {
            settings: { ...lcb.settings, lastBackedUpAt: nextMeta.settings },
            episodes: { ...lcb.episodes, lastBackedUpAt: nextMeta.episodes },
            podcasts: { ...lcb.podcasts, lastBackedUpAt: nextMeta.podcasts },
            playlists: { ...lcb.playlists, lastBackedUpAt: nextMeta.playlists },
          };
          const nextSettings: GlobalSettings = {
            ...latest,
            smartSpeedSavedSeconds: get().smartSpeedSavedSeconds,
            cloudBackup: nextCloudBackup,
          };
          set({ settings: nextSettings });
          await PineDatabase.saveSettings(nextSettings).catch(() => {});
        }
      }

      return result;
    };

    const chained = cloudBackupWriteChain.then(run, run);
    cloudBackupWriteChain = chained.then(
      () => undefined,
      () => undefined
    );
    return chained;
  };

  const scheduleCloudBackupSnapshot = (immediate = false) => {
    if (!get().initialized || cloudBackupRestoreInFlight) return;
    if (cloudBackupDebounceTimer) clearTimeout(cloudBackupDebounceTimer);
    if (immediate) {
      cloudBackupDebounceTimer = null;
      persistCloudBackupSnapshotNow({ updateSettingsState: false }).catch(() => {});
      return;
    }
    cloudBackupDebounceTimer = setTimeout(() => {
      cloudBackupDebounceTimer = null;
      if (cloudBackupRestoreInFlight) return;
      persistCloudBackupSnapshotNow({ updateSettingsState: false }).catch(() => {});
    }, 1500);
  };

  /**
   * Throttled backup path for playback pause/position updates: writes at most once every
   * 5 minutes during active listening, or once on `AppState` -> `'background'` if dirty.
   */
  const schedulePlaybackCloudBackup = () => {
    if (!get().initialized || cloudBackupRestoreInFlight) return;
    if (!isAnyCloudBackupEnabled(get().settings.cloudBackup)) return;
    cloudBackupPlaybackDirty = true;
    if (Date.now() - lastCloudBackupWriteAt >= CLOUD_BACKUP_PLAYBACK_THROTTLE_MS) {
      scheduleCloudBackupSnapshot(false);
    }
  };

  const flushCloudBackupOnBackground = () => {
    if (!get().initialized || cloudBackupRestoreInFlight) return;
    const hadTimer = cloudBackupDebounceTimer !== null;
    if (cloudBackupDebounceTimer) {
      clearTimeout(cloudBackupDebounceTimer);
      cloudBackupDebounceTimer = null;
    }
    if (!hadTimer && !cloudBackupPlaybackDirty) return;
    cloudBackupPlaybackDirty = false;
    persistCloudBackupSnapshotNow({ updateSettingsState: false }).catch(() => {});
  };

  const backfillPodcastArtworkAsync = (
    podcastId: string,
    feedUrl: string,
    titleHint: string,
    settings?: { username?: string; hasPassword?: boolean }
  ) => {
    if (isPrivateFeedUrl(feedUrl, settings)) return;
    get()
      .getPodcastIndexCredentials()
      .then((creds) =>
        lookupFreshPodcastArtwork(feedUrl, {
          titleHint,
          podcastIndexCreds: creds,
          settings,
        })
      )
      .then(async (freshArt) => {
        if (!freshArt) return;
        let patched = false;
        const now = Date.now();
        set((s) => {
          const live = s.podcasts.find((p) => p.id === podcastId);
          if (!live || live.artworkUrl?.trim()) return s;
          patched = true;
          return {
            podcasts: s.podcasts.map((p) =>
              p.id === podcastId ? { ...p, artworkUrl: freshArt, artworkUpdatedAt: now } : p
            ),
            artworkCacheEpoch: s.artworkCacheEpoch + 1,
          };
        });
        // Update-only: never re-inserts a show unsubscribed while the lookup ran.
        if (patched) await PineDatabase.patchPodcastArtwork(podcastId, freshArt, now);
      })
      .catch(() => {});
  };

  const backfillPodcastValueBlockAsync = (
    podcastId: string,
    feedUrl: string,
    settings?: { username?: string; hasPassword?: boolean },
    options?: { headless?: boolean }
  ) => {
    if (options?.headless) return;
    if (isPrivateFeedUrl(feedUrl, settings)) return;
    if (isV4vDirNegativeFresh(feedUrl)) return;
    get()
      .getPodcastIndexCredentials()
      .then((creds) =>
        lookupPodcastIndexValueBlockDetailed(feedUrl, {
          podcastIndexCreds: creds,
          settings,
        })
      )
      .then(async (res) => {
        if (!res.valueBlock) {
          if (res.authoritative && !res.fromCache) {
            recordV4vDirNegative(feedUrl);
          }
          return;
        }
        const piValueBlock = res.valueBlock;
        let patched = false;
        set((s) => {
          const live = s.podcasts.find((p) => p.id === podcastId);
          // A feed that moved while the lookup ran is not the feed these recipients are for.
          if (!live || live.valueBlock || normalizeFeedUrl(live.feedUrl) !== normalizeFeedUrl(feedUrl)) return s;
          patched = true;
          return {
            podcasts: s.podcasts.map((p) =>
              p.id === podcastId ? { ...p, valueBlock: piValueBlock } : p
            ),
          };
        });
        // Update-only: never re-inserts a show unsubscribed while the lookup ran.
        if (patched) await PineDatabase.patchPodcastValueBlock(podcastId, piValueBlock);
      })
      .catch(() => {});
  };

  /** Queues one gPodder action for `episode`, and returns it (none while gPodder is off). */
  const enqueueGPodderAction = (
    podcast: Podcast | undefined,
    episode: Episode,
    action: SyncEpisodeAction['action'],
    startedSec?: number,
    positionSec?: number,
    totalSec?: number
  ): SyncEpisodeAction | null => {
    const { settings } = get();
    if (!settings.gpodder.enabled || !podcast || !syncsAsSubscription(podcast)) return null;
    // A total that falls short of the position grows to it, as in a position flush.
    const total =
      totalSec !== undefined && positionSec !== undefined
        ? flushedProgress(positionSec, totalSec).durationMs
        : totalSec;
    const queued = buildGPodderStateAction({
      podcast,
      episode,
      action,
      // Coalesce repeated play actions for the same episode
      id: action === 'play' ? `sync_play_${episode.id}` : generateUid('sync'),
      nowMs: Date.now(),
      startedSec,
      positionSec,
      totalSec: total,
    });
    if (queued) queueGPodderActions([queued]);
    return queued;
  };

  /**
   * A gPodder play action for the current episode at its live position: as saved, so a
   * completion's end holds there too (round 14), in whole seconds. None while a played mark of
   * that episode holds (round 16): the mark's own action stays the latest.
   */
  const enqueueGPodderPlay = (
    podcast: Podcast | undefined,
    episode: Episode,
    positionMs: number,
    durationMs: number
  ) => {
    const save = positionForSave(episode.id, positionMs, durationMs);
    const report = gpodderPlaySeconds(gpodderMarkHold.heldEpisodeId, episode.id, save);
    if (!report) return;
    enqueueGPodderAction(podcast, episode, 'play', 0, report.positionSec, report.totalSec);
  };

  /** Queues actions; a queued action with the same id is replaced by the newer one. */
  const queueGPodderActions = (actions: SyncEpisodeAction[]) => {
    if (actions.length === 0) return;
    const ids = new Set(actions.map((a) => a.id));
    set((s) => ({
      syncActions: [...s.syncActions.filter((existing) => !ids.has(existing.id)), ...actions],
    }));
    for (const action of actions) PineDatabase.enqueueSyncAction(action).catch(() => {});
  };

  const queuePlayedActions = (changed: Episode[], played: boolean) => {
    if (!get().settings.gpodder.enabled) return [];
    const podcastById = new Map(get().podcasts.map((p) => [p.id, p]));
    const actions = buildPlayedStateActions(changed, podcastById, played, Date.now());
    queueGPodderActions(actions);
    return actions;
  };

  const syncedStateContext = (nowMs: number): RemoteActionContext => {
    const s = get();
    return {
      feedUrlByPodcastId: new Map(s.podcasts.filter(syncsAsSubscription).map((p) => [p.id, normalizeFeedUrl(p.feedUrl)])),
      markPlayedThresholdPercent: s.settings.markPlayedThresholdPercent,
      playingEpisodeId: wantsPlayback(s.playback) ? s.playback.currentEpisodeId : null,
      nowMs,
    };
  };

  /**
   * A synced position must also move the loaded but paused player; otherwise Play resumes
   * at the old spot and the next pause spreads that old spot to every device.
   */
  const syncLoadedPlayerToEpisodes = (previous: Map<string, Episode>, changed: Episode[]) => {
    const pb = get().playback;
    const next = changed.find((e) => e.id === pb.currentEpisodeId);
    const prev = next ? previous.get(next.id) : undefined;
    if (!next || !prev || !shouldReseekLoadedPlayer(prev, next, pb)) return;
    lastPersistedPosMs = next.positionMs;
    moveLiveMarker(next.positionMs);
    set((s) => ({ playback: { ...s.playback, positionMs: next.positionMs } }));
    seekPlayer(next.positionMs).catch(() => {});
  };

  /** Writes user-state changes that came from sync, pending states or a restore. */
  const commitSyncedEpisodeStates = async (changed: Episode[]) => {
    if (changed.length === 0) return;
    // Another device's state, or a restored one, is newer than a place the check box took here.
    markedPlaces.forgetAll(changed.map((e) => e.id));
    const previous = new Map(get().episodes.map((e) => [e.id, e]));
    const byId = new Map(changed.map((e) => [e.id, e]));
    set((s) => ({ episodes: s.episodes.map((e) => byId.get(e.id) ?? e) }));
    syncLoadedPlayerToEpisodes(previous, changed);
    syncAppIconBadge();
    await PineDatabase.updateEpisodeUserStatesBatch(changed);
    scheduleCloudBackupSnapshot();
  };

  const addPendingEpisodeStates = async (added: PendingEpisodeState[]) => {
    if (added.length === 0) return;
    const keys = new Set(added.map((p) => p.key));
    const kept = pendingEpisodeStates.filter((p) => !keys.has(p.key));
    const next = prunePendingStates([...kept, ...added], Date.now());
    const nextKeys = new Set(next.map((p) => p.key));
    const dropped = [...kept, ...added].filter((p) => !nextKeys.has(p.key)).map((p) => p.key);
    const keptAdded = added.filter((p) => nextKeys.has(p.key));
    pendingEpisodeStates = next;
    await PineDatabase.upsertPendingEpisodeStates(keptAdded);
    await PineDatabase.deletePendingEpisodeStates(dropped);
    if (keptAdded.length > 0) {
      scheduleCloudBackupSnapshot();
    }
  };

  /** Loads waiting states at startup and expires the old ones. */
  const loadPendingEpisodeStates = async () => {
    const stored = await PineDatabase.loadPendingEpisodeStates().catch(
      (): PendingEpisodeState[] => []
    );
    pendingEpisodeStates = prunePendingStates(stored, Date.now());
    const kept = new Set(pendingEpisodeStates.map((p) => p.key));
    await PineDatabase.deletePendingEpisodeStates(
      stored.filter((p) => !kept.has(p.key)).map((p) => p.key)
    ).catch(() => {});
  };

  const removePendingEpisodeStates = async (keys: string[]) => {
    if (keys.length === 0) return;
    const removed = new Set(keys);
    pendingEpisodeStates = pendingEpisodeStates.filter((p) => !removed.has(p.key));
    await PineDatabase.deletePendingEpisodeStates(keys);
  };

  /** Applies waiting restore and gPodder states once a refresh or subscribe adds episodes. */
  const applyPendingStatesForPodcast = async (podcastId: string) => {
    const podcast = get().podcasts.find((p) => p.id === podcastId);
    if (!podcast) return;
    const feedUrl = normalizeFeedUrl(podcast.feedUrl);
    const forFeed = pendingEpisodeStates.filter((p) => p.podcastFeedUrl === feedUrl);
    if (forFeed.length === 0) return;
    const episodes = get().episodes.filter((e) => e.podcastId === podcastId);
    const { changed, consumedKeys } = resolvePendingStates(
      forFeed,
      episodes,
      syncedStateContext(Date.now())
    );
    await commitSyncedEpisodeStates(changed);
    await removePendingEpisodeStates(consumedKeys);
  };

  const dropPendingStatesForFeed = async (feedUrl: string) => {
    const norm = normalizeFeedUrl(feedUrl);
    await removePendingEpisodeStates(
      pendingEpisodeStates.filter((p) => p.podcastFeedUrl === norm).map((p) => p.key)
    );
  };

  const movePendingStates = async (oldFeedUrl: string, newFeedUrl: string) => {
    const { moved, removedKeys } = movePendingStatesToFeed(
      pendingEpisodeStates,
      oldFeedUrl,
      newFeedUrl
    );
    await removePendingEpisodeStates(removedKeys);
    await addPendingEpisodeStates(moved);
  };

  /**
   * The address of the library show that holds a new subscription's podcast id from another
   * feed (a moved show), else none (`isReusedFeedAddress`). It reads both: memory is empty
   * before launch loads the library, and a feed move updates memory before its database
   * write leaves the queue, so memory, read last, is checked first.
   */
  const movedShowHoldingId = async (podcastId: string, feedUrl: string): Promise<string | undefined> => {
    const savedFeedUrl = await PineDatabase.loadPodcastFeedUrl(podcastId);
    const liveFeedUrl = get().podcasts.find((p) => p.id === podcastId)?.feedUrl;
    return [liveFeedUrl, savedFeedUrl].find((url): url is string => isReusedFeedAddress(url, feedUrl));
  };

  /**
   * Guards an offline/failed-fetch backup restore fallback before upserting a cached podcast:
   * - Updates settings in place if a show already exists at `cleanUrl` (avoids UNIQUE(feed_url)).
   * - Skips if `fallbackId` belongs to a different subscribed show (avoids overwriting it via ON CONFLICT(id)).
   *   Only a library show holding the id this address derives moved away from it, as
   *   `subscribeToFeed` checks; that one is named (`movedShow`), so the skipped record's states
   *   may follow it. Any other collision proves nothing about which show the record is.
   */
  const checkOfflineRestoreFallback = async (params: {
    pod: Podcast;
    cleanUrl: string;
    existingPod: Podcast | undefined;
    mergedSettings: PodcastOverrideSettings;
    remoteUpdatedAt: number | undefined;
    claimedFallbackIds?: Map<string, string>;
    claimedFallbackFeeds?: Set<string>;
  }): Promise<
    | { kind: 'updated_existing' }
    | { kind: 'skip_duplicate' }
    | { kind: 'reused'; movedShow: MovedShowRef }
    | { kind: 'upsert'; fallbackId: string }
  > => {
    const { pod, cleanUrl, existingPod, mergedSettings, remoteUpdatedAt, claimedFallbackIds, claimedFallbackFeeds } = params;
    const currentExisting =
      get().podcasts.find((p) => normalizeFeedUrl(p.feedUrl) === cleanUrl) ?? existingPod;
    if (currentExisting && !isSubscribedShow(currentExisting)) return { kind: 'skip_duplicate' };
    if (currentExisting) {
      await get().updatePodcastSettings(currentExisting.id, mergedSettings, undefined, {
        fromRemote: true,
        remoteUpdatedAt,
      });
      return { kind: 'updated_existing' };
    }
    const fallbackId =
      typeof pod.id === 'string' && pod.id.trim().length > 0
        ? pod.id.trim()
        : stableId('pod', cleanUrl);
    const heldFromStore = await movedShowHoldingId(fallbackId, cleanUrl);
    const claimedFeed = claimedFallbackIds?.get(fallbackId);
    const heldBy = heldFromStore ?? (claimedFeed && claimedFeed !== cleanUrl ? claimedFeed : undefined);
    if (heldBy) {
      const movedAway = heldFromStore !== undefined && fallbackId === stableId('pod', cleanUrl);
      return { kind: 'reused', movedShow: movedAway ? { movedShowFeedUrl: heldBy, movedShowId: fallbackId } : {} };
    }
    if (claimedFallbackFeeds?.has(cleanUrl)) return { kind: 'skip_duplicate' };
    claimedFallbackIds?.set(fallbackId, cleanUrl);
    claimedFallbackFeeds?.add(cleanUrl);
    return { kind: 'upsert', fallbackId };
  };

  /**
   * Restored states apply now where the episode exists; the rest wait for a refresh. The
   * states of a show the restore skipped for a reused address (`skippedShows`) go to the
   * moved show, or are dropped (`statesOfSkippedShows`).
   */
  const applyRestoredEpisodeStates = async (
    rawStates: unknown[],
    skippedShows: ReadonlyMap<string, string | undefined>
  ): Promise<number> => {
    const now = Date.now();
    const s = get();
    const feedUrlByPodcastId = new Map(s.podcasts.filter(syncsAsSubscription).map((p) => [p.id, normalizeFeedUrl(p.feedUrl)]));
    const { apply, pending } = partitionEpisodeStates(
      statesOfSkippedShows(normalizeRestoredStates(rawStates), skippedShows),
      s.episodes,
      feedUrlByPodcastId
    );
    const changed = apply.map(({ episode, state }) => applyRestoredState(episode, state, now));
    await commitSyncedEpisodeStates(changed);
    await addPendingEpisodeStates(pendingFromRestoreStates(pending, now, now));
    return changed.length;
  };

  /**
   * A new subscription's first downloads, as a fresh subscribe now: an anchored or restored line
   * never widens this set. Picked from the store, so states that already applied are respected.
   */
  const startInitialSubscribeDownloads = (podcastId: string) => {
    const s = get();
    const podcast = s.podcasts.find((p) => p.id === podcastId);
    if (!podcast || !syncsAsSubscription(podcast)) return;
    const liveEpisodes = s.episodes.filter((e) => e.podcastId === podcastId);
    for (const epId of selectInitialSubscribeDownloads(podcast, liveEpisodes, s.settings)) {
      get()
        .downloadEpisode(epId, { automatic: true })
        .catch(() => {});
    }
  };

  /** Remote adds that fail stay pending until they succeed or either side removes them. */
  const applyGPodderRemoteAdds = async (
    res: GPodderSyncResult,
    account: GlobalSettings['gpodder']
  ): Promise<number> => {
    const identity = gpodderIdentityKey(account);
    const pendingAdds = await PineDatabase.loadGPodderPendingAdds(identity);
    // Read now, not before the exchange: an unsubscribe made meanwhile also cancels a retry.
    const localRemoves = get()
      .subscriptionDeltas.filter((d) => d.op === 'remove')
      .map((d) => d.feedUrl);
    // Read from the account before this sync saves its cursors; a retry keeps its first anchor.
    const nowMs = Date.now();
    const adds = planAnchoredRemoteAdds(
      pendingAdds,
      res.addedFeedUrls,
      res.removedFeedUrls,
      localRemoves,
      gpodderAddSubscribedAt(account, nowMs)
    );
    const failed: GPodderPendingAdd[] = [];
    let added = 0;
    let refused = 0;
    for (const { feedUrl, backlogAnchor } of adds) {
      if (get().podcasts.some((p) => syncsAsSubscription(p) && normalizeFeedUrl(p.feedUrl) === feedUrl)) continue;
      try {
        await get().subscribeToFeed(feedUrl, undefined, { suppressSyncDelta: true, backlogAnchor });
        added++;
      } catch (error) {
        // A moved show holds this address's id, so every retry would be refused too.
        if (isReusedFeedAddressError(error)) refused++;
        // An add tried without an anchor (an import) keeps this time, so a retry starts here.
        else failed.push({ feedUrl, backlogAnchor: backlogAnchor ?? nowMs });
      }
    }
    await PineDatabase.saveGPodderPendingAdds(identity, failed);
    if (refused > 0) {
      recordLog(
        'warn',
        'Sync',
        `gPodder: ${refused} show(s) not added, as a moved show in your library used their feed address.`
      );
    }
    return added;
  };

  const applyGPodderRemoteRemoves = async (
    feedUrls: string[], atStart: ReadonlyMap<string, Podcast>
  ): Promise<number> => {
    let removed = 0;
    for (const url of feedUrls) {
      const norm = normalizeFeedUrl(url);
      const target = get().podcasts.find(
        (p) => normalizeFeedUrl(p.feedUrl) === norm && syncsAsSubscription(p)
      );
      const prior = atStart.get(norm);
      if (!target || !prior || target.id !== prior.id || target.subscribedAt !== prior.subscribedAt ||
          membershipSubscribedAt(target) !== membershipSubscribedAt(prior)) continue;
      await get().unsubscribeFromPodcast(target.id, { suppressSyncDelta: true });
      removed++;
    }
    return removed;
  };

  /** Applies remote play/new states; actions for episodes not fetched yet wait as pending. */
  const applyGPodderRemoteActions = async (
    actions: GPodderRemoteEpisodeAction[]
  ): Promise<number> => {
    const now = Date.now();
    const { changed, unmatched } = applyRemoteActions(
      get().episodes,
      actions,
      syncedStateContext(now)
    );
    await commitSyncedEpisodeStates(changed);
    await addPendingEpisodeStates(pendingFromGPodderActions(unmatched, pendingEpisodeStates, now));
    return changed.length;
  };

  const acknowledgeGPodderUploads = async (uploaded: SyncEpisodeAction[]) => {
    if (uploaded.length === 0) return;
    await PineDatabase.markSyncActionsSynced(uploaded);
    set((s) => ({ syncActions: pruneAcknowledgedActions(s.syncActions, uploaded) }));
  };

  const clearPushedSubscriptionDeltas = async (
    pushed: boolean,
    deltasSnapshot: PendingSubscriptionDelta[]
  ) => {
    if (!pushed || deltasSnapshot.length === 0) return;
    const pushedMap = new Map(deltasSnapshot.map((d) => [`${d.feedUrl}::${d.op}`, d.timestamp]));
    await PineDatabase.clearSubscriptionDeltas(deltasSnapshot);
    set((s) => ({
      subscriptionDeltas: s.subscriptionDeltas.filter((d) => {
        const pushedTs = pushedMap.get(`${d.feedUrl}::${d.op}`);
        return pushedTs === undefined || d.timestamp > pushedTs;
      }),
    }));
  };

  /** The cursors belong to the synced account; an account picked meanwhile never gets them. */
  const saveGPodderCursors = async (credential: GPodderCredential, res: GPodderSyncResult) => {
    if (!isSameGPodderIdentity(credential.config, get().settings.gpodder)) return;
    await get().updateGlobalSettings({
      gpodder: {
        ...get().settings.gpodder,
        lastSyncedAt: Date.now(),
        lastSubscriptionsTimestamp: res.subscriptionsTimestamp,
        lastActionsTimestamp: res.actionsTimestamp,
      },
    });
  };

  const exchangeWithGPodder = async (
    credential: GPodderCredential,
    allowManual: boolean
  ): Promise<GPodderSyncSummary> => {
    const state = get();
    // Old remove deltas still belong to the prior subscription. A preview
    // must never publish its own add or send episode actions for that feed.
    const hidden = new Set(state.podcasts.filter(p => !isSubscribedShow(p)).map(p => normalizeFeedUrl(p.feedUrl)));
    const deltasSnapshot = state.subscriptionDeltas.filter(d => d.op === 'remove' || !hidden.has(normalizeFeedUrl(d.feedUrl)));
    // Removals only apply to the same membership that existed when the exchange began.
    const atStart = new Map(state.podcasts.filter(syncsAsSubscription).map(p => [normalizeFeedUrl(p.feedUrl), p]));
    const res = await performGPodderSync(
      credential.config,
      credential.password,
      deltasSnapshot.filter((d) => d.op === 'add').map((d) => d.feedUrl),
      deltasSnapshot.filter((d) => d.op === 'remove').map((d) => d.feedUrl),
      state.syncActions.filter((a) => !a.synced && !hidden.has(normalizeFeedUrl(a.podcastUrl))),
      { allowWhenDisabled: allowManual }
    );
    // Results of the old account are never merged into a library that switched accounts.
    assertGPodderAccountUnchanged(credential.config);
    const added = await applyGPodderRemoteAdds(res, credential.config);
    const removed = await applyGPodderRemoteRemoves(res.removedFeedUrls, atStart);
    const actionsApplied = await applyGPodderRemoteActions(res.remoteActions);
    await acknowledgeGPodderUploads(res.actionsUploaded);
    await clearPushedSubscriptionDeltas(res.subscriptionsPushed, deltasSnapshot);
    await saveGPodderCursors(credential, res);
    return { added, removed, actionsApplied };
  };

  const assertGPodderAccountUnchanged = (account: GlobalSettings['gpodder']) => {
    if (!isSameGPodderIdentity(account, get().settings.gpodder)) {
      throw new Error('The gPodder account changed during sync. Try again.');
    }
  };

  /**
   * The account in settings may change while the Keychain read is pending. The password is
   * returned with the account it was checked against, and the sync talks only to that one.
   */
  const readGPodderCredential = async (): Promise<GPodderCredential> => {
    const before = get().settings.gpodder;
    const raw = await SecureSecrets.getGPodderPassword();
    assertGPodderAccountUnchanged(before);
    const config = get().settings.gpodder;
    const password = unlockGPodderSecret(raw, config);
    if (!password) {
      throw new Error('No gPodder password is saved for this account. Enter it in Sync settings.');
    }
    return { config, password };
  };

  const runGPodderSync = async (allowManual: boolean): Promise<GPodderSyncSummary> => {
    set({ isSyncingGPodder: true });
    try {
      const credential = await readGPodderCredential();
      const summary = await exchangeWithGPodder(credential, allowManual);
      recordLog(
        'info',
        'Sync',
        `gPodder sync complete: +${summary.added} shows, -${summary.removed} shows, ${summary.actionsApplied} states.`
      );
      return summary;
    } finally {
      set({ isSyncingGPodder: false });
    }
  };

  // A preview has no listening history. Once swept, it would look like an unsubscribe.
  const recordsStats = (podcastId: string) =>
    !isArchivePlaybackEpisode({ podcastId }) && get().podcasts.some(p => p.id === podcastId && isSubscribedShow(p));

  const flushListeningStats = (podcastId: string, forceDb = false) => {
    const now = Date.now();
    if (!forceDb && lastStatDbWriteAt === 0) {
      lastStatDbWriteAt = now;
    }
    if (!forceDb && now - lastStatDbWriteAt < 15_000) return;
    const wholeSec = Math.floor(accumulatedStatMs / 1000);
    if (wholeSec <= 0) return;
    accumulatedStatMs -= wholeSec * 1000;
    if (!recordsStats(podcastId)) return;
    lastStatDbWriteAt = now;
    const prev = get().stats[podcastId] ?? {
      podcastId,
      totalListenedSeconds: 0,
      episodesCompleted: 0,
      lastListenedAt: now,
    };
    const nextStat: ListeningStatEntry = {
      ...prev,
      totalListenedSeconds: prev.totalListenedSeconds + wholeSec,
      lastListenedAt: now,
    };
    set((s) => ({ stats: { ...s.stats, [podcastId]: nextStat } }));
    PineDatabase.upsertStat(nextStat).catch(() => {});
  };

  /**
   * The one place playback progress is saved. A session-only archive stream has no episode
   * row (an UPDATE would match nothing), so its progress goes to the on-device archive map,
   * unless the recovery key changed since `epoch` (a save that waited). A held end wins over
   * the player's position.
   */
  const persistEpisodePosition = (
    ep: Episode,
    livePositionMs: number,
    durationMs: number,
    isPlayed: boolean,
    playedAt: number | undefined,
    epoch = walletEpoch.current()
  ): Promise<void> => {
    const positionMs = positionToSave(heldEnd, ep.id, livePositionMs, durationMs || ep.durationMs);
    if (isArchivePlaybackEpisode(ep)) {
      archiveProgress.remember({ ...ep, positionMs, durationMs, isPlayed, playedAt }, epoch);
      return Promise.resolve();
    }
    return PineDatabase.updateEpisodePlaybackPosition(ep.id, positionMs, durationMs, isPlayed, playedAt);
  };

  const commitCurrentPositionToEpisodesList = (
    episodeId: string,
    livePositionMs: number,
    liveDurationMs: number
  ) => {
    const ep = findEpisodeById(get().episodes, episodeId);
    if (!ep) return;
    // The saved end holds, and never a position past its duration (the live one, else saved).
    const known = liveDurationMs > 0 ? liveDurationMs : ep.durationMs;
    const save = positionForSave(episodeId, livePositionMs, known);
    // Then an Archive stream's held end, as `persistEpisodePosition` applies it on save.
    const positionMs = positionToSave(heldEnd, episodeId, save.positionMs, save.durationMs);
    const nextDur = save.durationMs;
    if (ep.positionMs === positionMs && ep.durationMs === nextDur) return;
    const updated: Episode = {
      ...ep,
      positionMs,
      durationMs: nextDur,
      updatedAt: Date.now(),
    };
    set((s) => ({
      episodes: s.episodes.map((e) => (e.id === episodeId ? updated : e)),
    }));
    persistEpisodePosition(
      updated,
      positionMs,
      nextDur,
      updated.isPlayed,
      updated.playedAt
    ).catch(() => {});
  };

  type BadgeSyncOptions = {
    immediate?: boolean;
    forceClearWhenDisabled?: boolean;
  };

  const runAppIconBadgeSync = (options?: { forceClearWhenDisabled?: boolean }): Promise<void> => {
    if (badgeSyncTimer !== null) {
      clearTimeout(badgeSyncTimer);
      badgeSyncTimer = null;
    }
    const seq = ++badgeSyncSeq;
    const s = get();
    if (
      !s.settings.showTabBadges &&
      Platform?.OS === 'android' &&
      !options?.forceClearWhenDisabled
    ) {
      // On Android, Expo Notifications' setBadgeCountAsync(0) calls notificationManager.cancelAll(),
      // which wipes active episode notifications. Skip routine zero writes when badges are disabled
      // (while still bumping badgeSyncSeq above to invalidate any stale permission check), and only
      // clear explicitly when badges are turned off.
      return Promise.resolve();
    }
    let unplayed = 0;
    if (s.settings.showTabBadges) {
      const backlog = getBacklogIndex(s.podcasts, s.episodes);
      const eps = s.episodes;
      for (let i = 0; i < eps.length; i++) {
        const ep = eps[i];
        if (!ep.isArchived && countsAsUnplayed(ep, backlog)) {
          unplayed++;
        }
      }
    }
    const promise = setAppBadgeCount(unplayed, () => seq === badgeSyncSeq).catch(() => {});
    badgeSyncInFlight = promise;
    return promise;
  };

  /**
   * Coalesces rapid badge updates (feed refresh batches, star/play taps) within 100ms while
   * the app is foreground-active. When backgrounded (including background playback where JS
   * timers are suspended), or on startup, background exit, badge toggle, or explicit
   * `refreshAppIconBadge()`, submits immediately through the serialized `badgeSyncSeq` writer.
   */
  const syncAppIconBadge = (options: boolean | BadgeSyncOptions = false) => {
    const immediate = typeof options === 'boolean' ? options : Boolean(options.immediate);
    const forceClearWhenDisabled =
      typeof options === 'boolean' ? false : Boolean(options.forceClearWhenDisabled);
    if (immediate || forceClearWhenDisabled || !isAppForegroundActive()) {
      void runAppIconBadgeSync({ forceClearWhenDisabled });
      return;
    }
    if (!get().settings.showTabBadges && Platform?.OS === 'android') {
      void runAppIconBadgeSync();
      return;
    }
    if (badgeSyncTimer !== null) return;
    const timer = setTimeout(() => {
      badgeSyncTimer = null;
      void runAppIconBadgeSync();
    }, BADGE_SYNC_COALESCE_MS);
    (timer as unknown as { unref?: () => void })?.unref?.();
    badgeSyncTimer = timer;
  };

  const flushAppIconBadge = async (): Promise<void> => {
    while (true) {
      if (badgeSyncTimer !== null) {
        await runAppIconBadgeSync();
        continue;
      }
      const pending = badgeSyncInFlight;
      await pending;
      if (badgeSyncTimer === null && badgeSyncInFlight === pending) return;
    }
  };

  /**
   * A recovery ask got no answer (offline, or a key change): the generation was not tried,
   * so a later error may ask again, after a pause, so an error that repeats can't flood it.
   */
  const retryArchiveRecoveryLater = (gen: number) => {
    setTimeout(() => {
      if (archiveFallbackTriedForGen === gen) archiveFallbackTriedForGen = 0;
    }, ARCHIVE_RECOVERY_RETRY_MS);
  };

  /** A session-only archive stream keeps its newest signed link, and when it was fetched. */
  const rememberArchiveLink = (episodeId: string, mediaUrl: string) => {
    archiveLinkFetchedAtById.set(episodeId, Date.now());
    set((s) => ({ episodes: withArchivePlaybackLink(s.episodes, episodeId, mediaUrl) }));
  };

  /**
   * This generation's archive link was refused (or, for a stream, got no answer): say why,
   * and let the next Play ask again. A seek already made on the dead source still counts.
   */
  const markDeadArchiveSource = (gen: number, link: Extract<ArchiveLinkResult, { kind: 'payment_due' | 'failed' }>) => {
    const message =
      link.kind === 'payment_due' ? ARCHIVE_PAYMENT_DUE_MESSAGE : ARCHIVE_LINK_UNAVAILABLE_MESSAGE;
    const resumeMs = deadArchiveSource?.gen === gen ? deadArchiveSource.resumeMs : undefined;
    deadArchiveSource = { gen, message, resumeMs };
    // Stop the player too, so its own status can't report playing on a dead source.
    audioController.pause();
    set((s) => ({ playback: { ...s.playback, isPlaying: false, playbackError: message } }));
  };

  /**
   * The newest play was refused before its load (an unpaid restored copy), for the current
   * episode or with nothing loaded: the player says why. As after a refused load, the player is cleared, so no status
   * of the old item replaces the message; the next Play loads the current episode again.
   * Its position is saved first (through a held end), and the live position becomes the
   * saved one, so later commits agree with it.
   */
  const stopForRefusedPlay = (message: string) => {
    const { currentEpisodeId } = get().playback;
    const live = getLivePlaybackPosition(get().playback);
    let positionMs = live.positionMs;
    if (currentEpisodeId && activePlaybackGen !== 0) {
      commitCurrentPositionToEpisodesList(currentEpisodeId, live.positionMs, live.durationMs);
      positionMs = get().episodes.find((e) => e.id === currentEpisodeId)?.positionMs ?? positionMs;
      // The refused replay played nothing: a gPodder mark and a saved end of it stay held.
      syncLivePlaybackRef(currentEpisodeId, positionMs, live.durationMs, undefined, true);
      lastPersistedPosMs = positionMs;
    }
    audioController.stopAndClear();
    clearPlaybackGeneration();
    set((s) => ({
      playback: { ...s.playback, positionMs, isPlaying: false, isBuffering: false, playbackError: message },
    }));
  };

  /** The reload itself; `reloadDeadArchiveSource` decides what its refusals say. */
  const loadDeadArchiveSourceAgain = async (ep: Episode): Promise<void> => {
    const gen = activePlaybackGen;
    const lastMs = livePositionOr(ep);
    // The queue and a seek are read when the load starts, so changes made meanwhile stay.
    const replay = () => {
      const { playback } = get();
      const seekedMs = deadArchiveSource?.gen === gen ? deadArchiveSource.resumeMs : undefined;
      const startPositionMs = seekedMs ?? lastMs;
      // A Notes clip on this episode (its seek landed on the dead source) still stops at its end.
      const clipEndMs =
        clipEpisodeId === ep.id ? resumeClipEndMs(playback.clipEndMs, startPositionMs) : null;
      return get().playEpisode(ep.id, {
        startPositionMs,
        clipEndMs: clipEndMs ?? undefined,
        playlistId: playback.activePlaylistId,
        queueIds: playback.queueEpisodeIds,
        keepQueueEdits: true,
      });
    };
    const hasFile = ep.downloadStatus === 'downloaded' && localFileExists(ep.localFileUri);
    if (!isArchivePlaybackEpisode(ep) || hasFile) return replay();
    const reqId = supersedePendingPlays();
    archiveStreamReqId = reqId;
    const link = currentArchiveLink(
      await usePineNotesStore.getState().getArchivedMediaUrl(archiveKeyOf(ep), { ownKey: true })
    );
    if (reqId !== playRequestCounter || activePlaybackGen !== gen || link.kind === 'stale') return;
    if (link.kind !== 'ok') {
      markDeadArchiveSource(gen, link);
      requireArchiveLink(link);
      return;
    }
    // The stream's episode carries the fresh link into the load: it is not asked for twice.
    rememberArchiveLink(ep.id, link.url);
    await replay();
  };

  /**
   * Play after a dead archive source: load it again at the last position, or where the
   * listener seeked since. A library episode goes through `playEpisode`, which tries its
   * publisher first and keeps its own archive fallback. A session stream has only its Archive
   * copy, so it asks first. A newer Play or a Pause meanwhile wins.
   * An unpaid copy resolves with the credits message in the player: transport controls (mini
   * player, CarPlay, gestures) drop errors, so a throw would say nothing there. Any other
   * refusal throws, so a caller that shows errors says why.
   */
  const reloadDeadArchiveSource = async (ep: Episode): Promise<void> => {
    try {
      await loadDeadArchiveSourceAgain(ep);
    } catch (err) {
      if (!(err instanceof ArchivePaymentDueError)) throw err;
    }
  };

  /** The archive key of an episode's copy: an Archive row's choice, a stream's own key, or the library's match. */
  const archiveKeyOf = (ep: Episode): string => {
    const preferred = preferredArchiveKey(ep);
    if (preferred) return preferred;
    const { podcasts } = get();
    const podcast = podcasts.find((p) => p.id === ep.podcastId);
    return archiveKeyForEpisode(ep, podcast, usePineNotesStore.getState().archivedEpisodes, podcasts);
  };

  /**
   * A fresh link to a restored copy's Archive copy: its feed no longer lists it, so once its
   * file is gone the Archive is its only source. Null for any other episode. Signed links
   * expire, so every play and download asks again. The caller takes the link with
   * `requireArchiveLink` right before it uses it, so a key change meanwhile still counts.
   */
  const fetchRestoredCopyLink = async (episode: Episode): Promise<ArchiveLinkResult | null> => {
    const ownKey = restoredCopyArchiveKey(episode);
    if (!ownKey) return null;
    // An Archive row's choice wins over the copy the GUID names (a twin may be unpaid). Its
    // own key names the copy, so a cached list that misses it does not stop the request.
    const archiveKey = preferredArchiveKey(episode) ?? ownKey;
    return usePineNotesStore.getState().getArchivedMediaUrl(archiveKey, { ownKey: true });
  };

  /**
   * The downloads retention cleanup deletes for these podcasts and settings. Cleanup and the
   * settings dry run share it, so "Delete N downloads now?" matches what is deleted. An
   * episode whose swipe Delete can still be undone keeps its file until the Undo expires.
   */
  const planRetentionCleanup = (
    podcasts: Podcast[],
    settings: GlobalSettings,
    shieldEpisodeId: string | null
  ): string[] => {
    const undoEpisodeId = pendingDismissSnapshot?.episodeId;
    return planLibraryRetentionCleanup({
      podcasts,
      episodes: get().episodes,
      settings,
      currentlyPlayingEpisodeId: shieldEpisodeId,
    }).filter((id) => id !== undoEpisodeId);
  };

  const clearPendingDismiss = () => {
    if (pendingDismissTimer) clearTimeout(pendingDismissTimer);
    pendingDismissTimer = null;
    pendingDismissSnapshot = null;
    if (get().pendingDismissUndo) set({ pendingDismissUndo: null });
  };

  /** Ends the swipe-Delete Undo window: the episode's download file is deleted now. */
  const finalizePendingDismiss = async () => {
    const snapshot = pendingDismissSnapshot;
    clearPendingDismiss();
    if (!snapshot) return;
    const ep = get().episodes.find((e) => e.id === snapshot.episodeId);
    // Skip if undone, played again, or imported media (its file is the only copy).
    if (!ep || !ep.isPlayed || ep.podcastId === IMPORTED_MEDIA_PODCAST_ID) return;
    if (get().playback.currentEpisodeId === ep.id) return;
    if (ep.downloadStatus === 'downloaded' || Boolean(ep.localFileUri)) {
      await get().deleteDownload(ep.id);
    } else {
      await get().sweepHiddenShows();
    }
  };

  /** Writes every download column of an episode (the DB clears columns it is not given). */
  const persistEpisodeDownloadState = (ep: Episode) =>
    PineDatabase.updateEpisodeDownloadState({
      episodeId: ep.id,
      // A kill mid-transfer must come back queued, never stuck in "downloading".
      downloadStatus: ep.downloadStatus === 'downloading' ? 'queued' : ep.downloadStatus,
      downloadProgress: ep.downloadStatus === 'downloaded' ? 1 : 0,
      localFileUri: ep.localFileUri,
      fileSizeBytes: ep.fileSizeBytes,
      downloadedAt: ep.downloadedAt,
      downloadError: ep.downloadError,
      downloadedAutomatically: ep.downloadedAutomatically,
    }).catch(() => {});

  /**
   * Stops transfers for a network block or the user's queue pause. Visible downloads pause:
   * the partial file is kept and they return to the queue. On a network block, stream caches
   * are cancelled so they never continue over cellular. "Download Anyway" survives Wi-Fi-only.
   */
  const pauseActiveDownloadsBackToQueue = async (
    reason: TransferStopReason = 'user_pause',
    block: NetworkBlockKind = 'none'
  ) => {
    const silentMap = get().silentStreamCacheById;
    const plan = selectTransfersToStop(
      {
        activeIds: get()
          .episodes.filter((e) => e.downloadStatus === 'downloading')
          .map((e) => e.id),
        silentIds: new Set(Object.keys(silentMap).filter((id) => silentMap[id])),
        wifiBypassIds: wifiBypassEpisodeIds,
      },
      block,
      reason
    );
    const pausedIds = new Set(plan.pauseIds);
    const stoppedIds = new Set([...plan.pauseIds, ...plan.cancelIds]);
    if (stoppedIds.size === 0) return;
    for (const id of stoppedIds) {
      activeDownloadTokens.delete(id);
      pendingDownloadClaims.delete(id);
      wifiBypassEpisodeIds.delete(id);
      if (pausedIds.has(id)) pauseEpisodeDownload(id);
      else cancelEpisodeDownload(id);
    }
    const stoppedStatus = (id: string): Episode['downloadStatus'] =>
      pausedIds.has(id) ? 'queued' : 'not_downloaded';
    set((s) => {
      const nextProg = { ...s.downloadProgressById };
      const nextMetrics = { ...s.downloadMetricsById };
      const nextSilent = { ...s.silentStreamCacheById };
      for (const id of stoppedIds) {
        delete nextProg[id];
        delete nextMetrics[id];
        delete nextSilent[id];
      }
      return {
        downloadProgressById: nextProg,
        downloadMetricsById: nextMetrics,
        silentStreamCacheById: nextSilent,
        episodes: s.episodes.map((e) =>
          stoppedIds.has(e.id)
            ? { ...e, downloadStatus: stoppedStatus(e.id), downloadProgress: 0 }
            : e
        ),
      };
    });
    for (const id of pausedIds) {
      await PineDatabase.updateEpisodeDownloadState({
        episodeId: id,
        downloadStatus: 'queued',
        downloadProgress: 0,
      }).catch(() => {});
    }
  };

  /**
   * Stops and forgets the current episode (deleted, dismissed, unsubscribed). The listener did
   * it, so a completion still running yields, and any load in flight is superseded: it must not
   * commit audio the store no longer tracks. A key change supersedes only a stream's own play
   * (`clearArchiveProgress`), so it passes `supersedeLoads` false: no listener action either,
   * or a library Next or Notes play in flight would fail its still-wanted check. The removed
   * stream's own completion still yields, as it is no longer the current episode.
   */
  const shouldStopControllerForClear = (supersedeLoads: boolean) => {
    if (supersedeLoads) return true;
    const activeEp =
      audioController.getCurrentOrLoadingEpisodeId?.() ?? audioController.getActiveEpisodeId?.() ?? null;
    return !activeEp || activeEp === get().playback.currentEpisodeId || activeEp.startsWith('archive:');
  };

  const clearCurrentEpisode = (supersedeLoads = true) => {
    if (supersedeLoads) {
      noteListenerAction();
      supersedePendingPlays();
    }
    if (shouldStopControllerForClear(supersedeLoads)) {
      clipOpSeq++;
      pendingLocalSwitchEpisodeId = null;
      syncLivePlaybackRef(null, 0, 0, false);
      audioController.stopAndClear();
    }
    set((s) => ({
      playback: {
        ...s.playback,
        currentEpisodeId: null,
        activeMediaType: 'audio',
        usingAlternateMedia: false,
        isPlaying: false,
        isBuffering: false,
        positionMs: 0,
        durationMs: 0,
        clipEndMs: null,
        activeAdSegment: null,
        activePossibleAdSegment: null,
      },
    }));
  };

  const stopPlaybackOfRemovedEpisodes = (removed: Episode[], supersedeLoads = true) => {
    const currentId = get().playback.currentEpisodeId;
    if (currentId && removed.some((e) => e.id === currentId)) clearCurrentEpisode(supersedeLoads);
  };

  /** Runs on the latest state with no await in between, so concurrent unsubscribes compose. */
  const removePodcastFromLibrary = (
    podcast: Podcast,
    params: { deletedAt: number; recordDelta: boolean }
  ): UnsubscribePlan => {
    const s = get();
    const slice: LibrarySlice = {
      podcasts: s.podcasts,
      episodes: s.episodes,
      playlists: s.playlists,
      tombstones: s.tombstones,
      subscriptionDeltas: s.subscriptionDeltas,
      queueEpisodeIds: s.playback.queueEpisodeIds,
      downloadProgressById: s.downloadProgressById,
      downloadMetricsById: s.downloadMetricsById,
      silentStreamCacheById: s.silentStreamCacheById,
    };
    const plan = isSubscribedShow(podcast)
      ? planUnsubscribe(slice, podcast, params)
      : planHiddenShowRemoval(slice, podcast.id);
    const { queueEpisodeIds, ...rest } = plan.next;
    set({ ...rest, playback: { ...s.playback, queueEpisodeIds } });
    return plan;
  };

  /**
   * Called with no await after the store update, so the row delete is queued before any
   * write of a quick re-subscribe. That re-subscribe then owns the password, its own `add`
   * delta and the waiting states, so the old removal leaves them alone.
   */
  const persistUnsubscribe = async (podcast: Podcast, plan: UnsubscribePlan) => {
    await PineDatabase.deletePodcast(podcast.id);
    const resubscribed = () => get().podcasts.some((p) => p.id === podcast.id);
    if (!resubscribed()) await SecureSecrets.deletePodcastPassword(podcast.id);
    for (const pl of plan.changedPlaylists) {
      await PineDatabase.upsertPlaylist(pl).catch(() => {});
    }
    // Save the latest tombstones, so a concurrent unsubscribe's entry is never overwritten.
    if (plan.tombstoned) await PineDatabase.saveSyncTombstones(get().tombstones);
    if (plan.delta && !resubscribed()) await PineDatabase.recordSubscriptionDelta(plan.delta);
    if (!resubscribed()) await dropPendingStatesForFeed(podcast.feedUrl);
  };

  // The feed addresses Podcast Index lists (ADR-047): saved answers go into the privacy rule at
  // launch, before any episode key is made; every token-shaped library feed is asked about by hash
  // when due. A change bumps `listedFeedsEpoch`, so screens that read the rule update.
  const feedListings = createFeedListingService({
    load: () => PineDatabase.loadFeedListings(),
    save: (listings) => PineDatabase.saveFeedListings(listings),
    ask: (hashes) => askFeedListings(hashes),
    search: (title) => searchDirectoryFeedUrls(title),
    now: () => Date.now(),
  });
  onListedFeedsChange(() => {
    set((s) => ({ listedFeedsEpoch: s.listedFeedsEpoch + 1 }));
    // A show that turned public while it plays gets its free ad lookup and ask now (review: Astra F17).
    syncSmartSkipPlaybackState();
  });
  /** Asks about the library's due candidates in the background (launch, foreground, network back, refreshes). */
  const refreshFeedListings = () => {
    feedListings.refresh(get().podcasts, get().directoryIdentities, { wholeLibrary: true }).catch(() => {});
  };
  /**
   * New shows' listings decide their keys, so they are asked about (in one batch) before their
   * first downloads, ad asks and backfills; past FEED_LISTING_SUBSCRIBE_WAIT_MS those go on
   * under the shape rule.
   */
  const waitForFeedListings = (podcasts: readonly ListingShow[]) =>
    Promise.race([
      feedListings.refresh(podcasts, get().directoryIdentities).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, FEED_LISTING_SUBSCRIBE_WAIT_MS)),
    ]);
  /** A directory row's identity for a show just added, in memory at once (saved by `rememberDirectoryIdentity`). */
  const noteDirectoryIdentity = (podcastId: string, identity: DirectoryShowIdentity) => {
    set((s) => ({
      directoryIdentities: parseStoredDirectoryIdentities({
        ...s.directoryIdentities,
        [podcastId]: retainShowIdentity(s.directoryIdentities[podcastId], identity),
      }, installedPodcastIds()),
    }));
  };

  // False until the saved identities were read. A map saved before that would hold only this
  // session's entries and erase every saved one, so nothing is saved until a read succeeds.
  let directoryIdentitiesLoaded = false;
  // Edits made before that read, applied to the saved map once it succeeds: shows
  // unsubscribed, and the old addresses of shows whose feed moved.
  const pendingIdentityForgets = new Set<string>();
  const pendingFeedMoves: { podcastId: string; oldFeedUrl: string }[] = [];
  let identityLimitLogged = false;
  let identityReadFailureLogged = false;

  /** Logs the first failed read (a database error, or a damaged saved map) once a session. */
  const noteIdentityReadFailure = () => {
    if (identityReadFailureLogged) return;
    identityReadFailureLogged = true;
    recordLog('warn', 'Discovery', 'Saved show identities could not be read; they are kept and read again later.');
  };

  /** The library's podcast ids once `initialize` installed it; before, none is known to be gone. */
  const installedPodcastIds = () =>
    get().initialized ? new Set(get().podcasts.map((p) => p.id)) : undefined;

  /**
   * Installs the saved identities with the pending edits applied and this session's over
   * them. When this session changed anything, the result is saved at once, so an edit made
   * while the map was unreadable is never lost to a later failure.
   */
  const installSavedIdentities = (saved: unknown, podcastIds: ReadonlySet<string> | undefined) => {
    if (!identityLimitLogged && exceedsStoredIdentityLimit(saved)) {
      identityLimitLogged = true;
      recordLog('warn', 'Discovery', `Saved show identities exceed ${MAX_STORED_IDENTITIES}; only the newest are read.`);
    }
    const sessionChanged =
      pendingIdentityForgets.size > 0 ||
      pendingFeedMoves.length > 0 ||
      Object.keys(get().directoryIdentities).length > 0;
    set((s) => {
      const merged = mergeDirectoryIdentities(saved, s.directoryIdentities, {
        podcastIds,
        forgotten: pendingIdentityForgets,
      });
      const moved = pendingFeedMoves.reduce(
        (ids, move) => identitiesAfterFeedMove(ids, move.podcastId, move.oldFeedUrl),
        merged
      );
      return { directoryIdentities: moved };
    });
    pendingIdentityForgets.clear();
    pendingFeedMoves.length = 0;
    directoryIdentitiesLoaded = true;
    if (sessionChanged) saveDirectoryIdentities().catch(() => {});
  };

  /**
   * Reads the saved identities when launch could not. When the read fails again, this
   * session's identities and forgets wait in memory, unsaved.
   */
  const ensureDirectoryIdentitiesLoaded = async (): Promise<boolean> => {
    if (directoryIdentitiesLoaded) return true;
    try {
      const saved = await PineDatabase.loadDirectoryIdentities();
      if (!directoryIdentitiesLoaded) installSavedIdentities(saved, installedPodcastIds());
      return true;
    } catch {
      noteIdentityReadFailure();
      return false;
    }
  };

  /** Saves the identities as they are now: saves queue in call order, so the last is the newest. */
  const saveDirectoryIdentities = () => PineDatabase.saveDirectoryIdentities(get().directoryIdentities);

  /** Drops a removed show's directory identity, in the same tick as its removal. */
  const forgetDirectoryIdentity = (podcastId: string) => {
    // Unread, the saved map may still hold it: remember to drop it once the read succeeds.
    if (!directoryIdentitiesLoaded) pendingIdentityForgets.add(podcastId);
    const current = get().directoryIdentities;
    if (!(podcastId in current)) return;
    const next = { ...current };
    delete next[podcastId];
    set({ directoryIdentities: next });
    if (directoryIdentitiesLoaded) saveDirectoryIdentities().catch(() => {});
  };

  /** A moved show's old address stops naming it, so a new show there reads "+ Add". */
  const forgetOldFeedAddress = (podcastId: string, oldFeedUrl: string) => {
    if (!directoryIdentitiesLoaded) pendingFeedMoves.push({ podcastId, oldFeedUrl });
    const current = get().directoryIdentities;
    const next = identitiesAfterFeedMove(current, podcastId, oldFeedUrl);
    if (next === current) return;
    set({ directoryIdentities: next });
    if (directoryIdentitiesLoaded) saveDirectoryIdentities().catch(() => {});
  };

  /**
   * A stale refresh may have written rows for a show that was removed meanwhile. Delete
   * them only if the show is still gone: a quick re-subscribe owns those rows now.
   */
  const discardStaleRefreshWrite = async (podcastId: string) => {
    if (get().podcasts.some((p) => p.id === podcastId)) return;
    await PineDatabase.deletePodcast(podcastId).catch(() => {});
  };

  /** Saves or clears a show's feed password; undefined when the edit leaves it alone. */
  const savePodcastPassword = async (
    podcastId: string,
    newPassword: string | null | undefined
  ): Promise<boolean | undefined> => {
    if (newPassword === undefined) return undefined;
    if (newPassword === null || newPassword === '') {
      await SecureSecrets.deletePodcastPassword(podcastId);
      return false;
    }
    await SecureSecrets.setPodcastPassword(podcastId, newPassword);
    return true;
  };

  /**
   * A settings edit made while a refresh wrote its row saved the older feed fields. Once the
   * refresh has installed the composed record, that record is saved again.
   */
  const resaveRefreshedPodcast = async (refreshed: Podcast, isStale: () => boolean) => {
    const committed = get().podcasts.find((p) => p.id === refreshed.id);
    if (!committed || committed === refreshed || isStale()) return;
    await PineDatabase.upsertPodcast(committed);
  };

  const urlHost = (url: string): string => {
    try {
      return new URL(url).host.toLowerCase();
    } catch {
      return '';
    }
  };

  const canFollowFeedMove = (podcast: Podcast, newFeedUrl: string): boolean => {
    if (podcast.isImportedMedia || findPodcastByFeedUrl(newFeedUrl)) return false;
    const hasCredentials = Boolean(podcast.settings.username || podcast.settings.hasPassword);
    // Feed credentials must never follow a move to another host.
    return !hasCredentials || urlHost(newFeedUrl) === urlHost(podcast.feedUrl);
  };

  const recordFeedMoveDeltas = async (oldUrl: string, newUrl: string) => {
    const now = Date.now();
    const deltas: PendingSubscriptionDelta[] = [
      { feedUrl: oldUrl, op: 'remove', timestamp: now },
      { feedUrl: newUrl, op: 'add', timestamp: now },
    ];
    for (const delta of deltas) await PineDatabase.recordSubscriptionDelta(delta);
    set((s) => ({
      subscriptionDeltas: [
        ...s.subscriptionDeltas.filter((d) => d.feedUrl !== oldUrl && d.feedUrl !== newUrl),
        ...deltas,
      ],
    }));
  };

  /**
   * Follows `<itunes:new-feed-url>`. Pear keys shows by feed URL, so with Pear on a move on
   * one device would duplicate the show on peers; the old address is kept then.
   */
  const adoptMovedFeedUrl = async (podcastId: string, newFeedUrl: string | undefined) => {
    const podcast = get().podcasts.find((p) => p.id === podcastId);
    if (!newFeedUrl || !podcast || get().settings.pearSync.enabled) return;
    if (!canFollowFeedMove(podcast, newFeedUrl)) return;
    set((s) => ({
      podcasts: s.podcasts.map((p) =>
        p.id === podcastId
          ? { ...p, feedUrl: newFeedUrl, etag: undefined, lastModified: undefined }
          : p
      ),
    }));
    // The new address has its own listing answer (review: Carbon F9).
    refreshFeedListings();
    await PineDatabase.patchPodcastFeedUrl(podcastId, newFeedUrl);
    forgetOldFeedAddress(podcastId, podcast.feedUrl);
    await movePendingStates(podcast.feedUrl, newFeedUrl);
    await recordFeedMoveDeltas(podcast.feedUrl, newFeedUrl);
    scheduleCloudBackupSnapshot();
    recordLog('info', 'Refresh', `"${podcast.title}" moved to a new feed address.`);
  };

  const persistMergedTombstones = async (merged: PearMergeResult) => {
    const nextTombstones = mergeSyncTombstones(get().tombstones, merged.mergedTombstones);
    set({ tombstones: nextTombstones });
    await PineDatabase.saveSyncTombstones(nextTombstones);
  };

  /**
   * Applies merged playlists. The merge ran on a snapshot, so a winner replaces a playlist
   * only if it is unchanged since then (this keeps equal-revision tie-breaks) or older.
   */
  const applyMergedPlaylists = async (merged: PearMergeResult, local: PearSyncSnapshot) => {
    const applicable = (live: Playlist | undefined, incoming: Playlist) =>
      !live ||
      isMergeWinnerApplicable(live.updatedAt, local.playlists[incoming.id]?.updatedAt, incoming.updatedAt);
    let applied = false;
    // A subscribing peer knows this show's members. Its winning edits apply before
    // promotion bumps the revision, so a removed entry cannot be published back.
    const shared = new Set(merged.feedsToSubscribe.map(sub => normalizeFeedUrl(sub.feedUrl)));
    const hidden = new Set(get().podcasts.filter(p =>
      p.notSubscribed && !shared.has(normalizeFeedUrl(p.feedUrl))).map(p => p.id));
    const localIds = new Set(get().episodes.filter(e => hidden.has(e.podcastId)).map(e => e.id));
    const incomingLists = merged.playlistsToUpsert.map(pl => keepLocalPlaylistEntries(
      pl, get().playlists.find(p => p.id === pl.id), hidden, localIds
    ));
    for (const pl of incomingLists) {
      if (applicable(get().playlists.find((p) => p.id === pl.id), pl)) {
        await PineDatabase.upsertPlaylist(pl);
        applied = true;
      }
    }
    // A withheld playlist has no local snapshot entry. Check its actual revision too.
    const deleted = merged.mergedTombstones.deletedPlaylists;
    const shouldDelete = (pl: Playlist) => !pl.isBuiltIn && (
      (deleted[pl.id] ?? 0) > pl.updatedAt ||
      (merged.playlistIdsToDelete.includes(pl.id) && local.playlists[pl.id]?.updatedAt === pl.updatedAt)
    );
    const delSet = new Set(get().playlists.filter(shouldDelete).map(pl => pl.id));
    for (const id of delSet) {
      if (get().playlists.some(p => p.id === id && shouldDelete(p))) {
        await PineDatabase.deletePlaylist(id);
        applied = true;
      }
    }
    if (!incomingLists.length && !delSet.size) return;
    const upsertMap = new Map(incomingLists.map((p) => [p.id, p]));
    set((s) => {
      const kept = s.playlists
        .filter((p) => !delSet.has(p.id) || !shouldDelete(p))
        .map((p) => {
          const incoming = upsertMap.get(p.id);
          return incoming && applicable(p, incoming) ? incoming : p;
        });
      for (const [id, pl] of upsertMap) {
        if (!kept.some((k) => k.id === id)) kept.push(pl);
      }
      return { playlists: kept.sort((a, b) => a.displayOrder - b.displayOrder) };
    });
    if (applied) {
      scheduleCloudBackupSnapshot();
    }
  };

  const findPodcastByFeedUrl = (feedUrl: string): Podcast | undefined => {
    const norm = normalizeFeedUrl(feedUrl);
    return get().podcasts.find((p) => normalizeFeedUrl(p.feedUrl) === norm);
  };

  /** A peer's new show, its saved login set first; returns its id, or null when it could not be added. */
  const subscribeFromPeer = async (sub: PearMergeResult['feedsToSubscribe'][number]): Promise<string | null> => {
    try {
      const pod = await get().subscribeToFeed(sub.feedUrl, undefined, {
        suppressSyncDelta: true,
        remoteSubscribedAt: sub.subscribedAt || undefined,
        restoredLogin: { username: sub.settings?.username, hasPassword: sub.settings?.hasPassword },
        // Asked once for the whole merge, before any of these shows downloads (ADR-047).
        skipAutoDownload: true,
        deferListing: true,
      });
      // Revision 0: the peer never edited these, so its defaults must not replace ours.
      const live = get().podcasts.find(p => p.id === pod.id);
      if (sub.settings && live && sub.updatedAt > (live.updatedAt ?? 0)) {
        await get().updatePodcastSettings(pod.id, sub.settings, undefined, {
          fromRemote: true,
          remoteUpdatedAt: sub.updatedAt,
        });
      }
      return pod.id;
    } catch {
      // Offline or feed unreachable right now
      return null;
    }
  };

  const applyPeerSettings = async (
    patch: PearMergeResult['podcastSettingsToUpdate'][number],
    local: PearSyncSnapshot
  ) => {
    const pod = findPodcastByFeedUrl(patch.feedUrl);
    if (!pod || !syncsAsSubscription(pod)) return;
    const atMerge = local.subscriptions[normalizeFeedUrl(patch.feedUrl)]?.settingsUpdatedAt;
    if (!isMergeWinnerApplicable(pod.updatedAt ?? 0, atMerge, patch.updatedAt)) return;
    // Stored even when the values are equal: the newer revision must survive a later merge.
    await get().updatePodcastSettings(pod.id, patch.settings, undefined, {
      fromRemote: true,
      remoteUpdatedAt: patch.updatedAt,
    });
  };

  /**
   * A peer's later re-subscribe raises membership only; this device's backlog line stays.
   * A raise is pushed, so a third peer holding an older tombstone learns the newer time.
   */
  const raisePeerSubscribedAt = async (raises: PearMergeResult['subscribedAtToRaise']) => {
    let raised = false;
    try {
      for (const { feedUrl, subscribedAt } of raises) {
        const pod = findPodcastByFeedUrl(feedUrl);
        if (pod && syncsAsSubscription(pod) && (await raisePeerMembership(pod.id, subscribedAt))) raised = true;
      }
    } finally {
      // A failed write stops the loop; the raises saved before it are still sent.
      if (raised) schedulePearSnapshotPush();
      if (raised) scheduleCloudBackupSnapshot();
    }
  };

  /** Raises a show's membership, the row first (`raiseMembershipRowFirst`). */
  const raisePeerMembership = (podcastId: string, learnedAt: number | undefined) =>
    raiseMembershipRowFirst(
      get().podcasts.find((p) => p.id === podcastId),
      learnedAt,
      Date.now(),
      {
        writeRow: (at) => PineDatabase.patchPodcastPeerSubscribedAt(podcastId, at),
        applyLive: (at) =>
          set((s) => ({
            podcasts: s.podcasts.map((p) =>
              p.id === podcastId ? withPeerSubscribedAt(p, at) : p
            ),
          })),
      }
    );

  const applyMergedSubscriptions = async (merged: PearMergeResult, local: PearSyncSnapshot) => {
    const fromPeer: string[] = [];
    for (const sub of merged.feedsToSubscribe) {
      const id = await subscribeFromPeer(sub);
      if (id) fromPeer.push(id);
    }
    if (fromPeer.length > 0) {
      await waitForFeedListings(get().podcasts.filter((p) => fromPeer.includes(p.id)));
      for (const id of fromPeer) startInitialSubscribeDownloads(id);
    }
    for (const gone of merged.feedsToUnsubscribe) {
      const pod = findPodcastByFeedUrl(gone.feedUrl);
      if (!pod || !syncsAsSubscription(pod)) continue;
      // unsubscribeFromPodcast skips a show subscribed to again while the merge ran.
      await get().unsubscribeFromPodcast(pod.id, {
        suppressSyncDelta: true,
        remoteDeletedAt: gone.deletedAt,
      });
    }
    for (const patch of merged.podcastSettingsToUpdate) await applyPeerSettings(patch, local);
    await raisePeerSubscribedAt(merged.subscribedAtToRaise);
  };

  const applyMergedEpisodeStates = async (merged: PearMergeResult) => {
    if (merged.episodeStatesToApply.length === 0) return;
    const s = get();
    const { changed } = applyPearEpisodeStates(s.episodes, {
      feedUrlByPodcastId: new Map(s.podcasts.filter(syncsAsSubscription).map((p) => [p.id, normalizeFeedUrl(p.feedUrl)])),
      statesByKey: new Map(
        merged.episodeStatesToApply.map((st) => [
          `${normalizeFeedUrl(st.podcastFeedUrl)}::${st.guid}`,
          st,
        ])
      ),
      playingEpisodeId: wantsPlayback(s.playback) ? s.playback.currentEpisodeId : null,
      deletedBookmarks: s.tombstones.deletedBookmarks,
    });
    await commitSyncedEpisodeStates(changed);
  };

  const applyRemotePearSnapshot = async (remote: PearSyncSnapshot) => {
    const run = async () => {
      const state = get();
      if (!remote || remote.deviceId === state.settings.pearSync.deviceId) return;

      const local = buildLocalPearSnapshot({
        deviceId: state.settings.pearSync.deviceId,
        podcasts: state.podcasts,
        episodes: episodesWithLivePosition(),
        playlists: state.playlists,
        tombstones: state.tombstones,
      });

      const merged = mergePearSnapshots(local, remote);
      if (!merged.changed) return;

      await persistMergedTombstones(merged);
      await applyMergedPlaylists(merged, local);
      await applyMergedSubscriptions(merged, local);
      await applyMergedEpisodeStates(merged);
      commitRefreshedQueue();
      sweepAfterRelease();

      await get().updateGlobalSettings({
        pearSync: { ...get().settings.pearSync, lastSyncedAt: Date.now() },
      });
      syncAppIconBadge();
      recordLog(
        'info',
        'PearSync',
        `Merged P2P snapshot from peer (${merged.feedsToSubscribe.length} added, ${merged.episodeStatesToApply.length} episode states).`
      );
    };

    pearMergeChain = pearMergeChain.then(run, run);
    return pearMergeChain;
  };

  // Wire Pear P2P worklet callbacks once
  pearSyncClient.setListeners({
    onStatus: (status, peerCount, err) => {
      set({
        pearRuntime: {
          status,
          peerCount,
          lastError: err ?? null,
        },
      });
    },
    onRemoteSnapshot: (snapshot) => {
      applyRemotePearSnapshot(snapshot).catch((err) => {
        recordLog(
          'warn',
          'PearSync',
          `Merge error: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    },
  });

  const triggerPineNotesCapture = (episode: Episode, podcast: Podcast | undefined) => {
    // A session-only archived copy streams from a short-lived private link: never send it.
    if (isArchivePlaybackEpisode(episode)) return;
    // Offline listens store nothing and must not burn the session trigger so reconnecting
    // while listening or resuming online can still capture Automatic Notes (ADR-056).
    if (get().networkBlockKind === 'offline') return;
    if (notesNotifiedEpisodeIds.has(episode.id)) return;
    const retryAfterMs = notesRetryAfterMsByEpisodeId.get(episode.id);
    if (retryAfterMs !== undefined && Date.now() < retryAfterMs) return;
    notesRetryAfterMsByEpisodeId.delete(episode.id);
    notesNotifiedEpisodeIds.add(episode.id);
    usePineNotesStore
      .getState()
      .onEpisodeListened(
        {
          ...buildCaptureInputFromStoreEpisode(episode, podcast),
          localFilePath:
            episode.downloadStatus === 'downloaded' ? episode.localFileUri : undefined,
        },
        {
          onTransientDefer: (holdUntilMs) => {
            notesNotifiedEpisodeIds.delete(episode.id);
            if (holdUntilMs > Date.now()) {
              notesRetryAfterMsByEpisodeId.set(episode.id, holdUntilMs);
            } else {
              notesRetryAfterMsByEpisodeId.delete(episode.id);
            }
          },
        }
      )
      .catch(() => {});
  };

  const flushSmartSpeedSaved = (force = false) => {
    const now = Date.now();
    const minMs = force ? 1000 : 5000;
    let nextSaved = get().smartSpeedSavedSeconds || 0;

    if (
      accumulatedSmartSpeedMs >= minMs &&
      (force || now - lastSmartSpeedFlushAt >= 15_000)
    ) {
      const wholeSec = Math.floor(accumulatedSmartSpeedMs / 1000);
      if (wholeSec > 0) {
        accumulatedSmartSpeedMs -= wholeSec * 1000;
        lastSmartSpeedFlushAt = now;
        nextSaved += wholeSec;
        smartSpeedSavedDirty = true;
        // Update ONLY the dedicated scalar so root `s.settings` subscribers never re-render!
        set({ smartSpeedSavedSeconds: nextSaved });
      }
    }

    if (!smartSpeedSavedDirty) return;
    if (!force && lastSmartSpeedDbWriteAt === 0) {
      lastSmartSpeedDbWriteAt = now;
      return;
    }
    if (force || now - lastSmartSpeedDbWriteAt >= SMART_SPEED_DB_PERSIST_INTERVAL_MS) {
      smartSpeedSavedDirty = false;
      lastSmartSpeedDbWriteAt = now;
      PineDatabase.saveSmartSpeedSavedSeconds(nextSaved).catch(() => {});
    }
  };

  /**
   * The playing file's own length, as this status measured it. A status without one (a stream
   * that lost it, an error) makes it unknown again: fallback ads then wait for the next measure.
   */
  const recordMeasuredDuration = (status: {
    generation: number;
    isLoaded: boolean;
    error?: unknown;
    durationMs: number;
  }) => {
    const measured = status.isLoaded && !status.error && Number.isFinite(status.durationMs);
    activeMeasuredDurationGen = status.generation;
    activeMeasuredDurationMs = measured && status.durationMs > 0 ? status.durationMs : 0;
  };

  /**
   * Asks the server to find an episode's ads, free, so they are ready when it plays (a download
   * started, a play with none). The notes service reads the episode as it is now and sends
   * nothing for Smart Skip off, a private feed, imported media or a GUID the app made up.
   */
  const askForEpisodeAdTimes = (episodeId: string) => {
    const episode = adTimesEpisodeFor(episodeId);
    if (episode) usePineNotesStore.getState().askForAdTimes(episode).catch(() => {});
  };

  /**
   * Memoizes the sibling episode array per `(podcastId, episodeId)` so repeated resumes keep the
   * same array identity (hitting `siblingCounts` WeakMap in `videoSources.ts`) even after position
   * saves replace the top-level `episodes` array (Astra F6, Neon F2).
   */
  let cachedSiblingsEntry: {
    podcastId: string;
    episodeId: string;
    siblings: readonly Episode[];
  } | null = null;
  let pendingVideoLookupWarmTimer: ReturnType<typeof setTimeout> | null = null;

  const getCachedSiblingsForEpisode = (
    episodes: readonly Episode[],
    podcastId: string,
    episodeId: string
  ): readonly Episode[] => {
    const next: Episode[] = [];
    for (let i = 0; i < episodes.length; i += 1) {
      const candidate = episodes[i];
      if (candidate.podcastId === podcastId && candidate.id !== episodeId) {
        next.push(candidate);
      }
    }
    if (
      cachedSiblingsEntry &&
      cachedSiblingsEntry.podcastId === podcastId &&
      cachedSiblingsEntry.episodeId === episodeId &&
      cachedSiblingsEntry.siblings.length === next.length &&
      next.every((ep, idx) => ep === cachedSiblingsEntry!.siblings[idx])
    ) {
      return cachedSiblingsEntry.siblings;
    }
    cachedSiblingsEntry = { podcastId, episodeId, siblings: next };
    return next;
  };

  /**
   * Schedules the quiet Watch Video lookup on the next tick after an in-app Play/Resume commits,
   * so Play/Resume resolves immediately without scanning show notes synchronously (Astra F6,
   * Neon F2). Re-reads live state and eligibility after awaiting the device cache (Astra F1).
   */
  const scheduleVideoLookupWarm = (episodeId: string) => {
    if (!isAppForegroundActive()) return;
    if (pendingVideoLookupWarmTimer !== null) {
      clearTimeout(pendingVideoLookupWarmTimer);
      pendingVideoLookupWarmTimer = null;
    }
    pendingVideoLookupWarmTimer = setTimeout(() => {
      pendingVideoLookupWarmTimer = null;
      if (!isAppForegroundActive()) return;
      const initial = get();
      if (initial.playback.currentEpisodeId !== episodeId || !initial.playback.isPlaying) return;
      requestBackgroundVideoLookup(
        {
          readCurrent: () => {
            const state = get();
            if (state.playback.currentEpisodeId !== episodeId || !state.playback.isPlaying) {
              return null;
            }
            const ep = state.episodes.find((e) => e.id === episodeId);
            if (!ep) return null;
            const pod = state.podcasts.find((p) => p.id === ep.podcastId);
            return {
              episode: ep,
              podcast: pod,
              isVideo: state.playback.activeMediaType === 'video',
              siblings: () => getCachedSiblingsForEpisode(state.episodes, ep.podcastId, ep.id),
            };
          },
          isForeground: () =>
            isAppForegroundActive() &&
            get().playback.currentEpisodeId === episodeId &&
            get().playback.isPlaying,
        },
        sharedVideoLookup
      ).catch(() => {});
    }, 0);
  };

  /**
   * The length the player measured for `episodeId`'s file playing now; 0 when unknown. Ad times
   * and the seeks past them are bounded by it alone: never by the feed's length, which may be
   * shorter than the server's cut the ad times came from.
   */
  const playerMeasuredDurationMs = (episodeId: string): number =>
    measuredDurationFor(get().playback.currentEpisodeId, episodeId);

  /** A Smart Skip seek target: an ad's end, bounded only by the measured length. */
  const adSkipTargetMs = (episodeId: string, endSec: number): number => {
    const rawTargetMs = Math.round(endSec * 1000);
    const measuredMs = playerMeasuredDurationMs(episodeId);
    return measuredMs > 0 ? Math.min(measuredMs, rawTargetMs) : rawTargetMs;
  };

  /** The download `episode` plays from now, on its primary audio; undefined for anything else. */
  const playingDownload = (episode: Episode, playingLocalFile: boolean): PlayingFile | undefined => {
    const current = get().playback.currentEpisodeId === episode.id;
    const uri = episode.localFileUri;
    if (!playingLocalFile || !uri || (current && get().playback.usingAlternateMedia)) return;
    const key = uri + '|' + (episode.downloadedAt ?? '');
    const sizeBytes = () => {
      if (playingFileSize?.key !== key) playingFileSize = { key, size: localFileSize(uri) };
      return playingFileSize.size;
    };
    return { uri, downloadedAt: episode.downloadedAt, sizeBytes };
  };

  /** `chapterEndMs`: the player's length or the feed's; it ends an open last sponsor chapter only. */
  const getSmartSkipSegmentsForEpisode = (
    episode: Episode,
    podcast: Podcast | undefined,
    chapterEndMs: number
  ): SmartSkipSegment[] => {
    const notesState = usePineNotesStore.getState();
    // Hashed once per episode; an Archive copy finds its note under its archive key.
    const epKey = noteKeyForEpisode(episode, podcast);
    const playingLocalFile =
      get().playback.currentEpisodeId === episode.id
        ? activeSourceLocalGen !== 0 && activeSourceLocalGen === activePlaybackGen
        : episode.downloadStatus === 'downloaded';
    // A DAI-aligned download's times (ADR-049): for this episode and the file whose content hash
    // was found for this download. They win over a sampled-hash exact match, which two cuts of one
    // size can share (review round 2, DeepSeek F1); a download found to be another cut gets no
    // exact match either (final check, Carbon F2).
    const contentHash = resolveAlignedContentHash({
      noted: notesState.episodeContentHashById[episode.id],
      downloadedAt: episode.downloadedAt,
      playingLocalFile,
    });
    const alignedKey = contentHash ? alignedFileKey(epKey, contentHash) : undefined;
    const alignedAdSegs = alignedKey ? notesState.alignedAdSegmentsByFile[alignedKey] : undefined;
    const alignedPossibleAdSegs = alignedAdSegs ? notesState.alignedPossibleAdSegmentsByFile[alignedKey!] : undefined;
    const alignedShowRuns = alignedAdSegs ? notesState.alignedShowRunsByFile[alignedKey!] : undefined;
    if (playingLocalFile && !notesState.daiAlignmentsLoaded) {
      void notesState.retryLoadDaiAlignments();
    }
    const daiState = resolveDownloadDaiState({
      episodeKey: epKey,
      contentHash,
      playingLocalFile,
      divergentFiles: notesState.divergentFiles,
      alignedAdSegmentsByFile: notesState.alignedAdSegmentsByFile,
      alignedVersionByFile: notesState.alignedVersionByFile,
      alignmentsLoaded: notesState.daiAlignmentsLoaded,
    });
    // Exact (audio-hash) segments fit only the downloaded file; a stream can carry other ads.
    const resolvedAudioHash = resolveExactAudioHash({
      hashByEpisodeId: notesState.episodeAudioHashById[episode.id],
      hashByEpisodeKey: notesState.episodeAudioHashByKey[epKey],
      playingLocalFile,
    });
    const hasExactAudioMatch = exactMatchApplies({
      hasExact: Boolean(resolvedAudioHash && Object.prototype.hasOwnProperty.call(notesState.exactAdSegmentsByAudioHash, resolvedAudioHash)),
      aligned: Boolean(alignedAdSegs),
      divergent: Boolean(alignedKey && notesState.divergentFiles[alignedKey]) || daiState !== 'known',
    });
    const exactAdSegs = hasExactAudioMatch
      ? notesState.exactAdSegmentsByAudioHash[resolvedAudioHash!]
      : undefined;
    const exactPossibleAdSegs = hasExactAudioMatch
      ? notesState.exactPossibleAdSegmentsByAudioHash[resolvedAudioHash!]
      : undefined;
    const cachedAdSegs = notesState.adSegmentsByKey[epKey];
    const cachedPossibleAdSegs = notesState.possibleAdSegmentsByKey[epKey];
    const cachedDurationSec = notesState.adDurationSecByKey[epKey];
    const matchingNote =
      notesState.notesByKey[epKey] ??
      notesState.notes.find((n) => n.episodeId && n.episodeId === episode.id);
    const noteAdSegs = matchingNote?.adSegments;
    const notePossibleAdSegs = matchingNote?.possibleAdSegments;
    // The server's measurement of the note's cut; the feed's `durationSec` never authorizes skips.
    const noteDurationSec = matchingNote?.measuredDurationSec;
    // Measured length of the playing audio only (RSS metadata never authorizes fallback auto-skip).
    const measuredDurationMs = playerMeasuredDurationMs(episode.id);
    const playingDurationSec = measuredDurationMs > 0 ? measuredDurationMs / 1000 : undefined;
    // 0 is unbounded: the server bounded the ad times by its own cut's length when saved.
    const adBoundSec = measuredDurationMs / 1000;
    const chapterEndSec = Math.round(chapterEndMs / 1000);
    // The match decisions, from unrounded lengths: a rounded length could keep a stale match.
    const lengthMatches = [cachedDurationSec, noteDurationSec]
      .map((source) => (doesEpisodeAdDurationMatch(playingDurationSec, source) ? 1 : 0))
      .join('');
    const chapterRule = chapterSkipRule(
      episode.chapters,
      episode.chaptersSource,
      playingDownload(episode, playingLocalFile)
    );
    const skipChapters = chapterRule === 'none' ? [] : episode.chapters;
    const chaptersExactToFile = chapterRule === 'auto' && skipChapters.some(isEmbeddedChapter);
    const cacheKey = `${episode.id}|${episode.chapters.length}|${chapterRule}|${chaptersExactToFile ? 1 : 0}|${chapterEndSec}|${measuredDurationMs}|${lengthMatches}|${resolvedAudioHash ?? ''}|${hasExactAudioMatch ? 1 : 0}|${exactAdSegs?.length ?? -1}|${exactPossibleAdSegs?.length ?? -1}|${contentHash ?? ''}|${notesState.daiAlignmentsLoaded ? 1 : 0}|${daiState}|${alignedAdSegs?.length ?? -1}|${alignedShowRuns?.length ?? -1}|${cachedAdSegs?.length ?? 0}|${cachedPossibleAdSegs?.length ?? 0}|${noteAdSegs?.length ?? 0}|${notePossibleAdSegs?.length ?? 0}|${matchingNote?.updatedAt ?? 0}|${matchingNote?.transcript?.length ?? 0}`;
    if (
      cacheKey === smartSkipCacheKey &&
      episode.chapters === smartSkipLastChapters &&
      exactAdSegs === smartSkipLastExactAdRef &&
      exactPossibleAdSegs === smartSkipLastExactPossibleAdRef &&
      alignedAdSegs === smartSkipLastAlignedAdRef &&
      alignedPossibleAdSegs === smartSkipLastAlignedPossibleAdRef &&
      alignedShowRuns === smartSkipLastAlignedShowRunsRef &&
      cachedAdSegs === smartSkipLastAdCacheRef &&
      cachedPossibleAdSegs === smartSkipLastPossibleAdCacheRef &&
      noteAdSegs === smartSkipLastNoteAdRef &&
      notePossibleAdSegs === smartSkipLastNotePossibleAdRef
    ) {
      return smartSkipCachedSegments;
    }

    if (hasExactAudioMatch) {
      // Authoritative exact DAI audio-hash result (even `[]`) suppresses episodeKey & canonical note fallback!
      const hasExactAuto = Array.isArray(exactAdSegs) && exactAdSegs.length > 0;
      const hasExactPossible =
        Array.isArray(exactPossibleAdSegs) && exactPossibleAdSegs.length > 0;
      if (hasExactAuto || hasExactPossible) {
        const resolved = resolveEpisodeAdSegments({
          aiSegments: hasExactAuto ? exactAdSegs : undefined,
          possibleAiSegments: hasExactPossible ? exactPossibleAdSegs : undefined,
          durationSec: adBoundSec,
        });
        smartSkipCachedSegments = resolved.autoSkip;
        smartSkipCachedPossibleSegments = resolved.possible;
      } else {
        smartSkipCachedSegments = [];
        smartSkipCachedPossibleSegments = [];
      }
    } else if (alignedAdSegs) {
      // Exact for that file; the episode's sponsor chapters still count, as the Skip Ad button
      // only (alignment never proves a file ad-free, and chapters are on the publisher's clock).
      // Verified v2 show runs suppress feed chapters that land on verified show audio.
      const resolved = resolveAlignedAdSegments({
        adSegments: alignedAdSegs,
        possibleAdSegments: alignedPossibleAdSegs,
        verifiedShowRuns: alignedShowRuns,
        chapters: skipChapters,
        durationSec: adBoundSec,
        chapterEndSec: chapterEndMs / 1000,
      });
      smartSkipCachedSegments = resolved.autoSkip;
      smartSkipCachedPossibleSegments = resolved.possible;
    } else {
      const resolved = resolveFallbackEpisodeAdSegments({
        playingDurationSec,
        clampDurationSec: adBoundSec,
        chapterEndSec: chapterEndMs / 1000,
        cachedAdSegments: cachedAdSegs,
        cachedPossibleAdSegments: cachedPossibleAdSegs,
        cachedDurationSec,
        noteAdSegments: noteAdSegs,
        notePossibleAdSegments: notePossibleAdSegs,
        noteDurationSec,
        chapters: skipChapters,
        chaptersButtonsOnly: chapterRule !== 'auto',
        chaptersExactToFile,
        divergent: daiState === 'divergent',
        daiStatePending: daiState === 'pending',
        transcript: matchingNote?.transcript,
      });
      smartSkipCachedSegments = resolved.autoSkip;
      smartSkipCachedPossibleSegments = resolved.possible;
    }

    smartSkipCacheKey = cacheKey;
    smartSkipLastChapters = episode.chapters;
    smartSkipLastExactAdRef = exactAdSegs;
    smartSkipLastExactPossibleAdRef = exactPossibleAdSegs;
    smartSkipLastAlignedAdRef = alignedAdSegs;
    smartSkipLastAlignedPossibleAdRef = alignedPossibleAdSegs;
    smartSkipLastAlignedShowRunsRef = alignedShowRuns;
    smartSkipLastAdCacheRef = cachedAdSegs;
    smartSkipLastPossibleAdCacheRef = cachedPossibleAdSegs;
    smartSkipLastNoteAdRef = noteAdSegs;
    smartSkipLastNotePossibleAdRef = notePossibleAdSegs;
    return smartSkipCachedSegments;
  };

  const findActivePossibleAdSegment = (
    posSec: number,
    segments: SmartSkipSegment[]
  ): SmartSkipSegment | null => {
    const seg = findContainingAdSegment(posSec, segments);
    if (!seg) return null;
    if (isSmartSkipSegmentDismissed(seg, dismissedSmartSkipKeys, dismissedSmartSkipRanges)) {
      return null;
    }
    return seg;
  };

  /**
   * A rewind that landed in an ad, from any source: the listener went back to hear it. Auto-skip
   * passes over that ad from now on, also once a later length makes it automatic; its Skip Ad
   * button stays.
   */
  const markRewoundAd = (posSec: number, segments: SmartSkipSegment[]) => {
    const seg =
      findContainingAdSegment(posSec, segments) ??
      findContainingAdSegment(posSec, smartSkipCachedPossibleSegments);
    if (seg) rewoundSmartSkipRanges.push({ startSec: seg.startSec, endSec: seg.endSec });
  };

  /**
   * What auto-skip leaves to the listener: ads they dismissed or rewound into. Ads it took
   * already are passed separately: a final that extends one past its skip is skipped again.
   */
  const autoSkipPassedRanges = (): readonly SmartSkipDismissedRange[] => [
    ...dismissedSmartSkipRanges,
    ...rewoundSmartSkipRanges,
  ];

  /**
   * The ad for the possible-ad Skip Ad button: a possible ad, or in auto mode an automatic one
   * the listener rewound into (manual mode's own button already offers every automatic ad).
   */
  const findPossibleButtonAd = (
    posSec: number,
    segments: SmartSkipSegment[],
    mode: SmartSkipMode
  ): SmartSkipSegment | null =>
    findActivePossibleAdSegment(posSec, smartSkipCachedPossibleSegments) ??
    (mode === 'auto'
      ? findRewoundAdSegment(
          posSec,
          segments,
          rewoundSmartSkipRanges,
          dismissedSmartSkipKeys,
          dismissedSmartSkipRanges
        )
      : null);

  /**
   * How far a seek may go: the length the player measured; else the feed's (or the one a status
   * gave earlier). A Smart Skip seek past an ad passes the feed's: the server's cut the ad came
   * from may be longer than the feed says.
   */
  const seekLimitMs = (episodeId: string, knownDurationMs: number, pastFeedEnd: boolean): number => {
    const measuredMs = playerMeasuredDurationMs(episodeId);
    if (measuredMs > 0) return measuredMs;
    return !pastFeedEnd && knownDurationMs > 0 ? knownDurationMs : Number.MAX_SAFE_INTEGER;
  };

  /** `seekToMs`; `pastFeedEnd` for a Smart Skip seek to an ad's end (`seekLimitMs`). */
  const seekCurrentTo = async (positionMs: number, pastFeedEnd: boolean): Promise<void> => {
    const seekSeq = ++clipOpSeq;
    noteListenerAction();
    const { playback, episodes, podcasts, settings } = get();
    if (!playback.currentEpisodeId) return;
    // The listener chose a place: it is saved from now on, even in a played stream.
    if (heldEnd?.episodeId === playback.currentEpisodeId) heldEnd = null;
    const livePos = getLivePlaybackPosition(playback);
    const prevPosMs = livePos.positionMs;
    const maxMs = seekLimitMs(playback.currentEpisodeId, livePos.durationMs, pastFeedEnd);
    const clamped = Math.max(0, Math.min(maxMs, Math.round(positionMs)));
    moveLiveMarker(clamped);
    // A rewind from the lock screen after this seek (paused, no status between) counts from here.
    if (lastStatus?.episodeId === playback.currentEpisodeId) {
      lastStatus = { ...lastStatus, positionMs: clamped, atMs: Date.now() };
    }
    lastPersistedPosMs = clamped;
    lastPosDbWriteAt = Date.now();

    let nextActiveAdSegment: SmartSkipSegment | null = null;
    let nextActivePossibleAdSegment: SmartSkipSegment | null = null;
    if (playback.currentEpisodeId) {
      const curEp = findEpisodeById(episodes, playback.currentEpisodeId);
      if (curEp) {
        const curPod = findPodcastById(podcasts, curEp.podcastId);
        const effectiveDur = livePos.durationMs || curEp.durationMs;
        const segments = getSmartSkipSegmentsForEpisode(curEp, curPod, effectiveDur);
        if (clamped < prevPosMs) markRewoundAd(clamped / 1000, segments);
        const rules = resolveEffectivePlaybackRules(
          curPod,
          settings,
          playback.activeMediaType
        );
        if (rules.smartSkipMode === 'manual') {
          nextActiveAdSegment = findActiveManualAdSegment(clamped / 1000, segments);
        }
        if (rules.smartSkipMode !== 'off') {
          nextActivePossibleAdSegment = findPossibleButtonAd(clamped / 1000, segments, rules.smartSkipMode);
        }
      }
    }

    set((s) => ({
      playback: {
        ...s.playback,
        positionMs: clamped,
        durationMs: livePos.durationMs,
        clipEndMs: null,
        activeAdSegment: nextActiveAdSegment,
        activePossibleAdSegment: nextActivePossibleAdSegment,
        ...(clamped < prevPosMs ? { lastSmartSkipNotice: null } : {}),
      },
    }));

    // If silent stream-cache completed while streaming, switch cleanly to the local file on seek!
    let switchedToLocal = false;
    if (
      pendingLocalSwitchEpisodeId === playback.currentEpisodeId &&
      !isActiveSourceLocal() &&
      !playback.usingAlternateMedia
    ) {
      const switchResult = await trySwitchCurrentToLocalFile(clamped, wantsPlayback(playback));
      if (switchResult === 'superseded') return;
      switchedToLocal = switchResult === 'switched';
    }
    if (!switchedToLocal) {
      // A scrub of this episode during its own handoff supersedes the saved start.
      // The old screen for another episode has no authority over the incoming item.
      const sameVideo = audioController.isOpeningVideo() &&
        audioController.getCurrentOrLoadingEpisodeId() === playback.currentEpisodeId;
      await seekPlayer(clamped, sameVideo ? audioController.getGeneration() : activePlaybackGen);
    }

    const current = get();
    if (seekSeq === clipOpSeq && current.playback.currentEpisodeId === playback.currentEpisodeId) {
      const position = switchedToLocal ? current.playback.positionMs : clamped;
      const curEp = findEpisodeById(current.episodes, playback.currentEpisodeId);
      if (curEp && curEp.chapters.length > 0) {
        const chIdx = getActiveChapterIndex(curEp.chapters, position);
        chapterSleepBoundaryMs = nextChapterStart(curEp.chapters, position);
        lastLiveChapterEpisodeId = curEp.id;
        lastLiveChapterIdx = chIdx;
      } else if (chapterSleepBoundaryMs !== undefined && position >= chapterSleepBoundaryMs) {
        // A withdrawn chapter still ends a timer on natural playback. A seek
        // beyond it leaves the timer armed for the end of the episode.
        chapterSleepBoundaryMs = undefined;
      }
      commitCurrentPositionToEpisodesList(
        playback.currentEpisodeId,
        position,
        getLivePlaybackPosition(current.playback).durationMs
      );
    }
  };

  /** Live balance of a credit key, or null when it cannot be checked right now. */
  const fetchLiveCreditBalance = async (creditKey: string): Promise<number | null> => {
    try {
      return (await getNotesWalletBalanceApi(creditKey)).balanceMicros;
    } catch {
      return null;
    }
  };

  const restoreNotesCreditKeyFromSnapshot = async (
    rawSnapshotKey: string | undefined
  ): Promise<void> => {
    const restoredCreditKey = rawSnapshotKey ? normalizeCreditKey(rawSnapshotKey) : null;
    if (!restoredCreditKey) return;

    // This device's key is known only once Notes has loaded, and loading moves the wallet
    // change count: an adoption begun before it ends would answer `superseded`.
    await usePineNotesStore.getState().initializeNotes();
    const notesStore = usePineNotesStore.getState();
    const localKey = notesStore.wallet.creditKey;
    if (!notesStore.initialized) {
      // Nothing is adopted over a wallet that could not be read; backups keep the key meanwhile.
      if (!localKey) unadoptedBackupKey = { key: restoredCreditKey, epoch: walletEpoch.current() };
      recordLog('warn', 'CloudBackup', 'Notes could not load; kept the device backup’s recovery key for later.');
      return;
    }
    if (localKey === restoredCreditKey) return;
    // A cached 0 balance can be stale: only a live check may let the backup's key replace ours.
    const localLiveBalanceMicros = localKey ? await fetchLiveCreditBalance(localKey) : null;
    if (
      !shouldAdoptRestoredCreditKey({ restoredKey: restoredCreditKey, localKey, localLiveBalanceMicros })
    ) {
      recordLog('info', 'CloudBackup', 'Kept this device’s Notes recovery key.');
      return;
    }

    // Offline, the key is put in use unverified (cached balance kept); either way only once
    // saved, so the next launch loads the key the app shows. A key change meanwhile (the
    // listener restored one by hand) or a new balance on the key checked here wins.
    const startEpoch = walletEpoch.current();
    const outcome = await notesStore
      .adoptBackupCreditKey(restoredCreditKey, (nowKey) =>
        shouldAdoptRestoredCreditKey({
          restoredKey: restoredCreditKey,
          localKey: nowKey,
          localLiveBalanceMicros: nowKey === localKey ? localLiveBalanceMicros : null,
        })
      )
      .catch(() => 'not_saved' as const);
    // Kept for later backups only when nothing changed the key during the check: a key the
    // listener removed or restored meanwhile must not be overruled. A key whose save failed was
    // to replace the key in use (the rule above), so backups keep it over that key too.
    const keyInUse = usePineNotesStore.getState().wallet.creditKey;
    const keep =
      walletEpoch.isCurrent(startEpoch) && (outcome === 'not_saved' || (outcome === 'superseded' && !keyInUse));
    unadoptedBackupKey = keep ? { key: restoredCreditKey, epoch: startEpoch } : null;
    if (outcome === 'unrecognized') {
      recordLog('warn', 'CloudBackup', 'Skipped unrecognized recovery key from device backup.');
    } else if (outcome === 'not_saved') {
      recordLog(
        'warn',
        'CloudBackup',
        keep
          ? 'Could not save the recovery key from device backup; backups keep it until it can be saved on this device.'
          : 'Could not save the recovery key from device backup; kept this device’s key.'
      );
    } else if (outcome === 'superseded') {
      recordLog('info', 'CloudBackup', 'The recovery key changed while the device backup’s key was checked; kept it.');
    }
  };

  const syncSmartSkipPlaybackState = (onlyPodcastId?: string) => {
    const st = get();
    const curEp = st.episodes.find((e) => e.id === st.playback.currentEpisodeId);
    if (!curEp) return;
    if (onlyPodcastId && curEp.podcastId !== onlyPodcastId) return;
    const curPod = st.podcasts.find((p) => p.id === curEp.podcastId);
    const rules = resolveEffectivePlaybackRules(
      curPod,
      st.settings,
      st.playback.activeMediaType
    );
    if (rules.smartSkipMode === 'off') {
      set((s) => ({
        playback: {
          ...s.playback,
          activeAdSegment: null,
          activePossibleAdSegment: null,
          lastSmartSkipNotice: null,
        },
      }));
    } else if (st.playback.clipEndMs === null) {
      const livePos = getLivePlaybackPosition(st.playback);
      const effectiveDur = livePos.durationMs || curEp.durationMs;
      const segments = getSmartSkipSegmentsForEpisode(curEp, curPod, effectiveDur);
      const posSec = livePos.positionMs / 1000;
      const active =
        rules.smartSkipMode === 'manual'
          ? findActiveManualAdSegment(posSec, segments)
          : null;
      const activePossible = findPossibleButtonAd(posSec, segments, rules.smartSkipMode);
      set((s) => ({
        playback: {
          ...s.playback,
          activeAdSegment: active,
          activePossibleAdSegment: activePossible,
        },
      }));
    } else {
      set((s) => ({
        playback: {
          ...s.playback,
          activeAdSegment: null,
          activePossibleAdSegment: null,
        },
      }));
    }
    if (rules.smartSkipMode !== 'off') {
      const isLocal =
        curEp.downloadStatus === 'downloaded' && localFileExists(curEp.localFileUri);
      usePineNotesStore
        .getState()
        .ensureAdTimestampsForEpisode({
          ...buildCaptureInputFromStoreEpisode(curEp, curPod),
          localFilePath: isLocal ? curEp.localFileUri : undefined,
        })
        // After the free lookup: only an episode still without ad times asks.
        .then(() => askForEpisodeAdTimes(curEp.id))
        .catch(() => {});
    }
  };

  const pauseActiveStreamForWifiPolicy = (reason?: string) => {
    const st = get();
    // The store may still show the outgoing local episode while the next URL opens.
    const opening = audioController.isOpeningRemoteVideo();
    if (!opening && (!st.playback.currentEpisodeId || isActiveSourceLocal() ||
        (!st.playback.isPlaying && !st.playback.isBuffering))) return;
    supersedePendingPlays();
    if (opening) clearDroppedLoad(lastLoadStartReqId);
    else audioController.pause();
    set((s) => ({
      playback: {
        ...s.playback,
        isPlaying: false,
        isBuffering: false,
        playbackError: reason || 'Streaming paused because Stream on Wi-Fi Only is enabled.',
      },
    }));
    recordLog('info', 'Playback', 'Paused cellular stream (Stream on Wi-Fi Only enabled).');
  };

  /** True while the current generation plays the downloaded file, not a remote stream. */
  const isActiveSourceLocal = () =>
    activeSourceLocalGen !== 0 && activeSourceLocalGen === activePlaybackGen;

  /** What the player does with `episodeId`, for reading its chapters (see `ChapterAudio`). */
  const chapterAudioFor = (episodeId: string): ChapterAudio => {
    const { playback } = get();
    if (playback.currentEpisodeId !== episodeId || audioController.getActiveEpisodeId() !== episodeId) {
      return 'idle';
    }
    return isActiveSourceLocal() && !playback.usingAlternateMedia ? 'file' : 'other';
  };

  const loadChapters = createChapterLoader({
    episode: (id) => get().episodes.find((e) => e.id === id),
    audio: chapterAudioFor,
    fileSize: localFileSize,
    json: (url) => fetchExternalChapters(url),
    cacheImages: cacheChapterImages,
    releaseImages: releaseChapterImages,
    missingImage: isChapterImageMissing,
    file: (uri) => readLocalId3Chapters(uri, (path) => new File(path).open(FileMode.ReadOnly)),
    save: async (id, chapters, source, previous, requestedUrl) => {
      set((s) => ({
        episodes: s.episodes.map((e) => e.id === id ? { ...e, chapters, chaptersSource: source } : e),
      }));
      if (get().playback.currentEpisodeId === id) {
        const position = getLivePlaybackPosition(get().playback).positionMs;
        if (chapterSleepArmed && chapters.length) chapterSleepBoundaryMs = nextChapterStart(chapters, position);
      }
      await PineDatabase.updateEpisodeChapters(id, chapters, source, previous, requestedUrl);
    },
  });

  /**
   * When a silent stream cache finishes while the episode is still streaming remotely,
   * seamlessly hand off playback to the local file at `targetPosMs` on the next natural
   * boundary (`pause -> play` or user `seekToMs`).
   */
  const trySwitchCurrentToLocalFile = async (
    targetPosMs: number,
    autoPlay: boolean
  ): Promise<'switched' | 'superseded' | 'fallback'> => {
    if (localSwitchInFlight) return 'fallback';
    const st = get();
    const epId = st.playback.currentEpisodeId;
    if (
      !epId ||
      pendingLocalSwitchEpisodeId !== epId ||
      isActiveSourceLocal() ||
      st.playback.usingAlternateMedia
    ) {
      return 'fallback';
    }
    const ep = st.episodes.find((e) => e.id === epId);
    if (!ep || ep.downloadStatus !== 'downloaded' || !localFileExists(ep.localFileUri)) {
      pendingLocalSwitchEpisodeId = null;
      return 'fallback';
    }
    const podcast = st.podcasts.find((p) => p.id === ep.podcastId);
    const rules = resolveEffectivePlaybackRules(podcast, st.settings, st.playback.activeMediaType);
    const reqId = supersedePendingPlays();
    lastLoadStartReqId = reqId;
    localSwitchInFlight = true;
    try {
      const loadRes = await audioController.loadAndPlay({
        episode: ep,
        podcast,
        beforeStream: () => streamAllowedNow(() => reqId !== lastLoadStartReqId),
        startPositionMs: targetPosMs,
        playbackRate: st.playback.playbackSpeed || rules.playbackSpeed,
        skipForwardSeconds: rules.skipForwardSeconds,
        skipBackwardSeconds: rules.skipBackwardSeconds,
        autoPlay,
        showLockScreenArtwork: st.settings.lockScreenArtwork,
        remoteMediaSkip: st.settings.remoteMediaSkip,
        volumeAdjustment: st.settings.volumeAdjustment,
        smartSpeed: rules.smartSpeed,
        smartSpeedLevel: st.settings.smartSpeedLevel ?? 'gentle',
        voiceBoost: rules.voiceBoost,
      });
      const outcome = classifyLoadOutcome({
        superseded: loadRes.superseded,
        requestIsCurrent: reqId === playRequestCounter,
      });
      if (outcome === 'discard') return 'superseded';
      const shouldPlay = autoPlay && !loadRes.paused && outcome === 'commit_playing';
      targetPosMs = loadRes.videoPositionMs ?? targetPosMs;
      if (!shouldPlay) audioController.pause();
      const postLocalState = get();
      const postLocalPod = findPodcastById(postLocalState.podcasts, ep.podcastId);
      const postLocalRules = resolveEffectivePlaybackRules(
        postLocalPod,
        postLocalState.settings,
        postLocalState.playback.activeMediaType
      );
      audioController.setSmartSpeed(postLocalRules.smartSpeed);
      audioController.setSmartSpeedLevel(postLocalState.settings.smartSpeedLevel ?? 'gentle');
      audioController.setVoiceBoost(postLocalRules.voiceBoost);

      pendingLocalSwitchEpisodeId = null;
      activePlaybackGen = loadRes.generation;
      activeSourceLocalGen = loadRes.playingLocal ? loadRes.generation : 0;
      beginLoadAt(loadRes.generation, targetPosMs);
      const effectiveDur = getLivePlaybackPosition(st.playback).durationMs || ep.durationMs;
      syncLivePlaybackRef(ep.id, targetPosMs, effectiveDur, false);
      lastPersistedPosMs = targetPosMs;
      lastPosDbWriteAt = Date.now();
      pausedAtMs = shouldPlay ? null : Date.now();
      lastStatusPlaying = shouldPlay;
      lastStatusPlayingGen = loadRes.generation;
      stickyPlaybackError = false;

      set((s) => ({
        playback: {
          ...s.playback,
          positionMs: targetPosMs,
          durationMs: effectiveDur,
          playbackSpeed: loadRes.effectiveRate,
          smartSpeedTrimming: false,
          isPlaying: shouldPlay,
          isBuffering: false,
          playbackError: null,
          ...(shouldPlay
            ? { clipEndMs: resumeClipEndMs(s.playback.clipEndMs, targetPosMs) }
            : {}),
        },
      }));
      recordLog(
        'info',
        'Playback',
        `Switched "${ep.title}" to local file at ${Math.round(targetPosMs / 1000)}s.`
      );
      // The file may carry other ad breaks than the stream: read its own chapters.
      loadChapters(ep.id).catch(() => {});
      return 'switched';
    } catch {
      pendingLocalSwitchEpisodeId = null;
      if (reqId === lastLoadStartReqId && !audioController.getActiveEpisodeId()) {
        clearDroppedLoad(reqId);
        return 'superseded';
      }
      return reqId !== playRequestCounter ? 'superseded' : 'fallback';
    } finally {
      localSwitchInFlight = false;
    }
  };

  /** Records an explicit queue edit for next-episode picks and for loads still running. */
  const recordQueueEdit = (action: QueueEditAction) => {
    queueEdits = recordQueueEditAction(queueEdits, action);
    queueEditLog = appendQueueEditLog(queueEditLog, action);
  };

  /**
   * Applies an explicit queue edit to Up Next and records it, so the two always agree: Add to
   * Queue moves the episode to the end and records it as appended (round 12).
   */
  const editQueue = (action: QueueEditAction) => {
    const { queueEpisodeIds, currentEpisodeId } = get().playback;
    // Add to Queue on the current episode has nowhere to move it (the action sheet hides it):
    // nothing changes, and nothing is logged for a load to replay elsewhere.
    if (action.kind === 'add_to_end' && action.episodeId === currentEpisodeId) return;
    const edited = applyQueueEdit(queueEpisodeIds, currentEpisodeId, queueEdits, action);
    set((s) => ({ playback: { ...s.playback, queueEpisodeIds: edited.queue } }));
    queueEdits = edited.edits;
    queueEditLog = appendQueueEditLog(queueEditLog, action);
    scheduleSessionSave();
    if (action.kind === 'remove') sweepAfterRelease();
  };

  const activePlaylistOf = (curState: PineStoreState) =>
    curState.playback.activePlaylistId
      ? curState.playlists.find((pl) => pl.id === curState.playback.activePlaylistId)
      : undefined;

  /** The session as the next-episode rules see it: queue, edits, playlist and run state. */
  const sessionNextInput = (
    currentEpisodeId: string,
    curState: PineStoreState,
    options: { allowLoop: boolean; queueIds?: string[] }
  ): NextEpisodeInput => ({
    currentEpisodeId,
    queueIds: options.queueIds ?? curState.playback.queueEpisodeIds,
    queueEdits,
    activePlaylist: activePlaylistOf(curState),
    episodes: curState.episodes,
    podcastsById: buildPodcastsMap(curState.podcasts),
    priorityPlay: curState.settings.priorityPlay,
    allowLoop: options.allowLoop && curState.settings.loopLists,
    loopLists: curState.settings.loopLists,
    wrapped: queueWrapped && curState.settings.loopLists,
    unplayedOnlyIds: fallbackAppendedIds,
  });

  /**
   * Local-only listener touch (queuing or starting playback). Sets `listenerTouchedAt` in
   * memory and SQLite without touching `updatedAt` (the sync revision) and refreshes the badge.
   */
  const applyLocalListenerTouch = (
    episodeId: string,
    touch: (episode: Episode, nowMs: number) => Episode
  ) => {
    const live = get().episodes.find((e) => e.id === episodeId);
    if (!live || isArchivePlaybackEpisode(live)) return;
    const nowMs = Date.now();
    if (touch(live, nowMs) === live) return;
    set((s) => ({
      episodes: s.episodes.map((e) => (e.id === episodeId ? touch(e, nowMs) : e)),
    }));
    PineDatabase.markEpisodeListenerTouched(episodeId, nowMs).catch(() => {});
    syncAppIconBadge();
  };

  /**
   * Queuing a back-catalogue episode counts as a touch, so it stays in Unplayed after it
   * leaves Up Next. On this device only: the sync revision is not stamped.
   */
  const touchQueuedEpisode = (episodeId: string) =>
    applyLocalListenerTouch(episodeId, withQueueTouch);

  /**
   * Starting playback counts as a touch right away, while the episode plays and before pause
   * or seek commits a live position. On this device only: the sync revision is not stamped.
   */
  const touchPlayedEpisode = (episodeId: string) =>
    applyLocalListenerTouch(episodeId, withPlayTouch);

  // Play Next and the user's queue order win; Priority Play only orders app-picked episodes.
  // A show that runs out moves on to an Unplayed snapshot before Loop Lists repeats it (ADR-041).
  const resolveNextEpisodeSelection = (
    currentEpisodeId: string,
    curState: PineStoreState,
    options: { allowLoop: boolean; queueIds?: string[] }
  ): ContinuousNextSelection =>
    resolveContinuousNext(sessionNextInput(currentEpisodeId, curState, options), {
      playlists: curState.playlists,
      passedIds: [...passedEpisodeIds],
    });
  peekNextEpisodeId = () =>
    resolveNextEpisodeSelection(get().playback.currentEpisodeId ?? '', get(), { allowLoop: true }).nextId ?? null;

  /**
   * Up Next shows what Next will play: the effective upcoming part. With Priority Play, Next
   * merges the playing playlist again; in every queue, a passed Play Next pin plays right after
   * the current episode and removed entries go. So whenever the current episode or an input of
   * that queue changes, Up Next takes it. The stored history stays as it is (`upNextQueue`).
   * It only sets the queue and saves the session; it never starts or stops playback.
   */
  const commitRefreshedQueue = () => {
    const state = get();
    const currentId = state.playback.currentEpisodeId;
    if (!currentId) return;
    const input = sessionNextInput(currentId, state, { allowLoop: false });
    const queueIds = upNextQueue(input);
    const shown = state.playback.queueEpisodeIds;
    if (queueIds.length === shown.length && queueIds.every((id, i) => id === shown[i])) return;
    set((s) => ({ playback: { ...s.playback, queueEpisodeIds: queueIds } }));
    scheduleSessionSave();
  };

  /** Marks a play request as loading until it settles, so completion and retention yield. */
  const trackPendingPlay = async <T>(episodeId: string, play: () => Promise<T>): Promise<T> => {
    const before = playOrder;
    const run = play();
    const reqId = pendingPlay.take(before, playOrder, episodeId);
    try {
      return await run;
    } finally {
      pendingPlay.release(reqId);
      if (reqId !== null) sweepAfterRelease();
    }
  };

  /**
   * Starts playing the chosen next episode, checking `stillWanted` at each load step. The
   * session keeps its playlist (none in a show). Only Next is the listener's own request.
   */
  const startAdvance = (
    nextId: string,
    selection: ContinuousNextSelection,
    how: { automatic: boolean; stillWanted: () => boolean }
  ) => {
    if (selection.source === 'unplayed_fallback') {
      queueEdits = dropQueuePins(queueEdits);
      rememberRunIds(fallbackAppendedIds, selection.appendedIds ?? []);
    }
    const done = get().playEpisode(nextId, {
      playlistId: get().playback.activePlaylistId,
      queueIds: selection.queueIds,
      keepQueueEdits: true,
      startPositionMs: selection.looped ? 0 : undefined,
      wrapsQueue: selection.looped,
      automatic: how.automatic,
      stillWanted: how.stillWanted,
    });
    return { done, reqId: playOrder };
  };

  /** A failed advance pauses and says why, unless a newer request already owns playback. */
  const pauseAfterFailedAdvance = (err: unknown, advanceReqId: number, logLabel: string) => {
    if (playRequestCounter !== advanceReqId) return;
    audioController.pause();
    const msg = err instanceof Error ? err.message : 'Unable to advance to next episode.';
    // The outgoing episode's pause status must not wipe the reason away.
    stickyPlaybackError = true;
    streamErrorMark = null;
    set((s) => ({ playback: { ...s.playback, isPlaying: false, playbackError: msg } }));
    recordLog('warn', 'Playback', `${logLabel}: ${msg}`);
  };

  /**
   * The media variant a load of the current episode keeps when the player no longer holds it
   * (a dropped load cleared it, or an advance replaced it): the Audio Only or Video choice stays.
   */
  const clearedPlayerVariant = (
    state: PineStoreState,
    episode: Episode
  ): { url: string; type: MediaType } | null => {
    const { playback } = state;
    // Cleared (a dropped load, a cold restore) or replaced (an advance loading the next).
    if (playback.currentEpisodeId !== episode.id) return null;
    if (playerHoldsLiveItem(episode.id, false)) return null;
    const { alternateMediaUrl: url, alternateMediaType: type } = episode;
    const native = hasNativeAlternateMedia(episode);
    return playback.usingAlternateMedia && url && type && native ? { url, type } : null;
  };

  /**
   * Stream on Wi-Fi Only, checked on the network of this moment. Throws when it blocks the
   * stream; false when the request was dropped while it checked.
   */
  const streamAllowedNow = async (dropped: () => boolean): Promise<boolean> => {
    const net = await canStreamOnCurrentNetwork(get().settings.wifiOnlyStreaming);
    if (dropped()) return false;
    if (!net.allowed) throw new Error(net.reason || STREAM_BLOCKED_MESSAGE);
    return true;
  };

  const saveAndClearPlaybackGeneration = () => {
    const { playback } = get();
    if (playback.currentEpisodeId) {
      const live = getLivePlaybackPosition(playback);
      // Before the generation goes: a completion's saved end of that item still holds.
      commitCurrentPositionToEpisodesList(
        playback.currentEpisodeId,
        live.positionMs,
        live.durationMs
      );
    }
    clearPlaybackGeneration();
  };

  /**
   * A dropped load that reached the native player (a Next, an auto-advance or a Notes play no
   * longer wanted): the player and the lock screen are cleared, unless a newer load owns them
   * by now. The store keeps its episode, paused at its live position, and the next Play loads
   * it cold.
   */
  const clearDroppedLoad = (reqId: number) => {
    if (lastLoadStartReqId !== reqId) return;
    audioController.stopAndClear();
    saveAndClearPlaybackGeneration();
    set((s) => ({ playback: { ...s.playback, isPlaying: false, isBuffering: false } }));
  };

  /** Retention keeps what plays, what is still loading, and any extra episode (the next one). */
  const playbackShield = (...extra: string[]): string[] =>
    [get().playback.currentEpisodeId, pendingPlay.episodeId, ...extra].filter(
      (id): id is string => Boolean(id)
    );

  /**
   * Retention after the playing episode is marked played (the threshold can be 100%): what
   * plays, what loads, and the episode that would play next keep their files.
   */
  const currentEpisodeShield = (episodeId: string): string[] => {
    const next = resolveNextEpisodeSelection(episodeId, get(), { allowLoop: true }).nextId;
    return playbackShield(...(next ? [next] : []));
  };

  /** Retention cleanup that never fails its caller: an error is logged and playback goes on. */
  const runRetentionCleanupQuietly = async (podcastId: string, shield?: RetentionShield) => {
    try {
      await get().runRetentionCleanupForPodcast(podcastId, shield);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordLog('warn', 'Retention', `Retention cleanup failed: ${msg}`);
    }
  };

  const completionMarks = (): CompletionMarks => ({
    generation: activePlaybackGen,
    playRequest: playRequestCounter,
    listenerAction: listenerActionCounter,
  });

  /** An episode end (or a clip that ends with it) uses up an end-of-episode or chapter timer. */
  const consumeEpisodeEndSleepTimer = (): SleepTimerMode['type'] | null => {
    const type = get().playback.sleepTimer.type;
    if (type !== 'end_of_episode' && type !== 'end_of_chapter') return null;
    chapterSleepArmed = false;
    set((s) => ({
      playback: { ...s.playback, sleepTimer: { type: 'off' }, sleepRemainingMs: null },
    }));
    return type;
  };

  /** The playlist the session plays from, if its id still resolves. */
  const livePlaylist = (state: PineStoreState): Playlist | undefined => {
    const id = state.playback.activePlaylistId;
    return id ? state.playlists.find((pl) => pl.id === id) : undefined;
  };

  /** Continuous Play for the live session: its playlist's switch, or the global setting. */
  const continuousPlayOn = (state: PineStoreState): boolean => {
    const playlist = livePlaylist(state);
    return playlist ? playlist.continuousPlay : state.settings.continuousPlayback;
  };

  /** Playback stops at an episode end: nothing plays next. */
  const stopAtEpisodeEnd = () => {
    audioController.pause();
    set((s) => ({
      playback: {
        ...s.playback,
        isPlaying: false,
        activeAdSegment: null,
        activePossibleAdSegment: null,
      },
    }));
  };

  /** The one retention cleanup after an episode end, once its outcome is known. */
  const cleanupAfterCompletion = async (
    finished: Episode,
    outcome: CompletionOutcome,
    nextId: string | null = null
  ) => {
    // Read now, not when the episode ended: what plays and loads at this moment stays.
    const shield = completionRetentionShield({
      outcome,
      currentId: get().playback.currentEpisodeId,
      pendingId: pendingPlay.episodeId,
      nextId,
      queueIds: get().playback.queueEpisodeIds,
    });
    await runRetentionCleanupQuietly(finished.podcastId, shield);
  };

  /**
   * After a load commits: the played episode it replaced, kept current at its end (Continuous
   * Play off), loses its file now if retention says so, with the shield read at this moment.
   */
  const cleanupReplacedEpisode = (
    replacedId: string | null,
    startedId: string,
    automatic: boolean
  ) => {
    const replaced = get().episodes.find((e) => e.id === replacedId);
    const podcastId = replacedEpisodeCleanup({ replaced, startedId, automatic });
    if (!podcastId) return;
    const shield = completionRetentionShield({
      outcome: 'stop',
      currentId: get().playback.currentEpisodeId,
      pendingId: pendingPlay.episodeId,
      nextId: null,
      queueIds: get().playback.queueEpisodeIds,
    });
    // It logs its own failure; playback never waits on it.
    runRetentionCleanupQuietly(podcastId, shield).catch(() => {});
  };

  /** The target of a Next or an auto-advance still loading, read live. */
  const liveAdvanceTarget = (
    state: PineStoreState,
    nextId: string,
    selection: ContinuousNextSelection
  ): AdvanceTarget => {
    const next = state.episodes.find((e) => e.id === nextId);
    const showSubscribed =
      next !== undefined &&
      (isArchivePlaybackEpisode(next) || state.podcasts.some((p) => p.id === next.podcastId));
    return {
      next,
      showSubscribed,
      removed: queueEdits.removedIds.includes(nextId),
      fromFallback: needsUnplayedAtCommit({
        selection,
        nextId,
        appendedIds: fallbackAppendedIds,
        placedByListener: isPlacedByListener(queueEdits, nextId),
      }),
    };
  };

  /** A duration sleep timer can pass its deadline while a finished player sends no status. */
  const sleepDeadlinePassed = (state: PineStoreState): boolean => {
    const timer = state.playback.sleepTimer;
    return timer.type === 'duration' && timer.endsAtMs <= Date.now();
  };

  /** Ends a duration sleep timer whose deadline passed with no status to enforce it. */
  const expireSleepTimer = () => {
    latestSleepRemainingMs = null;
    audioController.restoreBaseVolume();
    set((s) => ({
      playback: { ...s.playback, sleepTimer: { type: 'off' }, sleepRemainingMs: null },
    }));
    recordLog('info', 'Playback', 'Sleep timer expired — playback stopped at episode end.');
  };

  /** Whether an auto-advance still loading should start: checked live at each load step. */
  const advanceWantedNow = (
    nextId: string,
    selection: ContinuousNextSelection,
    atEnd: CompletionMarks
  ): boolean => {
    const state = get();
    const manual = livePlaylist(state)?.isSmart === false;
    const timerType = state.playback.sleepTimer.type;
    const episodeEndTimerArmed = timerType === 'end_of_episode' || timerType === 'end_of_chapter';
    const wanted = advanceStillWanted({
      ...liveAdvanceTarget(state, nextId, selection),
      listenerActed: listenerActionCounter !== atEnd.listenerAction,
      continuousPlay: continuousPlayOn(state),
      sleepTimerExpired: sleepDeadlinePassed(state),
      episodeEndTimerArmed,
      placedByListener: manual || isPlacedByListener(queueEdits, nextId),
      looped: selection.looped,
      loopLists: state.settings.loopLists,
      playlist: livePlaylist(state),
      nowMs: Date.now(),
    });
    // The episode it was set for has ended: the timer has done its job.
    if (!wanted && episodeEndTimerArmed) consumeEpisodeEndSleepTimer();
    return wanted;
  };

  /** Auto-advance after an episode ends, then the one retention cleanup for the finished show. */
  const advanceAfterCompletion = async (
    selection: ContinuousNextSelection,
    nextId: string,
    finished: Episode,
    atEnd: CompletionMarks
  ) => {
    let dropped = false;
    const stillWanted = () => {
      const wanted = advanceWantedNow(nextId, selection, atEnd);
      if (!wanted) dropped = true;
      return wanted;
    };
    const advance = startAdvance(nextId, selection, { automatic: true, stillWanted });
    try {
      await advance.done;
    } catch (err) {
      pauseAfterFailedAdvance(err, advance.reqId, 'Auto-advance paused');
    }
    const listenerActed = listenerActionCounter !== atEnd.listenerAction;
    // No longer wanted while it loaded, and nobody else took over: stop quietly, no error.
    const abandoned = dropped && !listenerActed && playRequestCounter === advance.reqId;
    if (abandoned && sleepDeadlinePassed(get())) expireSleepTimer();
    if (abandoned) stopAtEpisodeEnd();
    const outcome: CompletionOutcome = listenerActed ? 'yield' : abandoned ? 'stop' : 'advance';
    await cleanupAfterCompletion(finished, outcome, nextId);
  };

  /** Counts one more finished episode for its show (an Archive stream belongs to none). */
  const countEpisodeCompleted = async (episode: Episode) => {
    if (!recordsStats(episode.podcastId)) return;
    const existingStat = get().stats[episode.podcastId] ?? {
      podcastId: episode.podcastId,
      totalListenedSeconds: 0,
      episodesCompleted: 0,
      lastListenedAt: Date.now(),
    };
    const updatedStat: ListeningStatEntry = {
      ...existingStat,
      episodesCompleted: existingStat.episodesCompleted + 1,
      lastListenedAt: Date.now(),
    };
    set((s) => ({ stats: { ...s.stats, [episode.podcastId]: updatedStat } }));
    await PineDatabase.upsertStat(updatedStat);
  };

  const warnPlaybackFailure = (label: string) => (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    recordLog('warn', 'Playback', `${label} failed: ${msg}`);
  };

  /**
   * Records a finished episode: played, Notes capture, stats. A failed write is logged and
   * completion goes on, so the next episode still plays and the cleanup still runs.
   */
  const recordEpisodeFinished = async (episode: Episode, podcast: Podcast | undefined) => {
    flushListeningStats(episode.podcastId, true);
    flushSmartSpeedSaved(true);
    // Cleanup waits until the next episode is known, so it never deletes that one's file.
    await get()
      .setEpisodePlayed(episode.id, true, {
        skipRetention: true,
        skipNotesCapture: true,
        trigger: 'finished',
      })
      .catch(warnPlaybackFailure('Marking the finished episode played'));
    notesNotifiedEpisodeIds.delete(episode.id);
    notesRetryAfterMsByEpisodeId.delete(episode.id);
    triggerPineNotesCapture(episode, podcast);
    await countEpisodeCompleted(episode).catch(warnPlaybackFailure('Counting the episode'));
  };

  const handleEpisodeCompleted = async (episodeId: string) => {
    if (finishingGuardEpisodeId === episodeId) return;
    finishingGuardEpisodeId = episodeId;
    // Taken when the episode ends: whatever the listener does from here on wins.
    const atEnd = completionMarks();
    const playLoadingAtEnd = pendingPlay.isLoading;
    try {
      const state = get();
      const episode = state.episodes.find((e) => e.id === episodeId);
      if (!episode) return;
      const podcast = state.podcasts.find((p) => p.id === episode.podcastId);
      await recordEpisodeFinished(episode, podcast);

      // A tap still loading at the end, or a play, pause, resume, seek or clip since, wins.
      if (
        !completionMayAdvance({
          episodeId,
          currentEpisodeId: get().playback.currentEpisodeId,
          playLoadingAtEnd,
          atEnd,
          now: completionMarks(),
        })
      ) {
        // The episode did end: a timer set to stop there has done its job. Once another
        // episode is current, the timer belongs to that one.
        if (get().playback.currentEpisodeId === episodeId) consumeEpisodeEndSleepTimer();
        await cleanupAfterCompletion(episode, 'yield');
        return;
      }

      // Sleep timer: consume BOTH end_of_episode AND end_of_chapter on episode boundary!
      const sleepType = consumeEpisodeEndSleepTimer();
      if (sleepType) {
        audioController.pause({ deactivateImmediately: true });
        set((s) => ({ playback: { ...s.playback, isPlaying: false } }));
        await cleanupAfterCompletion(episode, 'stop');
        recordLog('info', 'Playback', `Sleep timer paused at end of episode (${sleepType}).`);
        return;
      }

      // Re-read LATEST store state after async awaits so settings / queue / playlist toggles take effect
      const latestState = get();
      const selection = continuousPlayOn(latestState)
        ? resolveNextEpisodeSelection(episodeId, latestState, {
            allowLoop: latestState.settings.loopLists,
          })
        : null;

      if (selection?.nextId) {
        await advanceAfterCompletion(selection, selection.nextId, episode, atEnd);
      } else {
        stopAtEpisodeEnd();
        await cleanupAfterCompletion(episode, 'stop');
      }
    } finally {
      get().sweepHiddenShows().catch(() => {});
      // The completion is over: a playing status from now on is the listener's resume.
      if (selfPauseGen === atEnd.generation) selfPauseGen = 0;
      setTimeout(() => {
        if (finishingGuardEpisodeId === episodeId) {
          finishingGuardEpisodeId = null;
        }
      }, 1500);
    }
  };

  /**
   * Pauses and resumes from the lock screen, CarPlay or a headset go straight to the native
   * player. Record them like in-app ones: pause time, position and the gPodder play action,
   * then Resume-Back on a resume after a long pause.
   */
  const handleExternalPlayStateChange = (
    ep: Episode,
    podcast: Podcast | undefined,
    status: PlaybackStatusCallbackPayload,
    storeIsPlaying: boolean,
    durationMs: number,
    /** Skip Outro's own pause is pending for this item (read once, when the status came). */
    selfPausePending: boolean
  ) => {
    const previousStatusPlaying =
      lastStatusPlayingGen === status.generation ? lastStatusPlaying : false;
    // A playing status queued before Skip Outro's pause landed: it says nothing new.
    const selfPauseEcho = selfPausePending && status.isPlaying;
    const itemPlayedBefore = playedGen === status.generation;
    if (status.isLoaded && !status.isBuffering && !selfPauseEcho) {
      // A finished item is not playing, whatever its last status says: the paused status that
      // can follow the end must not read as a listener's pause and block auto-advance.
      lastStatusPlaying = status.isPlaying && !status.didJustFinish;
      lastStatusPlayingGen = status.generation;
      if (lastStatusPlaying) playedGen = status.generation;
    }
    if (selfPausePending && selfPauseSettled(status)) selfPauseGen = 0;
    const transition = classifyExternalTransition({
      previousStatusPlaying,
      status,
      storeIsPlaying,
      selfPausePending,
    });
    if (externalChangeIsListenerAction(transition, itemPlayedBefore)) noteListenerAction();
    if (transition === 'external_pause') {
      pausedAtMs = Date.now();
      flushListeningStats(ep.podcastId, true);
      flushSmartSpeedSaved(true);
      commitCurrentPositionToEpisodesList(ep.id, status.positionMs, durationMs);
      enqueueGPodderPlay(podcast, ep, status.positionMs, durationMs);
      schedulePearSnapshotPush();
      schedulePlaybackCloudBackup();
      return;
    }
    if (transition !== 'external_resume') return;
    // A play from the lock screen, a headset, CarPlay or Android Auto plays it again (round 17).
    releaseGPodderMark(ep.id);
    notesNotifiedEpisodeIds.delete(ep.id);
    stickyPlaybackError = false;
    // While YouTube plays inline, the handback seeks the podcast to the video's time: no
    // Resume-Back or switch to a local file races it.
    if (currentInlineTransport()) {
      pausedAtMs = null;
      return;
    }
    const target = resolveResumeBackTargetMs({
      pausedAtMs,
      nowMs: Date.now(),
      positionMs: status.positionMs,
      resumeBackSeconds: get().settings.resumeBackSeconds,
    });
    pausedAtMs = null;
    if (pendingLocalSwitchEpisodeId === ep.id && !isActiveSourceLocal()) {
      trySwitchCurrentToLocalFile(target ?? status.positionMs, true).catch(() => {});
      return;
    }
    if (target !== null) seekPlayer(target).catch(() => {});
  };

  // Wire real-time Overcast Smart Speed dead-air trimming indicator & cumulative time-saved counter
  audioController.setSmartSpeedListener((savedDeltaMs, isTrimming) => {
    latestSmartSpeedTrimming = isTrimming;
    if (isAppForegroundActive()) {
      const cur = get().playback.smartSpeedTrimming;
      if (cur !== isTrimming) {
        set((s) => ({ playback: { ...s.playback, smartSpeedTrimming: isTrimming } }));
      }
    }
    if (savedDeltaMs > 0) {
      accumulatedSmartSpeedMs += savedDeltaMs;
      flushSmartSpeedSaved(false);
    }
  });

  /** A Notes clip stops at its end: pause there, keep that position, and leave clip mode. */
  const stopAtClipEnd = (
    episodeId: string,
    clipEndMs: number,
    durationMs: number,
    status: { generation: number; positionMs: number }
  ) => {
    clipEndArmed = false;
    // Statuses the item still sends near the stop start no Skip Outro, and no completion.
    clipStoppedAt = clipStopMark({
      generation: status.generation,
      listenerAction: listenerActionCounter,
      clipEndMs,
      durationMs,
      reachedMs: status.positionMs,
    });
    // A clip that ends with its episode uses up an end-of-episode timer.
    if (clipEndsEpisode(clipEndMs, durationMs)) consumeEpisodeEndSleepTimer();
    moveLiveMarker(clipEndMs);
    audioController.pause();
    commitCurrentPositionToEpisodesList(episodeId, clipEndMs, durationMs);
    set((s) => ({
      playback: {
        ...s.playback,
        isPlaying: false,
        positionMs: s.playback.clipEndMs ?? clipEndMs,
        durationMs,
        clipEndMs: null,
      },
    }));
  };

  audioController.setNativePlayPolicy(() => {
    if (!get().settings.wifiOnlyStreaming || isActiveSourceLocal()) return;
    const generation = activePlaybackGen;
    const request = playRequestCounter;
    return canStreamOnCurrentNetwork(true).then((net) => {
      if (generation !== activePlaybackGen || request !== playRequestCounter) return false;
      if (!net.allowed) {
        stickyPlaybackError = true;
        set((s) => ({ playback: {
          ...s.playback, isPlaying: false, isBuffering: false, playbackError: net.reason || STREAM_BLOCKED_MESSAGE,
        } }));
      }
      return net.allowed;
    });
  });

  audioController.setVideoReloadListener((generation) => {
    if (generation !== activePlaybackGen || pendingPlay.isLoading) return;
    get().resumeAtPosition().catch(() => {});
  });

  // Until the handback seek settles, a paused native status may still name the old point.
  const staleHandbackStatus = (status: PlaybackStatusCallbackPayload) =>
    lastAppSeek?.handback && lastAppSeek.gen === status.generation && !status.error &&
    !status.isPlaying && Date.now() - lastAppSeek.atMs < APP_SEEK_LANDING_LIMIT_MS;

  audioController.setAwaitingSoundListener((awaitingSoundEpisodeId) =>
    set((s) => ({ playback: { ...s.playback, awaitingSoundEpisodeId } }))
  );

  // Wire unified native audio + video playback status updates
  audioController.setStatusListener((rawStatus) => {
    const state = get();
    // Strictly reject stale events from outgoing tracks!
    if (
      rawStatus.generation !== activePlaybackGen ||
      !state.playback.currentEpisodeId ||
      rawStatus.episodeId !== state.playback.currentEpisodeId
    ) {
      return;
    }
    // YouTube inline: a native status moves nothing (no Smart Skip, Skip Outro); a Play hands back.
    const inline = currentInlineTransport();
    if (inline) {
      if (rawStatus.isPlaying && !inlinePauseEcho(inline)) inline.handBack('audio_resumed').catch(() => {});
      else if (!rawStatus.isPlaying) inlinePauseSeenFor = inline.startedAt();
      return;
    }
    if (staleHandbackStatus(rawStatus)) return;
    if (rawStatus.isLoaded) loadedGen = rawStatus.generation;
    takeStartCorrection(rawStatus.generation);
    // Keep the resume point through early zeros until the seek lands.
    const status = { ...rawStatus, positionMs: settleStartSeek(rawStatus) };
    // Thresholds wait for a real position: the resume point is not listening.
    const startPending = isStartSeekPending(status.generation);

    const ep = findEpisodeById(state.episodes, status.episodeId);
    if (!ep) return;
    const podcast = findPodcastById(state.podcasts, ep.podcastId);
    const effectiveDuration =
      status.durationMs > 0 ? status.durationMs : ep.durationMs;
    recordMeasuredDuration(rawStatus);

    const now = Date.now();
    const isForeground = isAppForegroundActive();
    // Android runs no JS timers in the background; the playing episode's ad-time polls ride on ticks.
    if (!isForeground) usePineNotesStore.getState().pumpAdTimesPolling();

    // Skip Outro's own pause still pending for this item: a playing status is its echo (I42).
    const selfPausePending = selfPauseGen !== 0 && selfPauseGen === status.generation;
    const selfPauseEcho = selfPausePending && status.isPlaying;
    const seekBefore = lastAppSeek;
    let appSeekMs: number | null = null;
    // Before a jump below saves the new place, so that save sees this status's saved-end hold.
    savedEndHold = holdAfterStatus(savedEndHold, { ...status, selfPauseEcho });
    // Read before this status updates it: a start or a resume plays a marked episode again.
    const wasPlaying = lastStatusPlayingGen === status.generation && lastStatusPlaying;
    const markStatus = { episodeId: ep.id, isPlaying: status.isPlaying, wasPlaying, selfPauseEcho };
    gpodderMarkHold.afterStatus(markStatus);

    // A seek from the lock screen or CarPlay never passed `seekToMs`: a jump ends a held end,
    // and the new place is saved at once (a rewind while paused gets no later save).
    const held = heldEnd;
    let rewoundOutside = false;
    // Only a position the player measured lands an app seek or moves the hold: a status with
    // none (not loaded, failed, short of a pending start) stands in the seek target for it.
    if (rawStatus.isLoaded && !rawStatus.error && status.positionMs === rawStatus.positionMs) {
      // A new load (a reload, a variant switch) starts its own comparison.
      const last = lastStatus?.episodeId === ep.id && lastStatus.gen === status.generation ? lastStatus : null;
      const seekCheck = consumeAppSeekForStatus(lastAppSeek, status, now, last);
      lastAppSeek = seekCheck.next;
      appSeekMs = seekCheck.appSeekMs;
      rewoundOutside = rewoundOutsideApp(status.positionMs, last, seekCheck.appSeekMs);
      heldEnd = heldEndAfterStatus(held, status, last, now, seekCheck.appSeekMs);
      lastStatus = { episodeId: ep.id, gen: status.generation, positionMs: status.positionMs, atMs: now };
    }
    if (held && !heldEnd) {
      // The listener's seek ends a completion's saved end too, or this save would keep the end.
      if (savedEndHold?.episodeId === ep.id) savedEndHold = null;
      lastPersistedPosMs = status.positionMs;
      lastPosDbWriteAt = now;
      commitCurrentPositionToEpisodesList(ep.id, status.positionMs, effectiveDuration);
    }

    // Always keep module-level live refs fresh so sleep timer, Smart Skip, skip-outro,
    // clip-end, stats, auto-notes, and SQLite stay accurate even while screen-off!
    latestPlaybackEpisodeId = ep.id;
    latestPlaybackPosMs = status.positionMs;
    latestPlaybackDurationMs = effectiveDuration;

    // 1. Sleep timer enforced directly inside native playback callbacks (survives Android/iOS background timer throttling!)
    const sleep = state.playback.sleepTimer;
    if (sleep.type === 'duration') {
      const remaining = sleep.endsAtMs - now;
      if (remaining <= 0) {
        latestSleepRemainingMs = null;
        noteListenerAction();
        audioController.pause({ deactivateImmediately: true });
        audioController.restoreBaseVolume();
        flushListeningStats(ep.podcastId, true);
        flushSmartSpeedSaved(true);
        commitCurrentPositionToEpisodesList(ep.id, status.positionMs, effectiveDuration);
        set((s) => ({
          playback: {
            ...s.playback,
            positionMs: status.positionMs,
            durationMs: effectiveDuration,
            isPlaying: false,
            sleepTimer: { type: 'off' },
            sleepRemainingMs: null,
          },
        }));
        recordLog('info', 'Playback', 'Sleep timer expired — playback paused.');
        return;
      }
      if (remaining <= 10_000 && status.isPlaying) {
        // A fade factor (not a raw volume) so the fallback voice leveler cannot undo it.
        audioController.setFadeFactor(remaining / 10_000);
      }
      latestSleepRemainingMs = remaining;
      if (
        isForeground &&
        (state.playback.sleepRemainingMs === null ||
          Math.abs(state.playback.sleepRemainingMs - remaining) >= 900)
      ) {
        set((s) => ({ playback: { ...s.playback, sleepRemainingMs: remaining } }));
      }
    } else if (sleep.type === 'end_of_chapter' && status.isPlaying) {
      chapterSleepBoundaryMs ??= nextChapterStart(ep.chapters, status.positionMs);
      if (chapterSleepArmed && chapterSleepBoundaryMs !== undefined && status.positionMs >= chapterSleepBoundaryMs) {
        latestSleepRemainingMs = null;
        noteListenerAction();
        audioController.pause({ deactivateImmediately: true });
        chapterSleepArmed = false;
        flushListeningStats(ep.podcastId, true);
        flushSmartSpeedSaved(true);
        commitCurrentPositionToEpisodesList(ep.id, status.positionMs, effectiveDuration);
        set((s) => ({
          playback: {
            ...s.playback,
            positionMs: status.positionMs,
            durationMs: effectiveDuration,
            isPlaying: false,
            sleepTimer: { type: 'off' },
            sleepRemainingMs: null,
          },
        }));
        recordLog('info', 'Playback', 'Sleep timer paused at end of chapter.');
        return;
      }
      chapterSleepArmed = true;
    }

    // 2. Accurate millisecond listening-time accumulation (never rounds ticks to 0!)
    if (status.isPlaying) {
      if (lastStatTickAt > 0) {
        const deltaMs = now - lastStatTickAt;
        if (deltaMs > 0 && deltaMs < 5000 && recordsStats(ep.podcastId)) {
          accumulatedStatMs += deltaMs;
          flushListeningStats(ep.podcastId, false);
        }
      }
      lastStatTickAt = now;
    } else {
      if (lastStatTickAt > 0) {
        flushListeningStats(ep.podcastId, true);
        lastStatTickAt = 0;
      }
    }

    // 2c. Lock screen, CarPlay and headset play/pause reach the player, not the store.
    handleExternalPlayStateChange(
      ep,
      podcast,
      status,
      state.playback.isPlaying,
      effectiveDuration,
      selfPausePending
    );

    // 3. Update live playback slice: suppress pure-position ticks while screen-off/backgrounded!
    // Still commit immediately on real state transitions (play/pause/buffering/error/initial duration/chapter).
    let chapterChanged = false;
    if (ep.chapters.length > 0) {
      const curChapterIdx = getActiveChapterIndex(ep.chapters, status.positionMs);
      if (lastLiveChapterEpisodeId !== ep.id) {
        lastLiveChapterEpisodeId = ep.id;
        lastLiveChapterIdx = curChapterIdx;
      } else if (curChapterIdx !== lastLiveChapterIdx) {
        lastLiveChapterIdx = curChapterIdx;
        chapterChanged = true;
      }
    }
    const isPlayingChanged = state.playback.isPlaying !== status.isPlaying;
    const isBufferingChanged = state.playback.isBuffering !== status.isBuffering;
    // An error stays shown until the next explicit play, resume or load: a native start error
    // can arrive after the load returned, and the next ordinary status must not wipe it.
    if (status.error) {
      stickyPlaybackError = true;
      streamErrorMark = { generation: status.generation, positionMs: status.positionMs };
    } else if (streamRecovered(streamErrorMark, status)) {
      // The stream plays on past the point where it failed: the error was transient.
      stickyPlaybackError = false;
      streamErrorMark = null;
    }
    const keptError = stickyPlaybackError ? state.playback.playbackError : null;
    // A refused archive link keeps its message; the player's own error would hide it.
    const deadSourceError =
      deadArchiveSource?.gen === status.generation ? deadArchiveSource.message : null;
    const statusError = deadSourceError ?? (status.error ? status.error : keptError);
    const errorChanged = state.playback.playbackError !== statusError;
    const initialDurationResolved =
      state.playback.durationMs === 0 && effectiveDuration > 0;
    const hasStateTransition =
      isPlayingChanged ||
      isBufferingChanged ||
      errorChanged ||
      initialDurationResolved ||
      chapterChanged;

    const shouldCommitPlayback = isForeground
      ? hasStateTransition ||
        state.playback.positionMs !== status.positionMs ||
        state.playback.durationMs !== effectiveDuration ||
        state.playback.smartSpeedTrimming !== latestSmartSpeedTrimming
      : hasStateTransition;

    if (shouldCommitPlayback) {
      set((s) => ({
        playback: {
          ...s.playback,
          positionMs: status.positionMs,
          durationMs: effectiveDuration,
          isPlaying: status.isPlaying,
          isBuffering: status.isBuffering,
          smartSpeedTrimming: latestSmartSpeedTrimming,
          playbackError: statusError,
          ...(s.playback.sleepTimer.type === 'duration'
            ? { sleepRemainingMs: latestSleepRemainingMs }
            : {}),
        },
      }));
    }

    // Establish the observed loaded position (after start seek, app seek, forward keyframe snap,
    // or paused native seek) as the baseline before confirming playback advancement beyond it.
    const trackedAppSeek = seekBefore && !seekBefore.handback && appSeekMs !== null;
    const appSeekPending = Boolean(trackedAppSeek && lastAppSeek === seekBefore);
    const appSeekLanded = Boolean(trackedAppSeek && lastAppSeek === null);
    if (
      rawStatus.isLoaded &&
      !rawStatus.error &&
      !startPending &&
      !appSeekPending &&
      status.positionMs === rawStatus.positionMs &&
      playTouchGen === status.generation &&
      touchedPlaybackGen !== status.generation &&
      (playTouchBaselineMs === null ||
        appSeekLanded ||
        !status.isPlaying ||
        status.isBuffering ||
        status.positionMs < playTouchBaselineMs)
    ) {
      playTouchBaselineMs = status.positionMs;
    }
    const videoConfirmed =
      status.mediaType === 'video' &&
      Boolean(audioController.hasConfirmedVideoStart?.(status.generation));
    if (
      isConfirmedPlaybackStart(status, {
        activeGeneration: activePlaybackGen,
        touchedGeneration: touchedPlaybackGen,
        baselinePositionMs: playTouchBaselineMs,
        startPending: startPending || appSeekPending,
        selfPauseEcho,
        clipStopEcho: echoesClipStop(clipStoppedAt, {
          generation: status.generation,
          listenerAction: listenerActionCounter,
          positionMs: status.positionMs,
        }),
        videoConfirmed,
      })
    ) {
      touchedPlaybackGen = status.generation;
      touchPlayedEpisode(ep.id);
    }

    // 3a. If streaming a public episode hits a playback error (e.g., dead CDN 404/410),
    // automatically fall back once per generation to the user's Archived MP3 if available!
    // A session-only archive stream instead gets a fresh link: signed links expire.
    const recoveryKey =
      status.error && !pendingPlay.isLoading && !localFileExists(ep.localFileUri)
        ? archiveRecoveryKey({
            episode: ep,
            podcast,
            archivedEpisodes: usePineNotesStore.getState().archivedEpisodes,
            podcasts: state.podcasts,
            triedThisGeneration: archiveFallbackTriedForGen === status.generation,
            playingArchivedCopy: usingArchivedMediaForGen === status.generation,
            linkAgeMs: Date.now() - (archiveLinkFetchedAtById.get(ep.id) ?? -Infinity),
          })
        : null;
    if (recoveryKey) {
      // No second ask while this one is out; only a link or a 402 keeps the mark.
      archiveFallbackTriedForGen = status.generation;
      const fallbackGen = status.generation;
      // Every play, pause and resume claims a new request. After one, a newer play still
      // loading reports this generation: this answer must not pause it or replace it. The
      // ask counts as not made, so a later error asks again.
      const askedAtRequest = playRequestCounter;
      let replacing = false;
      const listenerMovedOn = () => {
        if (playRequestCounter === askedAtRequest && activePlaybackGen === fallbackGen &&
            get().playback.currentEpisodeId === ep.id) return false;
        if (archiveFallbackTriedForGen === fallbackGen) archiveFallbackTriedForGen = 0;
        return true;
      };
      const isSessionOnly = isArchivePlaybackEpisode(ep);
      usePineNotesStore
        .getState()
        .getArchivedMediaUrl(preferredArchiveKey(ep) ?? recoveryKey, { ownKey: hasOwnArchiveKey(ep) })
        .then(async (answer) => {
          if (activePlaybackGen !== fallbackGen || listenerMovedOn()) return;
          const link = currentArchiveLink(answer);
          const liveState = get();
          if (liveState.playback.currentEpisodeId !== ep.id) return;
          // A refusal for payment says what to do, and the next Play asks again. So does a
          // stream that got no answer: it can't play on without a link.
          if (link.kind === 'payment_due' || (link.kind === 'failed' && isSessionOnly)) {
            markDeadArchiveSource(fallbackGen, link);
            return;
          }
          // No answer, or one for a replaced key: not tried. A later error may ask again.
          if (link.kind !== 'ok') {
            retryArchiveRecoveryLater(fallbackGen);
            return;
          }
          const archivedUrl = link.url;
          const archiveState = get();
          const livePodcast = findPodcastById(archiveState.podcasts, ep.podcastId);
          const liveRules = resolveEffectivePlaybackRules(livePodcast, archiveState.settings, ep.mediaType);
          const feedPassword = livePodcast?.settings.hasPassword
            ? await SecureSecrets.getPodcastPassword(livePodcast.id)
            : undefined;
          const dropped = () => listenerMovedOn() || currentArchiveLink(link).kind !== 'ok';
          if (dropped() || !(await streamAllowedNow(dropped))) return;
          if (isSessionOnly) rememberArchiveLink(ep.id, archivedUrl);
          lastLoadStartReqId = askedAtRequest;
          replacing = true;
          const resumeMs = livePositionOr(ep);
          const res = await audioController.loadAndPlay({
            episode: ep,
            podcast: livePodcast,
            feedPassword,
            startPositionMs: resumeMs,
            playbackRate: liveRules.playbackSpeed,
            skipForwardSeconds: liveRules.skipForwardSeconds,
            skipBackwardSeconds: liveRules.skipBackwardSeconds,
            autoPlay: true,
            showLockScreenArtwork: archiveState.settings.lockScreenArtwork,
            remoteMediaSkip: archiveState.settings.remoteMediaSkip,
            volumeAdjustment: archiveState.settings.volumeAdjustment,
            smartSpeed: liveRules.smartSpeed,
            smartSpeedLevel: archiveState.settings.smartSpeedLevel ?? 'gentle',
            voiceBoost: liveRules.voiceBoost,
            overrideMediaUrl: archivedUrl,
            beforeStream: () => streamAllowedNow(() =>
              lastLoadStartReqId !== askedAtRequest || currentArchiveLink(link).kind !== 'ok'),
          });
          if (!res.superseded) {
            if (lastLoadStartReqId !== askedAtRequest) return;
            if (currentArchiveLink(link).kind !== 'ok') return clearDroppedLoad(askedAtRequest);
            const postState = get();
            const postPod = findPodcastById(postState.podcasts, ep.podcastId);
            const postRules = resolveEffectivePlaybackRules(postPod, postState.settings, ep.mediaType);
            audioController.setSmartSpeed(postRules.smartSpeed);
            audioController.setSmartSpeedLevel(postState.settings.smartSpeedLevel ?? 'gentle');
            audioController.setVoiceBoost(postRules.voiceBoost);
            const playing = !res.paused && playRequestCounter === askedAtRequest;
            if (!playing) audioController.pause();
            const positionMs = res.videoPositionMs ?? livePositionOr(ep);
            activePlaybackGen = res.generation;
            activeSourceLocalGen = res.playingLocal ? res.generation : 0;
            syncLivePlaybackRef(ep.id, positionMs, ep.durationMs, false);
            beginLoadAt(res.generation, positionMs);
            // A library episode stays on its archived copy. A fresh session link can expire
            // again later, so its new generation keeps one refresh of its own.
            if (!isSessionOnly) {
              archiveFallbackTriedForGen = res.generation;
              usingArchivedMediaForGen = res.generation;
            }
            stickyPlaybackError = false;
            set((s) => ({
              playback: {
                ...s.playback, positionMs, isPlaying: playing, isBuffering: false, playbackError: null,
                activeMediaType: ep.mediaType, usingAlternateMedia: false, playbackSpeed: res.effectiveRate,
              },
            }));
          } else if (!audioController.getActiveEpisodeId()) {
            clearDroppedLoad(askedAtRequest);
          }
        })
        .catch(() => {
          if (replacing && lastLoadStartReqId === askedAtRequest && !audioController.getActiveEpisodeId()) {
            clearDroppedLoad(askedAtRequest);
          } else if (!listenerMovedOn()) retryArchiveRecoveryLater(fallbackGen);
        });
      return;
    }

    // 3b. Active AI Audio Clip boundary auto-pause
    const clipEnd = state.playback.clipEndMs;
    if (clipEnd !== null && clipEpisodeId !== ep.id) {
      // A clip end set for another episode never stops this one.
      set((s) => ({ playback: { ...s.playback, clipEndMs: null } }));
    } else if (clipEnd !== null) {
      const step = clipBoundaryStep({
        armed: clipEndArmed,
        clipEndMs: clipEnd,
        positionMs: status.positionMs,
        isPlaying: status.isPlaying,
      });
      if (step === 'arm') clipEndArmed = true;
      if (step === 'stop') {
        stopAtClipEnd(ep.id, clipEnd, effectiveDuration, status);
        return;
      }
    }

    // 3c. Auto-capture listened episode into Pine Notes after >= 2 minutes of REAL playback
    // (ignores seeks/clip jumps to late timestamps; zero-server at $0 balance)
    if (notesListenEpisodeId !== ep.id) {
      notesListenEpisodeId = ep.id;
      notesListenAccumulatedMs = 0;
      notesListenLastTickAt = 0;
    }
    if (status.isPlaying && !status.isBuffering && !startPending) {
      if (notesListenLastTickAt > 0) {
        const listenDelta = now - notesListenLastTickAt;
        if (listenDelta > 0 && listenDelta < 5000) {
          notesListenAccumulatedMs += listenDelta;
        }
      }
      notesListenLastTickAt = now;
      if (notesListenAccumulatedMs >= 120_000) {
        triggerPineNotesCapture(ep, podcast);
      }
    } else {
      notesListenLastTickAt = 0;
    }

    // 3d. Delayed Wi-Fi-only silent stream-cache: wait 45s of continuous remote playback so
    // brief episode previews never trigger redundant parallel media downloads.
    if (
      status.isPlaying &&
      !status.isBuffering &&
      !isActiveSourceLocal() &&
      !state.playback.usingAlternateMedia &&
      usingArchivedMediaForGen !== status.generation &&
      streamCacheTriggeredForGen !== status.generation &&
      !isArchivePlaybackEpisode(ep) &&
      ep.podcastId !== IMPORTED_MEDIA_PODCAST_ID &&
      ep.downloadStatus !== 'downloaded' &&
      ep.downloadStatus !== 'downloading' &&
      !isHlsStreamUrl(ep.mediaUrl, ep.mimeType)
    ) {
      if (streamCacheEpisodeId !== ep.id) {
        streamCacheEpisodeId = ep.id;
        streamCacheAccumulatedMs = 0;
        streamCacheLastTickAt = 0;
      }
      if (streamCacheLastTickAt > 0) {
        const cacheDelta = now - streamCacheLastTickAt;
        if (cacheDelta > 0 && cacheDelta < 5000) {
          streamCacheAccumulatedMs += cacheDelta;
        }
      }
      streamCacheLastTickAt = now;
      if (streamCacheAccumulatedMs >= SILENT_STREAM_CACHE_DELAY_MS) {
        streamCacheTriggeredForGen = status.generation;
        const triggerGen = status.generation;
        const targetEpId = ep.id;
        // Strictly restrict silent stream-caching to Wi-Fi (never double-fetch on cellular!)
        canDownloadOnCurrentNetwork(true)
          .then((netDl) => {
            if (!netDl.allowed || activePlaybackGen !== triggerGen) return;
            const live = get();
            if (live.playback.currentEpisodeId !== targetEpId || !live.playback.isPlaying) {
              return;
            }
            const freshEp = live.episodes.find((e) => e.id === targetEpId);
            if (
              !freshEp ||
              freshEp.downloadStatus === 'downloaded' ||
              freshEp.downloadStatus === 'downloading'
            ) {
              return;
            }
            const alreadyQueued = freshEp.downloadStatus === 'queued';
            live
              .downloadEpisode(targetEpId, {
                automatic: true,
                bypassWifiCheck: false,
                bypassQueueLimit: true,
                silentStreamCache: !alreadyQueued,
              })
              .catch(() => {});
          })
          .catch(() => {});
      }
    } else if (!status.isPlaying || status.isBuffering) {
      streamCacheLastTickAt = 0;
    }

    // 4. Smart Skip (Auto-Skip Ads / Manual Skip Ad Button) & Skip Outro automation
    const effectiveRules = resolveEffectivePlaybackRules(
      podcast,
      state.settings,
      state.playback.activeMediaType
    );

    if (smartSkipEpisodeId !== ep.id) {
      smartSkipEpisodeId = ep.id;
      dismissedSmartSkipKeys.clear();
      dismissedSmartSkipRanges = [];
      rewoundSmartSkipRanges = [];
      autoSkippedSmartSkipRanges = [];
    }

    const posSec = status.positionMs / 1000;
    // A rewind in the app passes `seekToMs`; one from the lock screen or CarPlay only shows here.
    if (rewoundOutside) markRewoundAd(posSec, getSmartSkipSegmentsForEpisode(ep, podcast, effectiveDuration));
    if (effectiveRules.smartSkipMode === 'auto') {
      if (state.playback.activeAdSegment !== null) {
        set((s) => ({
          playback: {
            ...s.playback,
            positionMs: status.positionMs,
            durationMs: effectiveDuration,
            activeAdSegment: null,
          },
        }));
      }
      if (state.playback.clipEndMs === null) {
        const segments = getSmartSkipSegmentsForEpisode(ep, podcast, effectiveDuration);
        if (status.isPlaying && !status.isBuffering) {
          const target = findSmartSkipTarget(
            posSec,
            segments,
            dismissedSmartSkipKeys,
            autoSkipPassedRanges(),
            autoSkippedSmartSkipRanges
          );
          if (target) {
            autoSkippedSmartSkipRanges.push({ startSec: target.startSec, endSec: target.endSec });
            const targetMs = adSkipTargetMs(ep.id, target.endSec);
            moveLiveMarker(targetMs);
            lastPersistedPosMs = targetMs;
            seekPlayer(targetMs).catch(() => {});
            set((s) => ({
              playback: {
                ...s.playback,
                positionMs: targetMs,
                durationMs: effectiveDuration,
                activeAdSegment: null,
                activePossibleAdSegment: null,
                lastSmartSkipNotice: {
                  segmentKey: target.key,
                  startSec: target.startSec,
                  endSec: target.endSec,
                  sponsor: target.sponsor,
                  savedSec: Math.max(1, Math.round(target.endSec - posSec)),
                  atMs: now,
                },
              },
            }));
            recordLog(
              'info',
              'SmartSkip',
              `Auto-skipped ${target.sponsor ? `${target.sponsor} ` : ''}ad (${Math.round(target.startSec)}s → ${Math.round(target.endSec)}s).`
            );
            return;
          }
        }
        const possibleActive = findPossibleButtonAd(posSec, segments, 'auto');
        if (
          (state.playback.activePossibleAdSegment?.key ?? null) !==
          (possibleActive?.key ?? null)
        ) {
          set((s) => ({
            playback: {
              ...s.playback,
              positionMs: status.positionMs,
              durationMs: effectiveDuration,
              activePossibleAdSegment: possibleActive,
            },
          }));
        }
      } else if (state.playback.activePossibleAdSegment !== null) {
        set((s) => ({
          playback: {
            ...s.playback,
            positionMs: status.positionMs,
            durationMs: effectiveDuration,
            activePossibleAdSegment: null,
          },
        }));
      }
    } else if (
      effectiveRules.smartSkipMode === 'manual' &&
      state.playback.clipEndMs === null
    ) {
      const segments = getSmartSkipSegmentsForEpisode(ep, podcast, effectiveDuration);
      const manualActive = findActiveManualAdSegment(posSec, segments);
      const possibleActive = findActivePossibleAdSegment(
        posSec,
        smartSkipCachedPossibleSegments
      );
      if (
        (state.playback.activeAdSegment?.key ?? null) !== (manualActive?.key ?? null) ||
        (state.playback.activePossibleAdSegment?.key ?? null) !==
          (possibleActive?.key ?? null)
      ) {
        set((s) => ({
          playback: {
            ...s.playback,
            positionMs: status.positionMs,
            durationMs: effectiveDuration,
            activeAdSegment: manualActive,
            activePossibleAdSegment: possibleActive,
          },
        }));
      }
    } else if (
      state.playback.activeAdSegment !== null ||
      state.playback.activePossibleAdSegment !== null
    ) {
      set((s) => ({
        playback: {
          ...s.playback,
          positionMs: status.positionMs,
          durationMs: effectiveDuration,
          activeAdSegment: null,
          activePossibleAdSegment: null,
        },
      }));
    }

    // A playing status queued before a clip's own stop is no cue for Skip Outro.
    const clipStopEcho = echoesClipStop(clipStoppedAt, {
      generation: status.generation,
      listenerAction: listenerActionCounter,
      positionMs: status.positionMs,
    });
    if (
      status.isLoaded &&
      !status.isBuffering &&
      status.isPlaying &&
      !startPending &&
      !clipStopEcho &&
      state.playback.clipEndMs === null &&
      reachesSkipOutro({
        positionMs: status.positionMs,
        durationMs: effectiveDuration,
        skipOutroSeconds: effectiveRules.skipOutroSeconds,
      })
    ) {
      // The app's own pause: the store agrees first, so the paused status that follows is not
      // read as the listener's pause, which would cancel this advance. Playing statuses still
      // queued from before the pause are its echo, not the listener's resume.
      lastStatusPlaying = false;
      selfPauseGen = status.generation;
      set((s) => ({ playback: { ...s.playback, isPlaying: false } }));
      audioController.pause();
      handleEpisodeCompleted(ep.id).catch(() => {});
      return;
    }

    // Check mark-played threshold once per episode independently of the 12s DB write throttle
    if (
      status.isLoaded &&
      !startPending &&
      !ep.isPlayed &&
      reachesPlayedThreshold(status.positionMs, effectiveDuration, state.settings.markPlayedThresholdPercent) &&
      // A shorter copy can put the saved point over the threshold before any new listening.
      (!reachesPlayedThreshold(ep.positionMs, effectiveDuration, state.settings.markPlayedThresholdPercent) ||
        (status.isPlaying && status.positionMs > ep.positionMs)) &&
      thresholdFiredForEpisodeId !== ep.id
    ) {
      thresholdFiredForEpisodeId = ep.id;
      get()
        .setEpisodePlayed(ep.id, true, { preservePositionMs: true, trigger: 'threshold' })
        .catch(() => {});
    }

    // 5. Narrow SQLite position persistence every 12s while playing (immediate flush on pause/seek/background)
    const periodic = positionForSave(ep.id, status.positionMs, effectiveDuration);
    if (
      status.isLoaded &&
      !startPending &&
      Math.abs(periodic.positionMs - lastPersistedPosMs) >= 3500 &&
      now - lastPosDbWriteAt >= POSITION_DB_PERSIST_INTERVAL_MS
    ) {
      lastPersistedPosMs = periodic.positionMs;
      lastPosDbWriteAt = now;
      // The threshold above may have marked it played in this tick: save the store's state.
      const latest = findEpisodeById(get().episodes, ep.id) ?? ep;
      persistEpisodePosition(
        latest,
        periodic.positionMs,
        periodic.durationMs,
        latest.isPlayed,
        latest.playedAt
      ).catch(() => {});
    }

    if (status.didJustFinish) {
      const finish = {
        generation: status.generation,
        listenerAction: listenerActionCounter,
        positionMs: status.positionMs,
      };
      if (echoesClipStop(clipStoppedAt, finish)) return;
      // The final status reports playing: false, so the clip boundary above never saw it.
      if (state.playback.clipEndMs !== null && clipEpisodeId === ep.id) {
        stopAtClipEnd(ep.id, state.playback.clipEndMs, effectiveDuration, status);
        // The clip ended with the episode, so an end-of-episode or chapter timer is used up.
        consumeEpisodeEndSleepTimer();
        return;
      }
      handleEpisodeCompleted(ep.id).catch(() => {});
    }
  });

  const consumeDeferredSubscription = async (feedUrl: string) => {
    if (!deferredSubscriptions.delete(normalizeFeedUrl(feedUrl))) return;
    await PineDatabase.saveDeferredSubscriptions([...deferredSubscriptions.values()]);
  };

  const savePreviewRows = async (
    rows: { podcast: Podcast; episode: Episode }, fresh: boolean, identity?: DirectoryShowIdentity
  ): Promise<string | null> => {
    const existing = findPodcastByFeedUrl(rows.podcast.feedUrl);
    const podcast = existing ?? rows.podcast;
    if (podcast.id !== rows.episode.podcastId) return null;
    if (existing && fresh && !isSubscribedShow(existing)) {
      // A live preview can change or remove the show-level payment recipients.
      const update = (p: Podcast): Podcast => ({
        ...p, ...rows.podcast, valueBlock: rows.podcast.valueBlock, settings: p.settings,
        subscribedAt: p.subscribedAt, peerSubscribedAt: p.peerSubscribedAt, updatedAt: p.updatedAt,
      });
      await PineDatabase.upsertPodcast(update(existing));
      set(s => ({ podcasts: s.podcasts.map(p => p.id === existing.id ? update(p) : p) }));
    } else if (!existing) {
      const moved = await movedShowHoldingId(podcast.id, podcast.feedUrl);
      if (moved) throw reusedFeedAddressError(moved, podcast.id);
      await PineDatabase.upsertPodcast(podcast);
      set(s => ({ podcasts: [podcast, ...s.podcasts] }));
    }
    const episode = rows.episode;
    const saved = get().episodes.find(e => e.podcastId === podcast.id && e.guid === episode.guid);
    if (!saved) {
      await PineDatabase.upsertEpisode(episode);
      if (!get().podcasts.some(p => p.id === podcast.id)) return null;
      set(s => ({ episodes: includeNewEpisodes(s.episodes, [episode]) }));
    } else if (saved.id === episode.id && saved !== episode && !isSubscribedShow(podcast)) {
      await PineDatabase.upsertRefreshedEpisodesBatch([episode], { keepDownloadStateIds: new Set([saved.id]) });
      set(s => ({ episodes: includeNewEpisodes(s.episodes, [episode]) }));
    }
    if (identity) get().rememberDirectoryIdentity(podcast.id, identity).catch(() => {});
    if (!isSubscribedShow(podcast)) await waitForFeedListings([podcast]);
    return saved?.id ?? episode.id;
  };

  const saveHiddenEpisode: PineStoreState['saveHiddenEpisode'] = async (parsed, episodeId, identity) => {
    const rows = hiddenShowRows(parsed, episodeId, Date.now());
    if (!rows) return null;
    const url = normalizeFeedUrl(rows.podcast.feedUrl);
    // Capture both predecessors before yielding. Add and Save never wait on a later tap.
    const before = [hiddenSaves.get(url), inFlightSubscribeByUrl.get(url)];
    const save = Promise.allSettled(before).then(() => savePreviewRows(rows, !parsed.podcast.notSubscribed, identity));
    hiddenSaves.set(url, save);
    try {
      return await save;
    } finally {
      if (hiddenSaves.get(url) === save) hiddenSaves.delete(url);
    }
  };

  const sweepHiddenShows = async () => {
    const s = get();
    if (!s.podcasts.some(p => !isSubscribedShow(p))) return;
    const { currentEpisodeId, queueEpisodeIds } = s.playback;
    const at = currentEpisodeId ? queueEpisodeIds.indexOf(currentEpisodeId) : -1;
    const current = currentEpisodeId && s.episodes.find(ep => ep.id === currentEpisodeId);
    // History is for Previous. A completed, stopped stream is no longer in use.
    const keepCurrent = current && (!current.isPlayed || wantsPlayback(s.playback) || currentInlineTransport());
    const upNextIds = new Set(queueEpisodeIds.slice(at + 1));
    if (currentEpisodeId) upNextIds.delete(currentEpisodeId);
    for (const id of [...queueEdits.pinnedIds, ...queueEdits.appendedIds]) upNextIds.add(id);
    for (const action of previewActions) upNextIds.add(action.id);
    if (pendingPlay.episodeId) upNextIds.add(pendingPlay.episodeId);
    if (pendingDismissSnapshot) upNextIds.add(pendingDismissSnapshot.episodeId);
    const ids = hiddenShowIdsToRemove(s.podcasts, s.episodes, {
      upNextIds,
      playingId: keepCurrent ? currentEpisodeId : null,
      playlistEpisodeIds: new Set(s.playlists.filter(pl => !pl.isSmart).flatMap(pl => pl.manualEpisodeIds)),
      queuedDownloadIds: new Set([...pendingDownloadClaims, ...activeDownloadTokens.keys()]),
    });
    // Remove in memory and enqueue the delete together, before a new Save or Add can start.
    let removed = false;
    await Promise.all(ids.map(async id => {
      const pod = get().podcasts.find(p => p.id === id);
      if (!pod || isSubscribedShow(pod)) return;
      const url = normalizeFeedUrl(pod.feedUrl);
      if (hiddenSaves.has(url) || inFlightSubscribeByUrl.has(url)) return;
      refreshGenByPodcast.set(id, (refreshGenByPodcast.get(id) ?? 0) + 1);
      inFlightRefreshByPodcast.delete(id);
      stopPlaybackOfRemovedEpisodes(s.episodes.filter(ep => ep.podcastId === id), false);
      removePodcastFromLibrary(pod, { deletedAt: Date.now(), recordDelta: false });
      forgetDirectoryIdentity(id);
      removed = true;
      await PineDatabase.deletePodcast(id);
    }));
    if (removed) {
      syncAppIconBadge();
      scheduleSessionSave();
      schedulePearSnapshotPush();
    }
  };

  const sweepAfterRelease = () => {
    get().sweepHiddenShows().catch(() => recordLog('warn', 'Cleanup', 'Could not clean up unused shows.'));
  };

  const store: PineStoreState = {
    saveHiddenEpisode,
    sweepHiddenShows,
    initialized: false,
    isRefreshingAll: false,
    isRefreshingArtwork: false,
    refreshingPodcastIds: {},
    isSyncingGPodder: false,
    artworkCacheEpoch: 0,
    podcastIndexConfigured: Boolean(getEnvPodcastIndexCredentials()),

    podcasts: [],
    episodes: [],
    playlists: createBuiltInPlaylists(),
    settings: DEFAULT_GLOBAL_SETTINGS,
    smartSpeedSavedSeconds: 0,
    stats: {},
    syncActions: [],
    subscriptionDeltas: [],
    tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {}, deletedBookmarks: {} },
    logs: [],
    directoryIdentities: {},
    listedFeedsEpoch: 0,
    downloadProgressById: {},
    downloadMetricsById: {},
    silentStreamCacheById: {},
    networkBlockKind: 'none',
    pendingDismissUndo: null,
    pearRuntime: { status: 'disconnected', peerCount: 0, lastError: null },

    playback: {
      currentEpisodeId: null,
      queueEpisodeIds: [],
      activePlaylistId: null,
      activeMediaType: 'audio',
      usingAlternateMedia: false,
      isPlaying: false,
      isBuffering: false,
      awaitingSoundEpisodeId: null,
      positionMs: 0,
      durationMs: 0,
      playbackSpeed: DEFAULT_GLOBAL_SETTINGS.defaultPlaybackSpeed,
      smartSpeedTrimming: false,
      sleepTimer: { type: 'off' },
      sleepRemainingMs: null,
      clipEndMs: null,
      activeAdSegment: null,
      activePossibleAdSegment: null,
      lastSmartSkipNotice: null,
      playbackError: null,
    },

    initialize: async (options) => {
      const headless = Boolean(options?.headless);
      // Registered here, not while the store is built: when the notes service loads first,
      // its module body runs after this store is built and would reset the callback.
      registerNotesWalletBackupCallback(() => {
        scheduleCloudBackupSnapshot(true);
      });

      const ensureNetworkSubscription = () => {
        if (wifiUnsubscribe) return;
        wifiUnsubscribe = subscribeToNetworkState((netState) => {
          lastKnownNetworkState = netState;
          const block = getNetworkDownloadBlockKind(
            netState,
            get().settings.wifiOnlyDownloads
          );
          if (get().networkBlockKind !== block) {
            set({ networkBlockKind: block });
          }
          // Events repeat without a real transition; only a change into a block stops transfers.
          const previousBlock = lastListenerBlock;
          lastListenerBlock = block;
          if (block === 'none') {
            get().drainQueuedDownloads().catch(() => {});
          } else if (shouldStopTransfersOnNetworkChange(previousBlock, block)) {
            pauseActiveDownloadsBackToQueue('network', block).catch(() => {});
          }
          // Silent stream-caching is strictly Wi-Fi-only: cancel any active silent cache on cellular.
          if (isNetworkDefinitelyCellular(netState)) {
            const silentIds = Object.keys(get().silentStreamCacheById);
            for (const epId of silentIds) {
              get().cancelDownload(epId);
            }
          }
          // Resume foreground Notes job polling as soon as connectivity returns from offline.
          if (previousBlock === 'offline' && block !== 'offline' && isAppForegroundActive()) {
            usePineNotesStore
              .getState()
              .pollPendingJobs({ silent: true })
              .catch(() => {});
            refreshFeedListings();
          }
          if (get().settings.wifiOnlyStreaming && isNetworkDefinitelyCellular(netState)) {
            pauseActiveStreamForWifiPolicy(
              'Streaming paused — switched to cellular with Stream on Wi-Fi Only enabled.'
            );
          }
        });
      };

      const scheduleUiStartupMaintenanceOnce = () => {
        if (uiStartupMaintenanceRan) return;
        uiStartupMaintenanceRan = true;
        ensureNetworkSubscription();
        // A launch the OS began in the background asked nothing on screen's behalf yet.
        refreshFeedListings();

        // Defer non-blocking startup maintenance after first paint!
        setTimeout(() => {
          // Single Directory.list() pass: reconcile missing local files, sweep stale .part files,
          // and sweep orphan Archive restore files while preserving external URIs & live transfers.
          const { missingEpisodeIds: missingIds } = reconcileMediaDirectoryOnStartup(
            get().episodes
          );
          if (missingIds.length > 0) {
            const missingSet = new Set(missingIds);
            set((s) => ({
              episodes: s.episodes.map((e) =>
                missingSet.has(e.id)
                  ? {
                      ...e,
                      downloadStatus: 'not_downloaded',
                      downloadProgress: 0,
                      localFileUri: undefined,
                    }
                  : e
              ),
            }));
            PineDatabase.clearDownloadsBatch(missingIds).then(() => get().sweepHiddenShows()).catch(() => {});
          }

          // Auto-restore from OS-restored iCloud / Google Cloud Backup snapshot on replacement phone,
          // recover a missing Notes credit key from primary/.bak/.tmp, and repair corrupt snapshots.
          (async () => {
            const snap = await readCloudBackupSnapshot();
            const latest = get();
            const latestPodcastCount = latest.podcasts.filter(syncsAsSubscription).length;
            const latestCustomPlaylistCount = latest.playlists.filter((pl) => !pl.isBuiltIn).length;
            if (
              shouldAutoRestoreCloudBackup({
                snapshot: snap,
                localDeviceId: latest.settings.pearSync.deviceId,
                localPodcastCount: latestPodcastCount,
                localCustomPlaylistCount: latestCustomPlaylistCount,
              })
            ) {
              await get().restoreFromCloudBackupSnapshot();
            } else {
              if (
                snap?.notesCreditKey &&
                !usePineNotesStore.getState().wallet.creditKey &&
                !(await loadPersistedCreditKey())
              ) {
                await restoreNotesCreditKeyFromSnapshot(snap.notesCreditKey);
              }
              if (
                !snap &&
                isAnyCloudBackupEnabled(latest.settings.cloudBackup) &&
                (latestPodcastCount > 0 || latestCustomPlaylistCount > 0)
              ) {
                scheduleCloudBackupSnapshot(false);
              }
            }
          })().catch(() => {});

          // Startup retention cleanup + queued download drain + cold-launch due refresh
          get().runRetentionCleanupAll().catch(() => {});
          // Chapter pictures of deleted imports, downloads and unsubscribed shows; a picture any
          // episode's chapters name always stays.
          sweepUnusedChapterImages(get().episodes).catch(() => {});
          get().drainQueuedDownloads().catch(() => {});
          if (get().settings.autoRefreshIntervalMinutes > 0) {
            // Feed listings already ran once above in scheduleUiStartupMaintenanceOnce.
            get().refreshDuePodcasts({ skipFeedListings: true }).catch(() => {});
          }

          // Auto-start Pear / Holepunch P2P sync ONLY when active in foreground (never background/headless!)
          if (
            isAppForegroundActive() &&
            get().settings.pearSync.enabled &&
            get().settings.pearSync.hasSyncKey
          ) {
            get().resumeOrStartPearSync().catch(() => {});
          }
        }, 250);
      };

      if (get().initialized) {
        if (!headless) scheduleUiStartupMaintenanceOnce();
        return;
      }
      if (initInFlightPromise) {
        await initInFlightPromise;
        if (!headless && get().initialized) scheduleUiStartupMaintenanceOnce();
        return;
      }

      initInFlightPromise = (async () => {
        try {
          const data = await PineDatabase.loadAll();
          if (Array.isArray(data.deferredSubscriptions)) {
            const subscribed = new Set(data.podcasts.filter(syncsAsSubscription).map(p => normalizeFeedUrl(p.feedUrl)));
            for (const record of data.deferredSubscriptions) {
              const pod = normalizeBackupPodcast(record);
              if (!pod || pod.isImportedMedia) continue;
              const feed = normalizeFeedUrl(pod.feedUrl);
              if (subscribed.has(feed)) continue;
              const refs = record?.restoredPlaylistRefs;
              const valid = Array.isArray(refs) && refs.every(ref => typeof ref?.id === 'string' &&
                typeof ref.scope === 'boolean' && Array.isArray(ref.episodeIds) &&
                ref.episodeIds.every((id: unknown) => typeof id === 'string'));
              deferredSubscriptions.set(feed, valid ? { ...pod, restoredPlaylistRefs: refs } : pod);
            }
          }
          // Before any episode key is made: a listed feed's episodes are keyed as public.
          await feedListings.load();
          await loadPendingEpisodeStates();
          // A failed read is tried again before the first write (the keeper never writes unmerged).
          await archiveProgress.load();
          // A failed read never blocks launch; identities then wait unsaved until a read works.
          const storedIdentities = await PineDatabase.loadDirectoryIdentities().then(
            (saved) => ({ saved, loaded: true }),
            () => {
              noteIdentityReadFailure();
              return { saved: undefined, loaded: false };
            }
          );

          // Hydrate persisted V4V feed/directory caches so ETag/304 & 30-day negative TTL survive restarts
          v4vFeedCheckedAt = { ...data.v4vCheckCache.feedCheckedAt };
          v4vDirNegativeAt = { ...data.v4vCheckCache.dirNegativeAt };
          seedV4vNegativeCache(v4vDirNegativeAt);

          const lastEpisode = data.lastEpisodeId
            ? data.episodes.find((e) => e.id === data.lastEpisodeId)
            : undefined;
          const lastPodcast = lastEpisode
            ? data.podcasts.find((p) => p.id === lastEpisode.podcastId)
            : undefined;
          const effectiveRules = resolveEffectivePlaybackRules(
            lastPodcast,
            data.settings,
            lastEpisode?.mediaType ?? 'audio'
          );

          setMaxConcurrentDownloads(data.settings.concurrentDownloads);
          audioController.setVolumeAdjustment(data.settings.volumeAdjustment);
          audioController.setSmartSpeed(effectiveRules.smartSpeed);
          audioController.setSmartSpeedLevel(data.settings.smartSpeedLevel ?? 'gentle');
          audioController.setVoiceBoost(effectiveRules.voiceBoost);

          // Recover any interrupted in-flight downloads from a prior app kill -> re-queue cleanly
          const interruptedIds: string[] = [];
          const rebasedEpisodes: Episode[] = [];
          let mediaDirUri = '';
          try {
            mediaDirUri = getMediaDirectoryUri();
          } catch {
            // Non-native test environment: keep stored paths.
          }
          const normalizedEpisodes = data.episodes.map((ep) => {
            if (ep.downloadStatus === 'downloading') {
              interruptedIds.push(ep.id);
              return { ...ep, downloadStatus: 'queued' as const, downloadProgress: 0 };
            }
            // iOS can move the app container on update or restore; follow the media folder.
            const rebasedUri = mediaDirUri ? rebaseMediaUri(ep.localFileUri, mediaDirUri) : undefined;
            if (rebasedUri && rebasedUri !== ep.localFileUri) {
              const rebased = { ...ep, localFileUri: rebasedUri };
              rebasedEpisodes.push(rebased);
              return rebased;
            }
            return ep;
          });
          for (const ep of rebasedEpisodes) persistEpisodeDownloadState(ep);
          if (interruptedIds.length > 0) {
            for (const epId of interruptedIds) {
              PineDatabase.updateEpisodeDownloadState({
                episodeId: epId,
                downloadStatus: 'queued',
                downloadProgress: 0,
              }).catch(() => {});
            }
          }

          // Filter stale queue & playlist references against existing loaded rows
          const validEpIds = new Set(normalizedEpisodes.map((e) => e.id));
          const validQueueIds = data.lastQueueIds.filter((id) => validEpIds.has(id));
          // Play Next pins and queue removals come back with the queue they edit.
          queueEdits = sanitizeQueueEdits(data.lastQueueEdits, validEpIds);
          restoreRunIds(passedEpisodeIds, sanitizeRunIds(data.lastPassedIds, validEpIds));
          restoreRunIds(fallbackAppendedIds, sanitizeRunIds(data.lastFallbackIds, validEpIds));
          queueWrapped = data.lastQueueWrapped === true;
          const validPlaylistId =
            data.lastPlaylistId && data.playlists.some((p) => p.id === data.lastPlaylistId)
              ? data.lastPlaylistId
              : null;

          // Hydrate Podcast Index configuration state from Keychain or build env
          const storedPiCreds = await SecureSecrets.getPodcastIndexCredentials();
          const podcastIndexConfigured = Boolean(
            storedPiCreds ?? getEnvPodcastIndexCredentials()
          );

          const initialPosMs = lastEpisode?.positionMs ?? 0;
          const initialDurMs = lastEpisode?.durationMs ?? 0;
          syncLivePlaybackRef(lastEpisode ? lastEpisode.id : null, initialPosMs, initialDurMs, false);
          lastPersistedPosMs = initialPosMs;

          set({
            initialized: true,
            podcastIndexConfigured,
            podcasts: data.podcasts,
            episodes: normalizedEpisodes,
            playlists: data.playlists,
            settings: data.settings,
            smartSpeedSavedSeconds: data.smartSpeedSavedSeconds,
            stats: data.stats,
            syncActions: data.syncActions,
            subscriptionDeltas: data.subscriptionDeltas,
            tombstones: {
              unsubscribedFeeds: data.tombstones.unsubscribedFeeds ?? {},
              deletedPlaylists: data.tombstones.deletedPlaylists ?? {},
              deletedBookmarks: data.tombstones.deletedBookmarks ?? {},
            },
            logs: data.logs,
            playback: {
              ...get().playback,
              currentEpisodeId: lastEpisode ? lastEpisode.id : null,
              queueEpisodeIds: validQueueIds,
              activePlaylistId: validPlaylistId,
              activeMediaType: lastEpisode?.mediaType ?? 'audio',
              usingAlternateMedia: false,
              positionMs: initialPosMs,
              durationMs: initialDurMs,
              playbackSpeed: effectiveRules.playbackSpeed,
            },
          });
          await get().sweepHiddenShows().catch(() => recordLog('warn', 'Cleanup', 'Could not clean up unused shows.'));
          // After the library, so identities of shows no longer in it are dropped, none other.
          // Already read (the Add tab can ask first), they are only pruned, never read twice.
          if (directoryIdentitiesLoaded || storedIdentities.loaded) {
            installSavedIdentities(directoryIdentitiesLoaded ? {} : storedIdentities.saved, installedPodcastIds());
          }
          // Feed listings run once in scheduleUiStartupMaintenanceOnce for UI launches, and
          // inside refreshDuePodcasts({ headless: true }) after its Wi-Fi rule for background tasks.
          syncAppIconBadge(true);

          recordLog(
            'info',
            'System',
            `Pine initialized${headless ? ' (headless)' : ''}: ${data.podcasts.length} shows, ${data.episodes.length} episodes, ${data.playlists.length} playlists.`
          );

          // Register native OS background refresh executor & schedule
          setBackgroundRefreshExecutor(async () => {
            await get().initialize({ headless: true });
            await get().refreshDuePodcasts({ headless: true });
            await get().drainQueuedDownloads();
            await get().flushAppIconBadge();
          });
          syncBackgroundRefreshRegistration(
            data.settings.autoRefreshIntervalMinutes
          ).catch(() => {});

          if (!headless) {
            scheduleUiStartupMaintenanceOnce();
          }
        } catch (err) {
          // Do NOT permanently mark initialized=true on failure so subsequent retry can recover!
          recordLog(
            'error',
            'System',
            `Database init error: ${err instanceof Error ? err.message : String(err)}`
          );
          throw err;
        } finally {
          initInFlightPromise = null;
        }
      })();

      return initInFlightPromise;
    },

    flushLivePlaybackState: () => {
      const pb = get().playback;
      if (!pb.currentEpisodeId || pb.currentEpisodeId !== latestPlaybackEpisodeId) return;
      const nextDuration =
        latestPlaybackDurationMs > 0 ? latestPlaybackDurationMs : pb.durationMs;
      const nextSleepRem =
        pb.sleepTimer.type === 'duration' ? latestSleepRemainingMs : pb.sleepRemainingMs;
      if (
        pb.positionMs === latestPlaybackPosMs &&
        pb.durationMs === nextDuration &&
        pb.smartSpeedTrimming === latestSmartSpeedTrimming &&
        pb.sleepRemainingMs === nextSleepRem
      ) {
        return;
      }
      set((s) => ({
        playback: {
          ...s.playback,
          positionMs: latestPlaybackPosMs,
          durationMs: nextDuration,
          smartSpeedTrimming: latestSmartSpeedTrimming,
          ...(s.playback.sleepTimer.type === 'duration'
            ? { sleepRemainingMs: latestSleepRemainingMs }
            : {}),
        },
      }));
    },

    handleAppBackground: () => {
      const state = get();
      // 1. Flush live playback position & listening stats immediately to SQLite
      const epId = state.playback.currentEpisodeId;
      if (epId) {
        const ep = findEpisodeById(state.episodes, epId);
        if (ep) {
          const live = getLivePlaybackPosition(state.playback);
          const save = positionForSave(ep.id, live.positionMs, live.durationMs || ep.durationMs);
          if (
            Math.abs(save.positionMs - lastPersistedPosMs) >= 500 &&
            !isStartSeekPending(activePlaybackGen)
          ) {
            lastPersistedPosMs = save.positionMs;
            lastPosDbWriteAt = Date.now();
            persistEpisodePosition(
              ep,
              save.positionMs,
              save.durationMs,
              ep.isPlayed,
              ep.playedAt
            ).catch(() => {});
          }
          flushListeningStats(ep.podcastId, true);
        }
      }
      // 1b. The app may be killed in the background: write archive progress now, not later.
      archiveProgress.flush().catch(() => {});
      // 2. Flush Smart Speed saved seconds to kv_store (never rewrites global_settings)
      flushSmartSpeedSaved(true);
      // 3. Flush dirty cloud backup at most once on background transition
      flushCloudBackupOnBackground();
      // 4. Flush any pending Pear delta before background suspension
      flushPearPushIfPending();
      // 5. Recount Home Screen badge immediately on the way out (flushes any coalesced timer)
      syncAppIconBadge(true);
    },

    flushPearPushIfPending: () => flushPearPushIfPending(),

    resumeOrStartPearSync: async () => {
      if (!isAppForegroundActive()) return;
      const s = get();
      if (!s.settings.pearSync.enabled || !s.settings.pearSync.hasSyncKey) return;
      if (pearSyncClient.isSessionActive()) {
        if (pearSyncClient.isSuspended()) {
          pearSyncClient.resume();
        }
        if (pearPushPendingOnResume) {
          pushPearSnapshotImmediate();
        }
        return;
      }
      const key = await SecureSecrets.getPearSyncKey();
      if (!key || !isAppForegroundActive()) return;
      const latest = get();
      if (!latest.settings.pearSync.enabled || !latest.settings.pearSync.hasSyncKey) return;
      if (pearSyncClient.isSessionActive()) {
        if (pearSyncClient.isSuspended()) pearSyncClient.resume();
        return;
      }
      const snap = buildLocalPearSnapshot({
        deviceId: latest.settings.pearSync.deviceId,
        podcasts: latest.podcasts,
        episodes: episodesWithLivePosition(),
        playlists: latest.playlists,
        tombstones: latest.tombstones,
      });
      await pearSyncClient.start({
        syncKey: key,
        deviceId: latest.settings.pearSync.deviceId,
        snapshot: snap,
      });
      pearPushPendingOnResume = false;
    },

    addLog: recordLog,

    clearLogs: async () => {
      set({ logs: [] });
      await PineDatabase.clearLogs();
    },

    subscribeToFeed: async (rawFeedUrl, credentials, options) => {
      const extracted = extractCredentialsFromUrl(rawFeedUrl);
      const cleanUrl = extracted.cleanUrl;
      const username = credentials?.username ?? extracted.username;
      const password = credentials?.password ?? extracted.password;

      const existing = get().podcasts.find(
        (p) => normalizeFeedUrl(p.feedUrl) === cleanUrl
      );
      if (existing && isSubscribedShow(existing)) {
        if (username !== undefined || password !== undefined) {
          await get().updatePodcastSettings(
            existing.id,
            username !== undefined ? { username } : {},
            password
          );
        }
        const artwork = restoredArtworkPatch(
          get().podcasts.find((p) => p.id === existing.id),
          upgradeArtworkResolution(options?.fallbackArtworkUrl),
          Date.now()
        );
        if (artwork) {
          // Update-only, and only the artwork: a refresh or raise that ran meanwhile stays.
          const { artworkUrl, artworkUpdatedAt } = artwork;
          await PineDatabase.patchPodcastArtwork(existing.id, artworkUrl, artworkUpdatedAt);
          set((s) => ({
            podcasts: s.podcasts.map((p) => (p.id === existing.id ? { ...p, ...artwork } : p)),
            artworkCacheEpoch: s.artworkCacheEpoch + 1,
          }));
        }
        // A restore's or a peer's later membership; the backlog line stays.
        const learnedAt = learnedMembershipTime(
          options?.remoteSubscribedAt,
          options?.remotePeerSubscribedAt,
          Date.now()
        );
        if (await raisePeerMembership(existing.id, learnedAt)) {
          schedulePearSnapshotPush();
        }
        await get().refreshPodcast(existing.id, true);
        return get().podcasts.find((p) => p.id === existing.id) ?? existing;
      }

      const inFlight = inFlightSubscribeByUrl.get(cleanUrl);
      if (inFlight) return inFlight;

      const work = (async () => {
        // Wait only on saves already started. Later taps join this Add.
        await hiddenSaves.get(cleanUrl)?.catch(() => null);
        // Refused before any request: a dead or offline old address would otherwise fail as a
        // network error (and a restore write its fallback over the moved show), and a login
        // would go to it. The id is the one the parse derives (`parsePodcastFeedXml`).
        const expectedId = stableId('pod', normalizeFeedUrl(cleanUrl));
        const heldBeforeFetch = await movedShowHoldingId(expectedId, cleanUrl);
        if (heldBeforeFetch) throw reusedFeedAddressError(heldBeforeFetch, expectedId);
        const saved = findPodcastByFeedUrl(cleanUrl);
        const parseOptions = savedFeedParseOptions(saved, get().episodes);
        const result = options?.directoryFeedUrl
          ? await fetchPreviewFeed(cleanUrl, options.directoryFeedUrl, parseOptions)
          : await fetchAndParseFeed(cleanUrl, { username, password, ...parseOptions });
        if (!result.parsed) {
          throw new Error('Could not parse podcast feed.');
        }

        const { podcast, episodes } = result.parsed;
        const promoting = findPodcastByFeedUrl(cleanUrl);
        if (promoting && !isSubscribedShow(promoting)) {
          // Invalidate a forced refresh captured before Add, including one awaiting SQLite.
          refreshGenByPodcast.set(promoting.id, (refreshGenByPodcast.get(promoting.id) ?? 0) + 1);
          inFlightRefreshByPodcast.delete(promoting.id);
          podcast.subscribedAt = Date.now();
          podcast.notSubscribed = undefined;
        }
        // Again after the fetch: a refresh can move a show while the request runs.
        const moving = normalizeFeedUrl(podcast.feedUrl) !== cleanUrl;
        if (moving && (!options?.directoryFeedUrl || !promoting?.notSubscribed || promoting.id !== podcast.id ||
            findPodcastByFeedUrl(podcast.feedUrl) || inFlightSubscribeByUrl.has(podcast.feedUrl))) {
          throw new Error('The saved show changed. Please try again.');
        }
        const movedShowFeedUrl = await movedShowHoldingId(podcast.id, podcast.feedUrl);
        if (movedShowFeedUrl && !(moving && normalizeFeedUrl(movedShowFeedUrl) === cleanUrl)) {
          throw reusedFeedAddressError(movedShowFeedUrl, podcast.id);
        }
        if (!podcast.valueBlock && options?.fallbackValueBlock) {
          podcast.valueBlock = options.fallbackValueBlock;
        }
        markV4vFeedChecked(podcast.id);
        if (!podcast.artworkUrl?.trim() && options?.fallbackArtworkUrl?.trim()) {
          podcast.artworkUrl = upgradeArtworkResolution(options.fallbackArtworkUrl);
        }
        if (podcast.artworkUrl) {
          podcast.artworkUpdatedAt = Date.now();
        }
        const schedule = computeNextRefreshAtSuccess({
          podcastEpisodes: episodes,
          baseIntervalMinutes: get().settings.autoRefreshIntervalMinutes,
          adaptiveEnabled: get().settings.adaptiveRefreshEnabled,
        });

        podcast.nextRefreshAt = schedule.nextRefreshAt;
        podcast.estimatedCadenceMs = schedule.estimatedCadenceMs;
        podcast.consecutiveErrors = 0;
        const learnedAtNow = Date.now();
        const deferred = deferredSubscriptions.get(cleanUrl);
        const anchors = deferred && restoredShowAnchors(deferred, learnedAtNow);
        const remoteSubscribedAt = boundedLearnedTime(options?.remoteSubscribedAt ?? anchors?.remoteSubscribedAt, learnedAtNow);
        if (remoteSubscribedAt > 0) podcast.subscribedAt = remoteSubscribedAt;
        // Both times go into the insert below, so no moment holds the backlog line alone.
        Object.assign(
          podcast,
          anchoredSubscribeTimes(podcast.subscribedAt, options?.backlogAnchor, episodes)
        );
        const restoredMembership = boundedLearnedTime(
          options?.remotePeerSubscribedAt ?? anchors?.remotePeerSubscribedAt,
          learnedAtNow
        );
        if (restoredMembership > membershipSubscribedAt(podcast)) {
          podcast.peerSubscribedAt = restoredMembership;
        }
        if (password) await SecureSecrets.setPodcastPassword(podcast.id, password);
        const live = promoting && findPodcastByFeedUrl(cleanUrl);
        const winner = live && (live.updatedAt ?? 0) > (deferred?.updatedAt ?? 0) ? live : deferred ?? live;
        if (winner) podcast.updatedAt = winner.updatedAt;
        podcast.settings = {
          ...podcast.settings,
          priority: DEFAULT_PRIORITY_VALUE,
          ...winner?.settings,
          // A deferred record from an old backup says nothing about Smart Speed.
          smartSpeed: winner?.settings.smartSpeed === undefined
            ? (live?.settings.smartSpeed ?? null)
            : winner.settings.smartSpeed,
          username: username ?? options?.restoredLogin?.username ?? deferred?.settings.username ?? live?.settings.username,
          hasPassword: Boolean(password) || Boolean(options?.restoredLogin?.hasPassword ?? live?.settings.hasPassword),
        };

        let delta: PendingSubscriptionDelta | null = null;
        if (!options?.suppressSyncDelta) {
          delta = {
            feedUrl: podcast.feedUrl,
            op: 'add',
            timestamp: Date.now(),
          };
        }

        const targetUrl = normalizeFeedUrl(podcast.feedUrl);
        const before = get().tombstones;
        const clearPriorRemoval = (latest: typeof before) => {
          if (latest.unsubscribedFeeds[targetUrl] !== before.unsubscribedFeeds[targetUrl]) return latest;
          const unsubscribedFeeds = { ...latest.unsubscribedFeeds };
          delete unsubscribedFeeds[targetUrl];
          return { ...latest, unsubscribedFeeds };
        };
        const playlistRevisions = promoting ? promotionPlaylistRevisions(
          get().playlists, get().episodes.filter(ep => ep.podcastId === podcast.id), Date.now()
        ) : new Map<string, number>();
        await PineDatabase.commitSubscription({
          promoting: Boolean(promoting), previousFeedUrl: promoting?.feedUrl, podcast, episodes, delta,
          tombstones: clearPriorRemoval(before), playlistRevisions,
        });

        const latestTombstones = get().tombstones;
        // Only the settings fields actually edited during the transaction supersede Add.
        if (live) {
          const current = findPodcastByFeedUrl(cleanUrl);
          if (current && current.settings !== live.settings) {
            const patch = Object.fromEntries(Object.entries(current.settings).filter(
              ([key, value]) => value !== live.settings[key as keyof PodcastOverrideSettings]
            ));
            podcast.settings = { ...podcast.settings, ...patch };
            podcast.updatedAt = current.updatedAt;
          }
        }
        set((s) => ({
          playlists: playlistRevisions.size ? s.playlists.map(pl => {
            const revision = playlistRevisions.get(pl.id);
            return revision ? { ...pl, updatedAt: Math.max(revision, pl.updatedAt ?? 0) } : pl;
          }) : s.playlists,
          podcasts: promoting
            ? s.podcasts.map(p => p.id === podcast.id ? podcast : p)
            : s.podcasts.some(p => p.id === podcast.id) ? s.podcasts : [podcast, ...s.podcasts],
          episodes: promoting
            ? includeNewEpisodes(s.episodes, episodes)
            : [...episodes, ...s.episodes.filter(e => e.podcastId !== podcast.id)],
          subscriptionDeltas: delta
            ? [
                ...s.subscriptionDeltas.filter((d) => d.feedUrl !== podcast.feedUrl),
                delta,
              ]
            : s.subscriptionDeltas,
          tombstones: clearPriorRemoval(latestTombstones),
        }));
        if (latestTombstones !== before) {
          // Queue behind any concurrent writes of the pre-Add map.
          await PineDatabase.saveSyncTombstones(get().tombstones).catch(() => {
            recordLog('warn', 'Subscriptions', 'Could not reconcile concurrent removal history.');
          });
        }
        if (moving) {
          forgetOldFeedAddress(podcast.id, cleanUrl);
          await movePendingStates(cleanUrl, targetUrl).catch(() =>
            recordLog('warn', 'Subscriptions', 'Could not move waiting episode states.'));
        }
        if (deferred) {
          await consumeDeferredSubscription(cleanUrl).catch(() => {
            recordLog('warn', 'CloudBackup', 'Could not clear a completed restore.');
          });
        }
        // A pending-state retry belongs to refresh. A committed Add already succeeded.
        let statesApplied = false;
        try {
          await applyPendingStatesForPodcast(podcast.id);
          statesApplied = true;
        } catch {
          recordLog('warn', 'Subscriptions', 'Waiting episode updates will retry on refresh.');
        }

        syncAppIconBadge();
        recordLog(
          'info',
          'Subscriptions',
          `Subscribed to "${podcast.title}" (${episodes.length} episodes).`
        );

        if (options?.directoryIdentity) noteDirectoryIdentity(podcast.id, options.directoryIdentity);
        if (!options?.deferListing) await waitForFeedListings([podcast]);
        if (statesApplied && !options?.skipAutoDownload) startInitialSubscribeDownloads(podcast.id);

        schedulePearSnapshotPush();
        scheduleCloudBackupSnapshot();

        if (!podcast.artworkUrl?.trim()) {
          backfillPodcastArtworkAsync(
            podcast.id,
            podcast.feedUrl,
            podcast.title,
            podcast.settings
          );
        }
        if (!podcast.valueBlock) {
          backfillPodcastValueBlockAsync(
            podcast.id,
            podcast.feedUrl,
            podcast.settings
          );
        }
        return podcast;
      })();

      inFlightSubscribeByUrl.set(cleanUrl, work);
      try {
        return await work;
      } finally {
        inFlightSubscribeByUrl.delete(cleanUrl);
        if (existing?.notSubscribed && findPodcastByFeedUrl(cleanUrl)?.notSubscribed && !cloudBackupRestoreInFlight) {
          sweepAfterRelease();
        }
      }
    },

    unsubscribeFromPodcast: async (podcastId, options) => {
      const podcast = get().podcasts.find((p) => p.id === podcastId);
      if (!podcast) return;
      // A peer's unsubscribe loses to a later membership, read live; no await comes between
      // this check and the removal below.
      const remoteDeletedAt = options?.remoteDeletedAt;
      if (remoteDeletedAt !== undefined && membershipSubscribedAt(podcast) > remoteDeletedAt) {
        return;
      }

      // Invalidate any in-flight feed refresh for this podcast BEFORE deleting from SQLite/memory
      refreshGenByPodcast.set(podcastId, (refreshGenByPodcast.get(podcastId) ?? 0) + 1);
      inFlightRefreshByPodcast.delete(podcastId);
      if (v4vFeedCheckedAt[podcastId]) {
        delete v4vFeedCheckedAt[podcastId];
        scheduleV4vCachePersist();
      }

      const podcastEpisodes = get().episodes.filter((e) => e.podcastId === podcastId);
      // Stop playback first so native players release any open media files before deletion.
      stopPlaybackOfRemovedEpisodes(podcastEpisodes);
      for (const ep of podcastEpisodes) {
        pendingDownloadClaims.delete(ep.id);
        activeDownloadTokens.delete(ep.id);
        cancelEpisodeDownload(ep.id);
        deleteLocalMediaFile(ep.localFileUri);
      }
      // Leave the store before the first await, so stale refreshes and backfills see it gone.
      const plan = removePodcastFromLibrary(podcast, {
        deletedAt: options?.remoteDeletedAt ?? Date.now(),
        recordDelta: !options?.suppressSyncDelta,
      });
      forgetDirectoryIdentity(podcastId);
      await Promise.all([persistUnsubscribe(podcast, plan), consumeDeferredSubscription(podcast.feedUrl)]);

      syncAppIconBadge();
      scheduleSessionSave();
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot(true);
      recordLog('info', 'Subscriptions', `Unsubscribed from "${podcast.title}".`);
    },

    rememberDirectoryIdentity: async (podcastId, identity) => {
      // Kept by the rule a launch loads with, so this session and the next agree; a show
      // unsubscribed while its subscribe ran keeps nothing.
      noteDirectoryIdentity(podcastId, identity);
      if (await ensureDirectoryIdentitiesLoaded()) await saveDirectoryIdentities();
    },

    refreshFeedListings,

    ensureDirectoryIdentitiesLoaded,

    refreshPodcast: async (podcastId, force = false, options) => {
      const headless = Boolean(options?.headless);
      const podcastAtStart = get().podcasts.find((p) => p.id === podcastId);
      if (!podcastAtStart || podcastAtStart.isImportedMedia) return { newCount: 0 };
      const hidden = !isSubscribedShow(podcastAtStart);
      if (hidden && (!force || headless || inFlightSubscribeByUrl.has(normalizeFeedUrl(podcastAtStart.feedUrl)))) return { newCount: 0 };
      const existingJob = inFlightRefreshByPodcast.get(podcastId);
      if (existingJob) return existingJob;
      // A show refreshed by hand asks due and failed listing answers again (review: Astra F16).
      if (force && !headless) refreshFeedListings();

      const myRefreshGen = refreshGenByPodcast.get(podcastId) ?? 0;
      const isStaleOrRemoved = () =>
        (refreshGenByPodcast.get(podcastId) ?? 0) !== myRefreshGen ||
        !get().podcasts.some((p) => p.id === podcastId);

      let job: Promise<{ newCount: number }> | null = null;
      job = (async () => {
        set((s) => ({
          refreshingPodcastIds: { ...s.refreshingPodcastIds, [podcastId]: true },
        }));

        try {
          const password = podcastAtStart.settings.hasPassword
            ? await SecureSecrets.getPodcastPassword(podcastId)
            : undefined;
          if (isStaleOrRemoved()) return { newCount: 0 };

          // Bypass stale pre-v4 HTTP 304 ETag cache AT MOST ONCE per show (persisted in kv_store),
          // and NEVER strip ETag/If-Modified-Since during headless background refresh wakes!
          if (podcastAtStart.valueBlock && !v4vFeedCheckedAt[podcastId]) {
            markV4vFeedChecked(podcastId);
          }
          const needsV4vRevalidate =
            !headless && !podcastAtStart.valueBlock && !v4vFeedCheckedAt[podcastId];
          const bypassConditionalCache = force || needsV4vRevalidate;

          const res = await fetchAndParseFeed(podcastAtStart.feedUrl, {
            username: podcastAtStart.settings.username,
            password,
            ...refreshValidators(podcastAtStart, bypassConditionalCache),
            existingPodcastId: podcastId,
            guidByMediaUrl: new Map(
              get()
                .episodes.filter((e) => e.podcastId === podcastId)
                .map((e) => [e.mediaUrl, e.guid])
            ),
          });
          if (bypassConditionalCache || Boolean(res.parsed)) {
            markV4vFeedChecked(podcastId);
          }

          const now = Date.now();
          // Re-read LATEST podcast settings right before commit (never overwrite user edits or resurrect unsubscribed shows!)
          if (isStaleOrRemoved()) return { newCount: 0 };
          const latestPodcast = get().podcasts.find((p) => p.id === podcastId);
          if (!latestPodcast) return { newCount: 0 };

          if (res.notModified || !res.parsed) {
            const existingShowEps = get().episodes.filter((e) => e.podcastId === podcastId);
            const schedule = computeNextRefreshAtSuccess({
              podcastEpisodes: existingShowEps,
              baseIntervalMinutes: get().settings.autoRefreshIntervalMinutes,
              adaptiveEnabled: get().settings.adaptiveRefreshEnabled,
              nowMs: now,
            });
            const touched: Podcast = {
              ...latestPodcast,
              lastRefreshedAt: now,
              artworkUpdatedAt: force ? now : latestPodcast.artworkUpdatedAt,
              nextRefreshAt: schedule.nextRefreshAt,
              estimatedCadenceMs: schedule.estimatedCadenceMs,
              consecutiveErrors: 0,
            };
            if (isStaleOrRemoved()) return { newCount: 0 };
            await PineDatabase.upsertPodcast(touched);
            if (isStaleOrRemoved()) {
              await discardStaleRefreshWrite(podcastId);
              return { newCount: 0 };
            }
            set((s) => {
              if (isStaleOrRemoved() || !s.podcasts.some((p) => p.id === podcastId)) {
                return s;
              }
              return {
                podcasts: s.podcasts.map((p) =>
                  p.id === podcastId ? withLiveShowSettings(touched, p) : p
                ),
                artworkCacheEpoch: force ? s.artworkCacheEpoch + 1 : s.artworkCacheEpoch,
              };
            });
            await resaveRefreshedPodcast(touched, isStaleOrRemoved);
            if (!touched.artworkUrl?.trim()) {
              backfillPodcastArtworkAsync(
                touched.id,
                touched.feedUrl,
                touched.title,
                touched.settings
              );
            }
            if (!touched.valueBlock && !headless) {
              backfillPodcastValueBlockAsync(
                touched.id,
                touched.feedUrl,
                touched.settings,
                { headless }
              );
            }
            await get().runRetentionCleanupForPodcast(podcastId);
            return { newCount: 0 };
          }

          // Re-read LATEST episodes right before merge so stars/bookmarks/positions made in-flight are never clobbered!
          const latestById = new Map<string, Episode>();
          for (const ep of get().episodes) {
            if (ep.podcastId === podcastId) latestById.set(ep.id, ep);
          }
          // Episodes added to the show after this point (an Archive download back) survive the commit.
          const idsAtMerge = new Set(latestById.keys());
          // A row saved without its episodes (a subscribe cut short, an offline restore): this
          // first store downloads and announces as a fresh subscribe would (ADR-040).
          const isFirstEpisodeStore = latestPodcast.awaitingFirstEpisodes === true;

          const newEpisodeIds = new Set<string>();
          const upserts: Episode[] = [];
          /** Downloads a media change re-queued or reset; all others keep live download state. */
          const downloadResetIds = new Set<string>();
          /** Downloads kept although the enclosure URL changed (same media, or protected). */
          const downloadKeptIds = new Set<string>();
          // A missing episode says nothing about its chapters. A listed one may withdraw them.
          const listed = new Map(res.parsed.episodes.map(e => [e.id, e]));

          const mergePlayback = get().playback;
          for (const incoming of res.parsed.episodes) {
            const existing = latestById.get(incoming.id);
            if (existing) {
              // A rotated token or tracking prefix keeps the download; a real media change
              // never deletes the current, starred or in-progress file and re-queues the rest.
              const downloadPlan = hidden ? { action: 'keep' as const, deleteFile: false } : planRefreshedDownload(
                existing,
                incoming,
                get().playback.currentEpisodeId === existing.id
              );
              if (downloadPlan.deleteFile) deleteLocalMediaFile(existing.localFileUri);
              if (downloadPlan.action === 'keep') downloadKeptIds.add(existing.id);
              if (downloadPlan.action === 'requeue' || downloadPlan.action === 'reset') {
                downloadResetIds.add(existing.id);
                activeDownloadTokens.delete(existing.id);
                pendingDownloadClaims.delete(existing.id);
                cancelEpisodeDownload(existing.id);
              }
              const merged: Episode = {
                ...incoming,
                // SQLite and the live merge each consult their latest separately loaded chapters.
                ...refreshedFeedFields(withPlaybackDuration(existing, mergePlayback), incoming, true),
                positionMs: existing.positionMs,
                isPlayed: existing.isPlayed,
                playedAt: existing.playedAt,
                isStarred: existing.isStarred,
                ...refreshedDownloadFields(existing, downloadPlan),
                fileSizeBytes: downloadPlan.action === 'keep' && existing.downloadStatus === 'downloaded'
                  ? existing.fileSizeBytes : incoming.fileSizeBytes,
                bookmarks: existing.bookmarks,
                isArchived: existing.isArchived,
                updatedAt: existing.updatedAt,
                listenerTouchedAt: existing.listenerTouchedAt,
                addedAt: existing.addedAt,
              };
              upserts.push(merged);
              latestById.set(existing.id, merged);
            } else if (!hidden) {
              newEpisodeIds.add(incoming.id);
              upserts.push(incoming);
              latestById.set(incoming.id, incoming);
            }
          }

          const allShowEps = Array.from(latestById.values());
          const schedule = computeNextRefreshAtSuccess({
            podcastEpisodes: allShowEps,
            baseIntervalMinutes: get().settings.autoRefreshIntervalMinutes,
            adaptiveEnabled: get().settings.adaptiveRefreshEnabled,
            nowMs: now,
          });

          // Adopt fresh RSS artwork whenever non-empty; backfill from directory if still missing (public feeds only)
          const incomingArtwork = res.parsed.podcast.artworkUrl?.trim() || '';
          let resolvedArtwork = incomingArtwork || latestPodcast.artworkUrl?.trim() || '';
          if (
            !resolvedArtwork &&
            !isPrivateFeedUrl(latestPodcast.feedUrl, latestPodcast.settings)
          ) {
            try {
              const creds = await get().getPodcastIndexCredentials();
              const lookedUp = await lookupFreshPodcastArtwork(latestPodcast.feedUrl, {
                titleHint: res.parsed.podcast.title || latestPodcast.title,
                podcastIndexCreds: creds,
                settings: latestPodcast.settings,
              });
              if (lookedUp) resolvedArtwork = lookedUp;
            } catch {
              // ignore directory lookup failure
            }
          }
          // Resolve Value-for-Value block: RSS <podcast:value> primary, Podcast Index API / proxy fallback
          // Skip V4V directory lookups during headless background wakes and obey 30-day negative TTL!
          let resolvedValueBlock = res.parsed.podcast.valueBlock;
          if (
            !resolvedValueBlock &&
            !headless &&
            !isPrivateFeedUrl(latestPodcast.feedUrl, latestPodcast.settings) &&
            !isV4vDirNegativeFresh(latestPodcast.feedUrl, now)
          ) {
            try {
              const creds = await get().getPodcastIndexCredentials();
              const v4vRes = await lookupPodcastIndexValueBlockDetailed(
                latestPodcast.feedUrl,
                {
                  podcastIndexCreds: creds,
                  settings: latestPodcast.settings,
                  nowMs: now,
                }
              );
              resolvedValueBlock = v4vRes.valueBlock;
              if (!resolvedValueBlock && v4vRes.authoritative && !v4vRes.fromCache) {
                recordV4vDirNegative(latestPodcast.feedUrl, now);
              }
            } catch {
              // ignore Podcast Index fallback error
            }
          }

          const commitPodcast = get().podcasts.find((p) => p.id === podcastId);
          if (!commitPodcast || isStaleOrRemoved()) return { newCount: 0 };
          const artworkChanged = Boolean(
            resolvedArtwork && resolvedArtwork !== commitPodcast.artworkUrl
          );

          const mergedPodcast: Podcast = {
            ...res.parsed.podcast,
            valueBlock: resolvedValueBlock,
            artworkUrl: resolvedArtwork || commitPodcast.artworkUrl,
            artworkUpdatedAt:
              force || artworkChanged ? now : commitPodcast.artworkUpdatedAt,
            notSubscribed: commitPodcast.notSubscribed,
            subscribedAt: commitPodcast.subscribedAt,
            peerSubscribedAt: commitPodcast.peerSubscribedAt,
            // A successful fetch and parse ends the wait, also with no episodes; the episode
            // write below clears the row in the same transaction.
            awaitingFirstEpisodes: undefined,
            updatedAt: commitPodcast.updatedAt,
            settings: commitPodcast.settings,
            lastRefreshedAt: now,
            nextRefreshAt: schedule.nextRefreshAt,
            estimatedCadenceMs: schedule.estimatedCadenceMs,
            consecutiveErrors: 0,
          };

          if (isStaleOrRemoved()) return { newCount: 0 };
          await PineDatabase.upsertPodcast(mergedPodcast);
          if (isStaleOrRemoved()) {
            await discardStaleRefreshWrite(podcastId);
            return { newCount: 0 };
          }
          // Feed-metadata-only SQLite upsert preserves concurrent user state (position, played, starred, downloads, bookmarks)
          // Kept downloads keep their stored download state inside the same transaction.
          await PineDatabase.upsertRefreshedEpisodesBatch(upserts, {
            keepDownloadStateIds: downloadKeptIds,
            playingEpisodeId: mergePlayback.currentEpisodeId ?? undefined,
            firstStoreOf: isFirstEpisodeStore ? podcastId : undefined,
          });
          if (isStaleOrRemoved()) {
            await discardStaleRefreshWrite(podcastId);
            return { newCount: 0 };
          }
          // The batch resets download columns when the URL changes; write the re-queued rows.
          for (const id of downloadResetIds) {
            const merged = latestById.get(id);
            if (merged) await persistEpisodeDownloadState(merged);
          }

          const playing = get().episodes.find(e => e.id === get().playback.currentEpisodeId);
          // Re-merge against the LATEST live in-memory state at commit time so playback
          // positions, stars, bookmarks, or download progress changed during DB awaits are preserved!
          set((s) => {
            if (isStaleOrRemoved() || !s.podcasts.some((p) => p.id === podcastId)) {
              return s;
            }
            const liveById = new Map<string, Episode>();
            for (const ep of s.episodes) {
              if (ep.podcastId === podcastId) liveById.set(ep.id, ep);
            }
            const mergedShowEps = allShowEps.map((ep) => {
              const live = liveById.get(ep.id);
              if (!live) return ep;
              // Playback may have learned a longer duration during the database writes.
              const parsed = listed.get(ep.id);
              const fields = parsed ? refreshedFeedFields(withPlaybackDuration(live, s.playback), parsed) : live;
              const isCurrent = s.playback.currentEpisodeId === ep.id;
              // Only a re-queued or reset download takes the refreshed fields; kept ones stay live.
              const downloadReset = downloadResetIds.has(ep.id);
              return {
                ...ep,
                positionMs: isCurrent
                  ? Math.max(live.positionMs, getLivePlaybackPosition(s.playback).positionMs)
                  : live.positionMs,
                durationMs: fields.durationMs,
                chapters: fields.chapters,
                chaptersSource: fields.chaptersSource,
                isPlayed: live.isPlayed,
                playedAt: live.playedAt,
                isStarred: live.isStarred,
                bookmarks: live.bookmarks,
                fileSizeBytes: !downloadReset && live.downloadStatus === 'downloaded' ? live.fileSizeBytes : ep.fileSizeBytes,
                downloadStatus: downloadReset ? ep.downloadStatus : live.downloadStatus,
                downloadProgress: downloadReset ? ep.downloadProgress : live.downloadProgress,
                downloadedAutomatically: downloadReset
                  ? ep.downloadedAutomatically
                  : live.downloadedAutomatically,
                localFileUri: downloadReset ? ep.localFileUri : live.localFileUri,
                downloadedAt: downloadReset ? ep.downloadedAt : live.downloadedAt,
                downloadError: downloadReset ? ep.downloadError : live.downloadError,
                isArchived: live.isArchived,
                // The revision follows the live user state: a swipe-Delete Undo during the
                // refresh puts back an older one, and the captured revision would undo that.
                updatedAt: live.updatedAt,
                // A queue made while the refresh ran keeps its touch.
                listenerTouchedAt: live.listenerTouchedAt,
              };
            });
            return {
              podcasts: s.podcasts.map((p) =>
                p.id === podcastId ? withLiveShowSettings(mergedPodcast, p) : p
              ),
              episodes: [
                ...s.episodes.filter((e) => e.podcastId !== podcastId),
                ...withEpisodesAddedDuringRefresh(mergedShowEps, [...liveById.values()], idsAtMerge),
              ],
              artworkCacheEpoch:
                force || artworkChanged
                  ? s.artworkCacheEpoch + 1
                  : s.artworkCacheEpoch,
            };
          });
          if (playing && listed.has(playing.id) && get().playback.currentEpisodeId === playing.id) {
            const current = get().episodes.find(e => e.id === playing.id);
            if (chapterSleepArmed && current?.chapters.length && current.chapters !== playing.chapters) {
              chapterSleepBoundaryMs = nextChapterStart(current.chapters, getLivePlaybackPosition(get().playback).positionMs);
            }
            if (current && ((!current.chapters.length && playing.chapters.length) ||
              current.chaptersUrl !== playing.chaptersUrl)) {
              get().loadChaptersForEpisode(current.id).catch(() => {});
            }
          }
          await resaveRefreshedPodcast(mergedPodcast, isStaleOrRemoved);
          if ([...downloadResetIds].some((id) => latestById.get(id)?.downloadStatus === 'queued')) {
            get().drainQueuedDownloads().catch(() => {});
          }

          if (hidden) return { newCount: 0 };
          // Also runs with no new episodes: a kill after the upsert can leave rows waiting.
          await applyPendingStatesForPodcast(podcastId);

          if (newEpisodeIds.size > 0) {
            recordLog(
              'info',
              'Refresh',
              `"${mergedPodcast.title}": ${newEpisodeIds.size} new episode(s).`
            );

            const effects = refreshNewEpisodeEffects(
              allShowEps.filter((e) => newEpisodeIds.has(e.id)),
              isFirstEpisodeStore,
              mergedPodcast.settings.notificationsEnabled
            );
            syncAppIconBadge(effects.notify);
            if (effects.notify) {
              const fallbackGuids = res.parsed.fallbackGuids;
              const deliverNotification = () =>
                notifyNewEpisodes(mergedPodcast, effects.archive, fallbackGuids, () =>
                  !isStaleOrRemoved() &&
                  get().podcasts.some(
                    (p) => p.id === podcastId && isSubscribedShow(p) && p.settings.notificationsEnabled
                  )
                );
              (Platform?.OS === 'android'
                ? flushAppIconBadge().then(deliverNotification)
                : deliverNotification()
              ).catch(() => {});
            }

            // Combine per-podcast Auto-Download + Smart Playlist `autoDownloadMatching` rules!
            // A first store picks from the store, after the pending states above applied.
            const perShowAuto = isFirstEpisodeStore
              ? selectInitialSubscribeDownloads(
                  mergedPodcast,
                  get().episodes.filter((e) => e.podcastId === podcastId),
                  get().settings
                )
              : selectEpisodesForAutoDownload(
                  mergedPodcast,
                  allShowEps,
                  get().settings,
                  newEpisodeIds
                );
            const smartAuto = isFirstEpisodeStore
              ? []
              : selectSmartPlaylistAutoDownloadIds(
                  get().playlists,
                  get().episodes,
                  buildPodcastsMap(get().podcasts)
                ).filter((id) => newEpisodeIds.has(id));

            const downloadTargets = Array.from(new Set([...perShowAuto, ...smartAuto]));
            for (const epId of downloadTargets) {
              get()
                .downloadEpisode(epId, { automatic: true })
                .catch(() => {});
            }

            for (const newEp of effects.archive) {
              usePineNotesStore
                .getState()
                .maybeAutoArchiveEpisode(
                  buildCaptureInputFromStoreEpisode(newEp, mergedPodcast)
                )
                .catch(() => {});
            }
          }

          await adoptMovedFeedUrl(podcastId, res.parsed.newFeedUrl);
          await get().runRetentionCleanupForPodcast(podcastId);
          return { newCount: newEpisodeIds.size };
        } catch (err) {
          const latest = get().podcasts.find((p) => p.id === podcastId);
          if (latest && !isStaleOrRemoved()) {
            const backoff = computeNextRefreshAtError(latest.consecutiveErrors ?? 0);
            const updated: Podcast = {
              ...latest,
              consecutiveErrors: backoff.consecutiveErrors,
              nextRefreshAt: backoff.nextRefreshAt,
            };
            PineDatabase.upsertPodcast(updated).catch(() => {});
            set((s) =>
              isStaleOrRemoved() || !s.podcasts.some((p) => p.id === podcastId)
                ? s
                : {
                    podcasts: s.podcasts.map((p) => (p.id === podcastId ? updated : p)),
                  }
            );
          }
          recordLog(
            'warn',
            'Refresh',
            `Failed "${podcastAtStart.title}": ${err instanceof Error ? err.message : String(err)}`
          );
          throw err;
        } finally {
          if (inFlightRefreshByPodcast.get(podcastId) === job) {
            inFlightRefreshByPodcast.delete(podcastId);
          }
          set((s) => {
            const next = { ...s.refreshingPodcastIds };
            delete next[podcastId];
            return { refreshingPodcastIds: next };
          });
        }
      })();

      inFlightRefreshByPodcast.set(podcastId, job);
      return job;
    },

    /**
     * Battery-friendly adaptive refresh: refreshes ONLY podcasts whose per-show schedule is due,
     * using HTTP ETag/304 conditional GETs with high concurrency (6) so new episodes land in ~1-2s.
     */
    refreshDuePodcasts: async (options) => {
      const headless = Boolean(options?.headless);
      if (get().isRefreshingAll) return { updatedShows: 0, newEpisodes: 0 };
      // Claim the flag before the first await, so a second trigger cannot pass the guard.
      set({ isRefreshingAll: true });
      let updatedShows = 0;
      let newEpisodes = 0;
      try {
        const { settings } = get();
        if (settings.wifiOnlyRefresh) {
          const net = await canDownloadOnCurrentNetwork(true);
          if (!net.allowed) {
            recordLog(
              'info',
              'Refresh',
              'Skipped automatic feed refresh (Wi-Fi Only Refresh enabled).'
            );
            return { updatedShows: 0, newEpisodes: 0 };
          }
        }
        // Due and failed listing answers are asked again with every refresh (ADR-047), unless
        // the caller already ran refreshFeedListings() for the same launch/foreground event.
        if (!options?.skipFeedListings) {
          refreshFeedListings();
        }
        const due = selectDuePodcasts(get().podcasts, settings.autoRefreshIntervalMinutes);
        for (let i = 0; i < due.length; i += 6) {
          const batch = due.slice(i, i + 6);
          const results = await Promise.allSettled(
            batch.map((p) => get().refreshPodcast(p.id, false, { headless }))
          );
          for (const r of results) {
            if (r.status === 'fulfilled') {
              updatedShows++;
              newEpisodes += r.value.newCount;
            }
          }
        }
        return { updatedShows, newEpisodes };
      } finally {
        set({ isRefreshingAll: false });
      }
    },

    refreshAllPodcasts: async () => {
      const { podcasts, isRefreshingAll } = get();
      if (isRefreshingAll) return { updatedShows: 0, newEpisodes: 0 };

      set({ isRefreshingAll: true });
      let updatedShows = 0;
      let newEpisodes = 0;
      // A pull to refresh asks due and failed listing answers again (review: Astra F16).
      refreshFeedListings();

      try {
        const targets = podcasts.filter(syncsAsSubscription);
        for (let i = 0; i < targets.length; i += 6) {
          const batch = targets.slice(i, i + 6);
          const results = await Promise.allSettled(
            batch.map((p) => get().refreshPodcast(p.id, false))
          );
          for (const r of results) {
            if (r.status === 'fulfilled') {
              updatedShows++;
              newEpisodes += r.value.newCount;
            }
          }
        }
        recordLog(
          'info',
          'Refresh',
          `Refreshed ${updatedShows}/${targets.length} shows (${newEpisodes} new episodes).`
        );
        return { updatedShows, newEpisodes };
      } finally {
        set({ isRefreshingAll: false });
      }
    },

    savePodcastIndexCredentials: async (apiKey, apiSecret) => {
      const key = apiKey.trim();
      const secret = apiSecret.trim();
      await SecureSecrets.setPodcastIndexCredentials(key, secret);
      const configured = Boolean(key && secret) || Boolean(getEnvPodcastIndexCredentials());
      set({ podcastIndexConfigured: configured });
      recordLog(
        'info',
        'Directory',
        key && secret
          ? 'Saved Podcast Index API credentials to OS Keychain.'
          : 'Cleared Podcast Index API credentials.'
      );
    },

    clearPodcastIndexCredentials: async () => {
      await SecureSecrets.setPodcastIndexCredentials(undefined, undefined);
      set({ podcastIndexConfigured: Boolean(getEnvPodcastIndexCredentials()) });
      recordLog('info', 'Directory', 'Cleared Podcast Index API credentials.');
    },

    getPodcastIndexCredentials: async () => {
      const stored = await SecureSecrets.getPodcastIndexCredentials();
      return stored ?? getEnvPodcastIndexCredentials();
    },

    refreshPodcastArtwork: async (podcastId) => {
      const startPod = get().podcasts.find((p) => p.id === podcastId);
      if (!startPod || !syncsAsSubscription(startPod)) {
        return { updated: false, artworkUrl: '' };
      }

      const prevArt = startPod.artworkUrl?.trim() || '';
      try {
        await get().refreshPodcast(podcastId, true);
      } catch {
        // Still attempt directory artwork lookup even if RSS feed temporarily fails
      }

      let latest = get().podcasts.find((p) => p.id === podcastId);
      if (!latest) return { updated: false, artworkUrl: '' };

      let resolvedArt = latest.artworkUrl?.trim() || '';
      if (
        (!resolvedArt || resolvedArt === prevArt) &&
        !isPrivateFeedUrl(latest.feedUrl, latest.settings)
      ) {
        try {
          const creds = await get().getPodcastIndexCredentials();
          const fresh = await lookupFreshPodcastArtwork(latest.feedUrl, {
            titleHint: latest.title,
            podcastIndexCreds: creds,
            settings: latest.settings,
          });
          if (fresh) {
            resolvedArt = fresh;
          }
        } catch {
          // keep current artwork if directory lookup fails
        }
      }

      const now = Date.now();
      latest = get().podcasts.find((p) => p.id === podcastId);
      if (!latest) return { updated: false, artworkUrl: '' };

      const finalArt = resolvedArt || latest.artworkUrl;
      set((s) => ({
        podcasts: s.podcasts.map((p) =>
          p.id === podcastId ? { ...p, artworkUrl: finalArt, artworkUpdatedAt: now } : p
        ),
        artworkCacheEpoch: s.artworkCacheEpoch + 1,
      }));
      // Update-only: never re-inserts a show unsubscribed while artwork loaded.
      await PineDatabase.patchPodcastArtwork(podcastId, finalArt, now);
      recordLog('info', 'Artwork', `Refreshed artwork for "${latest.title}".`);
      return { updated: Boolean(finalArt && finalArt !== prevArt), artworkUrl: finalArt };
    },

    refreshAllArtwork: async () => {
      if (get().isRefreshingArtwork) return { refreshed: 0, updated: 0 };
      set({ isRefreshingArtwork: true });
      let refreshed = 0;
      let updated = 0;

      try {
        const targets = get().podcasts.filter(syncsAsSubscription);
        const creds = await get().getPodcastIndexCredentials();

        for (let i = 0; i < targets.length; i += 4) {
          const batch = targets.slice(i, i + 4);
          await Promise.allSettled(
            batch.map(async (pod) => {
              const prevArt = pod.artworkUrl?.trim() || '';
              try {
                await get().refreshPodcast(pod.id, true);
              } catch {
                // continue to directory fallback
              }

              const latest = get().podcasts.find((p) => p.id === pod.id);
              if (!latest) return;

              let nextArt = latest.artworkUrl?.trim() || '';
              if (
                (!nextArt || nextArt === prevArt) &&
                !isPrivateFeedUrl(latest.feedUrl, latest.settings)
              ) {
                try {
                  const fresh = await lookupFreshPodcastArtwork(latest.feedUrl, {
                    titleHint: latest.title,
                    podcastIndexCreds: creds,
                    settings: latest.settings,
                  });
                  if (fresh) nextArt = fresh;
                } catch {
                  // ignore
                }
              }

              const now = Date.now();
              const latestNow = get().podcasts.find((p) => p.id === pod.id);
              if (!latestNow) return;
              const finalArt = nextArt || latestNow.artworkUrl;
              set((s) => ({
                podcasts: s.podcasts.map((p) =>
                  p.id === pod.id ? { ...p, artworkUrl: finalArt, artworkUpdatedAt: now } : p
                ),
              }));
              await PineDatabase.patchPodcastArtwork(pod.id, finalArt, now);
              refreshed++;
              if (finalArt && finalArt !== prevArt) {
                updated++;
              }
            })
          );
        }

        set((s) => ({ artworkCacheEpoch: s.artworkCacheEpoch + 1 }));
        recordLog(
          'info',
          'Artwork',
          `Refreshed artwork for ${refreshed} show(s) (${updated} cover URL(s) updated).`
        );
        return { refreshed, updated };
      } finally {
        set({ isRefreshingArtwork: false });
      }
    },

    updatePodcastSettings: async (podcastId, patch, newPassword, options) => {
      if (!get().podcasts.some((p) => p.id === podcastId)) return;
      const hasPassword = newPassword === undefined ? undefined : await savePodcastPassword(podcastId, newPassword);

      // A refresh or an unsubscribe may have committed during the Keychain write.
      const live = get().podcasts.find((p) => p.id === podcastId);
      if (!live) {
        // The unsubscribe already cleared the Keychain; a password saved after it must go too.
        if (hasPassword) await SecureSecrets.deletePodcastPassword(podcastId).catch(() => {});
        return;
      }
      const updated = withPodcastSettingsPatch(live, patch, {
        hasPassword,
        revision: options?.remoteUpdatedAt ?? Date.now(),
      });
      // No await before the row write, so a later unsubscribe's delete is queued after it.
      set((s) => ({
        podcasts: s.podcasts.map((p) => (p.id === podcastId ? updated : p)),
      }));
      try {
        const changes = { ...patch, hasPassword };
        if (hasPassword === undefined) delete changes.hasPassword;
        await PineDatabase.patchPodcastSettings(podcastId, changes, updated.updatedAt!);
      } catch (err) {
        // Not saved: the record it replaced comes back, unless a newer edit replaced it.
        set((s) => ({ podcasts: s.podcasts.map((p) => (p === updated ? live : p)) }));
        throw err;
      }

      const currentEp = get().episodes.find(
        (e) => e.id === get().playback.currentEpisodeId
      );
      // A priority step changes no playback rule; reapplying would drop a session speed.
      if (currentEp && currentEp.podcastId === podcastId && !isPriorityOnlyPatch(patch)) {
        const rules = resolveEffectivePlaybackRules(
          updated,
          get().settings,
          get().playback.activeMediaType
        );
        // The listener's own choice also resets a session speed. A peer or backup sends every
        // setting, so there only a changed speed counts.
        const speedActuallyChanged =
          patch.playbackSpeed !== undefined &&
          (patch.playbackSpeed !== live.settings.playbackSpeed ||
            (!options?.fromRemote &&
              Math.abs(rules.playbackSpeed - get().playback.playbackSpeed) > 0.001));
        const appliedRate = speedActuallyChanged
          ? audioController.applyPlaybackRate(rules.playbackSpeed)
          : undefined;
        audioController.setVoiceBoost(rules.voiceBoost);
        audioController.setSmartSpeed(rules.smartSpeed);
        if (!rules.smartSpeed) {
          latestSmartSpeedTrimming = false;
        }
        audioController.updateLockScreenOptions(
          currentEp,
          updated,
          rules.skipForwardSeconds,
          rules.skipBackwardSeconds,
          {
            showLockScreenArtwork: get().settings.lockScreenArtwork,
            remoteMediaSkip: get().settings.remoteMediaSkip,
          }
        );
        if (appliedRate !== undefined || !rules.smartSpeed) {
          set((s) => ({
            playback: {
              ...s.playback,
              ...(appliedRate !== undefined ? { playbackSpeed: appliedRate } : {}),
              ...(!rules.smartSpeed ? { smartSpeedTrimming: false } : {}),
            },
          }));
        }
      }

      if (patch.smartSkipMode !== undefined || patch.smartSkip !== undefined) {
        syncSmartSkipPlaybackState(podcastId);
      }

      if (
        !options?.fromRemote &&
        (patch.episodesToKeep !== undefined || patch.autoDeletePlayed !== undefined)
      ) {
        get().runRetentionCleanupForPodcast(podcastId).catch(() => {});
      }

      // If user explicitly enabled auto-download for this show, immediately evaluate matching unplayed episodes
      if (!options?.fromRemote && patch.autoDownload && patch.autoDownload !== 'off') {
        const showEps = get().episodes.filter((e) => e.podcastId === podcastId);
        const autoIds = selectEpisodesForAutoDownload(
          updated,
          showEps,
          get().settings,
          undefined,
          { isInitialSubscribe: true }
        );
        for (const epId of autoIds) {
          get()
            .downloadEpisode(epId, { automatic: true })
            .catch(() => {});
        }
      }

      if (!options?.fromRemote) {
        schedulePearSnapshotPush();
      }
      scheduleCloudBackupSnapshot();
    },

    // A settings edit like any other, so Pear sync and backups carry it.
    setPodcastPriorityLevel: async (podcastId, level) => {
      await get().updatePodcastSettings(podcastId, { priority: priorityValueOf(level) });
      // A new level can reorder the playing list: Up Next follows Next at once (R1).
      commitRefreshedQueue();
    },

    markAllEpisodesPlayed: async (podcastId, played) => {
      const ids = get().episodes.filter((ep) => ep.podcastId === podcastId).map((ep) => ep.id);
      await get().batchMarkEpisodesPlayed(ids, played);
    },

    liveUnmark: () => {
      const { episodes, playback } = get();
      const ep = episodes.find(e => e.id === playback.currentEpisodeId);
      return ep && planUnmark(ep, !!currentInlineTransport());
    },

    batchMarkEpisodesPlayed: async (episodeIds, played) => {
      if (episodeIds.length === 0) return;
      // A bulk edit gives no place back: it ends any the check box took (`markedPlaces.ts`).
      markedPlaces.forgetAll(episodeIds);
      const targetSet = new Set(episodeIds);
      const now = Date.now();
      const isBacklogNow = (ep: Episode) =>
        isBacklogEpisode(ep, getBacklogIndex(get().podcasts, get().episodes));
      const live = played ? undefined : get().liveUnmark();
      const { changed } = applyBulkPlayedState(
        get().episodes,
        (ep) => targetSet.has(ep.id),
        played,
        now,
        isBacklogNow,
        live
      );
      const affectedPodcastIds = new Set(changed.map((e) => e.podcastId));

      if (changed.length === 0) return;
      const changedIds = new Set(changed.map((e) => e.id));
      if (!played && heldEnd && changedIds.has(heldEnd.episodeId)) heldEnd = null;

      const currentId = get().playback.currentEpisodeId;
      const current = changed.find((ep) => ep.id === currentId);
      if (current) noteListenerAction();
      if (!played && current) get().stopInlineVideoHere();
      const kept = !played && current ? unmarkCurrent(live) : undefined;
      if (!played && current && !kept) {
        await seekPlayer(0);
        set((s) => ({ playback: { ...s.playback, positionMs: 0 } }));
      }

      // Apply to the latest list: a download may have finished during the seek above.
      set((s) => ({
        episodes: applyBulkPlayedState(
          s.episodes,
          (ep) => changedIds.has(ep.id),
          played,
          now,
          isBacklogNow,
          live
        ).episodes,
      }));
      syncAppIconBadge();
      queuePlayedActions(changed, played);
      await PineDatabase.updateEpisodeUserStatesBatch(
        get().episodes.filter((e) => changedIds.has(e.id)), kept ? current?.id : undefined
      );
      if (played) {
        sweepAfterRelease();
        for (const podId of affectedPodcastIds) {
          await get().runRetentionCleanupForPodcast(podId);
        }
      }
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    batchSetEpisodesLocked: async (episodeIds, locked) => {
      if (episodeIds.length === 0) return;
      const targetSet = new Set(episodeIds);
      const now = Date.now();
      const changed: Episode[] = [];

      const nextEpisodes = get().episodes.map((ep) => {
        if (!targetSet.has(ep.id) || ep.isStarred === locked) return ep;
        const updated: Episode = { ...ep, isStarred: locked, updatedAt: now };
        changed.push(updated);
        return updated;
      });

      if (changed.length === 0) return;
      set({ episodes: nextEpisodes });
      await PineDatabase.updateEpisodeUserStatesBatch(changed);
      if (!locked) sweepAfterRelease();
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    batchDeleteEpisodeDownloads: async (episodeIds) => {
      if (episodeIds.length === 0) return 0;
      const targetSet = new Set(episodeIds);
      const currentId = get().playback.currentEpisodeId;
      const podcastsById = buildPodcastsMap(get().podcasts);

      const targets = get().episodes.filter(
        (ep) =>
          targetSet.has(ep.id) &&
          ep.downloadStatus === 'downloaded' &&
          !ep.isStarred &&
          ep.id !== currentId &&
          !podcastsById[ep.podcastId]?.isImportedMedia
      );

      if (targets.length === 0) return 0;

      for (const ep of targets) {
        deleteLocalMediaFile(ep.localFileUri);
      }

      const deletedIds = new Set(targets.map((e) => e.id));
      set((s) => ({
        episodes: s.episodes.map((e) =>
          deletedIds.has(e.id)
            ? {
                ...e,
                downloadStatus: 'not_downloaded',
                downloadProgress: 0,
                localFileUri: undefined,
                downloadedAt: undefined,
              }
            : e
        ),
      }));
      await PineDatabase.clearDownloadsBatch(Array.from(deletedIds));
      await get().sweepHiddenShows();
      return targets.length;
    },

    batchDownloadEpisodes: async (episodeIds, bypassWifiCheck = false) => {
      if (episodeIds.length === 0) return 0;
      const targetSet = new Set(episodeIds);
      const candidates = get().episodes.filter(
        (ep) =>
          targetSet.has(ep.id) &&
          ep.podcastId !== IMPORTED_MEDIA_PODCAST_ID &&
          (ep.downloadStatus === 'not_downloaded' || ep.downloadStatus === 'failed')
      );
      let queuedOrStarted = 0;
      for (const ep of candidates) {
        get()
          .downloadEpisode(ep.id, {
            bypassWifiCheck,
            automatic: false,
            queueIfBlocked: true,
          })
          .catch(() => {});
        queuedOrStarted++;
      }
      return queuedOrStarted;
    },

    cycleEpisodeListSize: async () => {
      const cur = get().settings.episodeListSize ?? 2;
      const next = ((cur + 1) % 4) as EpisodeListSize;
      await get().updateGlobalSettings({ episodeListSize: next });
      return next;
    },

    toggleEpisodePlayed: async (episodeId) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep) return;
      const isBacklog = isBacklogEpisode(ep, getBacklogIndex(get().podcasts, get().episodes));
      await get().setEpisodePlayed(episodeId, nextPlayedForToggle(ep, isBacklog), { fromCheckBox: true });
    },

    setEpisodePlayed: async (episodeId, played, options) => {
      const wasInline = get().playback.currentEpisodeId === episodeId && get().stopInlineVideoHere();
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep) return [];
      // A stream's state is saved after the seek below: not if the recovery key changed meanwhile.
      const epoch = walletEpoch.current();
      const podcast = get().podcasts.find((p) => p.id === ep.podcastId);
      const now = Date.now();
      const wasCurrent = get().playback.currentEpisodeId === episodeId;
      // Before the first await: a release or a new load meanwhile keeps the hold off (round 18).
      const markTicket = gpodderMarkHold.ticket(activePlaybackGen);
      const trigger = options?.trigger ?? 'manual';
      // The listener's own mark on the playing episode wins over a completion still running.
      if (wasCurrent && trigger === 'manual') noteListenerAction();
      const live = wasCurrent
        ? getLivePlaybackPosition(get().playback)
        : { positionMs: ep.positionMs, durationMs: 0 };
      // A stream takes the longest length known: the player's (a first play may know it only
      // there), the episode's, or the one saved on this device (an error status reports none).
      const isStream = isArchivePlaybackEpisode(ep);
      const knownDurationMs = isStream
        ? Math.max(ep.durationMs, live.durationMs, archiveProgress.knownDurationMs(ep.guid))
        : ep.durationMs;
      const known = { ...ep, durationMs: knownDurationMs };
      // A manual mark of the live episode knows the player's duration too (rounds 17, 18).
      const liveManualMark = played && wasCurrent && trigger === 'manual';
      const feedOnly = { recordDurationMs: knownDurationMs, reportDurationMs: knownDurationMs };
      const durations = liveManualMark ? liveMarkDurations(known, live) : feedOnly;
      // A completion ends at the longest known duration, so a replay starts at 0.
      const mark = playedMarkPosition({
        episode: { ...ep, durationMs: durations.recordDurationMs },
        livePositionMs: live.positionMs,
        liveDurationMs: live.durationMs,
        preservePosition: Boolean(options?.preservePositionMs),
        trigger,
      });
      const restored = checkBoxPlace(known, played, options?.fromCheckBox);
      const kept = !played && wasCurrent ? unmarkCurrent(planUnmark(known, wasInline)) : restored;
      const nextPosition = played ? mark.positionMs : kept?.positionMs ?? 0;

      if (!played && heldEnd?.episodeId === episodeId) heldEnd = null;
      if (!played && wasCurrent && !kept) {
        await seekPlayer(0);
        set((s) => ({ playback: { ...s.playback, positionMs: 0 } }));
      } else if (
        played &&
        options?.preservePositionMs &&
        get().playback.currentEpisodeId === episodeId
      ) {
        thresholdFiredForEpisodeId = episodeId;
      } else if (played && isStream && wasCurrent) {
        // Saved at its end: later saves (a tick, a pause, the background) must not save the
        // player's position over it (Skip Outro stops short; Mark Played may play on). With no
        // length known yet, nothing is held until a status reports one.
        heldEnd = { episodeId, endMs: knownDurationMs };
      }

      const updated: Episode = {
        ...ep,
        isPlayed: played,
        playedAt: played ? now : undefined,
        positionMs: nextPosition,
        durationMs: played ? mark.durationMs : kept?.durationMs ?? knownDurationMs,
        updatedAt: now,
      };
      set((s) => ({
        episodes: s.episodes.map((e) => (e.id === episodeId ? updated : e)),
      }));
      syncAppIconBadge();
      // Marked on purpose: an archive stream opened before its save could be read saves this as is.
      if (isArchivePlaybackEpisode(updated)) archiveProgress.confirm(updated.guid, epoch);
      // Queue before the write so a later pause can replace the kept point.
      const keptActions = kept ? queuePlayedActions([updated], false) : null;
      await persistEpisodePosition(
        updated,
        updated.positionMs,
        updated.durationMs,
        updated.isPlayed,
        updated.playedAt,
        epoch
      );

      // A manual Mark Played never counts as listened, so it never spends Notes credits.
      if (played && !options?.skipNotesCapture && isListenedForNotes(trigger)) {
        triggerPineNotesCapture(updated, podcast);
      }

      const reportMs = Math.max(updated.durationMs || 0, durations.reportDurationMs);
      const totalSec = Math.round(reportMs / 1000);
      const reportPosSec = played
        ? options?.preservePositionMs
          ? Math.round(nextPosition / 1000)
          : totalSec
        : 0;
      const queued = keptActions ? null : enqueueGPodderAction(
        podcast,
        updated,
        played ? 'play' : 'new',
        0,
        reportPosSec,
        totalSec
      );

      const isCurrent = get().playback.currentEpisodeId === episodeId;
      // The mark reported the live episode finished: its later play actions wait (round 16).
      const preservePosition = Boolean(options?.preservePositionMs);
      const markHold = { played, isLive: isCurrent, preservePosition, reportedTotalSec: totalSec };
      if (!played) releaseGPodderMark(episodeId);
      const holds = markHoldsPlayActions(markHold);
      gpodderMarkHold.commit(markTicket, { episodeId, generation: activePlaybackGen, holds });
      // Only a completion moves the player's position: a manual mark resumes where it paused.
      if (played && isCurrent && mark.movesLivePosition) {
        holdSavedEnd(episodeId, updated.positionMs, updated.durationMs);
      }
      // A failed cleanup must not fail the mark, or an episode end would stop before advancing.
      if (played && !options?.skipRetention) {
        const shield = isCurrent ? currentEpisodeShield(episodeId) : undefined;
        await runRetentionCleanupQuietly(ep.podcastId, shield);
        if (trigger === 'manual') sweepAfterRelease();
      }
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
      return keptActions ?? (queued ? [queued] : []);
    },

    dismissEpisode: async (episodeId) => {
      if (!get().episodes.some((e) => e.id === episodeId)) return;
      // One Undo at a time: an earlier swipe Delete is final as soon as another one starts.
      await finalizePendingDismiss();
      const { episodes: liveEpisodes, playback: livePlayback } = get();
      const ep = liveEpisodes.find((e) => e.id === episodeId);
      if (!ep) return;
      // The playing episode's row lags behind the player; Undo restores the live position.
      const snapshot = captureDismissSnapshot(ep, {
        livePositionMs:
          livePlayback.currentEpisodeId === episodeId
            ? getLivePlaybackPosition(livePlayback).positionMs
            : undefined,
        queueIds: livePlayback.queueEpisodeIds,
        syncOn: syncCarriesEpisodeStates(get().settings),
      });
      pendingDismissSnapshot = snapshot;
      if (get().playback.currentEpisodeId === episodeId) clearCurrentEpisode();
      // A dismissed episode must not play next or come back with the restored session, and a
      // playlist refresh must not pick it again.
      editQueue({ kind: 'remove', episodeId });
      if (
        ep.podcastId !== IMPORTED_MEDIA_PODCAST_ID &&
        (ep.downloadStatus === 'downloading' || ep.downloadStatus === 'queued')
      ) {
        get().cancelDownload(episodeId);
      }
      await get().setEpisodePlayed(episodeId, true, { skipNotesCapture: true });
      if (pendingDismissSnapshot !== snapshot) return;
      // The file is deleted only when the Undo window ends.
      const expiresAtMs = Date.now() + DISMISS_UNDO_WINDOW_MS;
      set({ pendingDismissUndo: { episodeId, title: ep.title, expiresAtMs } });
      pendingDismissTimer = setTimeout(() => {
        finalizePendingDismiss().catch(() => {});
      }, DISMISS_UNDO_WINDOW_MS);
    },

    undoDismissEpisode: async () => {
      const snapshot = pendingDismissSnapshot;
      if (!snapshot) return;
      clearPendingDismiss();
      const ep = get().episodes.find((e) => e.id === snapshot.episodeId);
      if (!ep) return;
      const restored = restoreDismissSnapshot(ep, snapshot, {
        nowMs: Date.now(),
        syncOn: syncCarriesEpisodeStates(get().settings),
      });
      recordQueueEdit({ kind: 'restore', episodeId: restored.id });
      set((s) => {
        const queue = s.playback.queueEpisodeIds;
        const requeue = snapshot.queueIndex >= 0 && !queue.includes(restored.id);
        return {
          episodes: s.episodes.map((e) => (e.id === restored.id ? restored : e)),
          playback: requeue
            ? {
                ...s.playback,
                queueEpisodeIds: reinsertQueueEpisode(queue, restored.id, snapshot.queueIndex),
              }
            : s.playback,
        };
      });
      scheduleSessionSave();
      syncAppIconBadge();
      // Writes the restored revision as it is; the position write would stamp a new one.
      await PineDatabase.updateEpisodeUserStatesBatch([restored]);
      if (!restored.isPlayed) {
        // Undo took the delete's played mark back, as Mark Unplayed does.
        releaseGPodderMark(restored.id);
        const podcast = get().podcasts.find((p) => p.id === restored.podcastId);
        const posSec = Math.round(restored.positionMs / 1000);
        const totalSec = Math.round((restored.durationMs || 0) / 1000);
        enqueueGPodderAction(podcast, restored, posSec > 0 ? 'play' : 'new', 0, posSec, totalSec);
      }
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    previewRetentionCleanup: ({ globalPatch, podcastId, podcastPatch }) => {
      const state = get();
      const settings = { ...state.settings, ...globalPatch };
      const podcasts = state.podcasts
        .filter((p) => !podcastId || p.id === podcastId)
        .map((p) =>
          p.id === podcastId && podcastPatch ? { ...p, settings: { ...p.settings, ...podcastPatch } } : p
        );
      return planRetentionCleanup(podcasts, settings, state.playback.currentEpisodeId);
    },

    toggleEpisodeStarred: async (episodeId) => {
      const ep = findEpisodeById(get().episodes, episodeId);
      if (!ep) return;
      const nextStarred = !ep.isStarred;
      set((s) => ({
        episodes: s.episodes.map((e) =>
          e.id === episodeId
            ? { ...e, isStarred: nextStarred, updatedAt: Date.now() }
            : e
        ),
      }));
      syncAppIconBadge();
      await PineDatabase.updateEpisodeStarred(episodeId, nextStarred);
      if (!nextStarred) sweepAfterRelease();
      if (nextStarred) {
        const latest = get();
        const updatedEp = findEpisodeById(latest.episodes, episodeId);
        const pod = updatedEp ? findPodcastById(latest.podcasts, updatedEp.podcastId) : undefined;
        if (
          updatedEp &&
          !updatedEp.isArchived &&
          !updatedEp.isPlayed &&
          updatedEp.downloadStatus === 'not_downloaded' &&
          Boolean(pod && syncsAsSubscription(pod))
        ) {
          const autoPlaylists = latest.playlists.filter(
            (pl) => pl.isSmart && pl.rules?.autoDownloadMatching
          );
          if (autoPlaylists.length > 0) {
            const nowMs = Date.now();
            const podcastsById = buildPodcastsMap(latest.podcasts);
            let backlog: ReturnType<typeof getBacklogIndex> | undefined;
            let shouldAutoDownload = false;
            for (const pl of autoPlaylists) {
              const rules = pl.rules ?? DEFAULT_SMART_RULES;
              if (rules.playStatus !== 'any' && backlog === undefined) {
                backlog = getBacklogIndex(podcastsById, latest.episodes);
              }
              if (!episodeMatchesSmartRules(updatedEp, rules, nowMs, backlog)) continue;
              if (!rules.maxEpisodes || rules.maxEpisodes <= 0) {
                shouldAutoDownload = true;
                break;
              }
              if (
                evaluatePlaylist(pl, latest.episodes, podcastsById, nowMs).some(
                  (e) => e.id === episodeId
                )
              ) {
                shouldAutoDownload = true;
                break;
              }
            }
            if (shouldAutoDownload) {
              get().downloadEpisode(episodeId, { automatic: true }).catch(() => {});
            }
          }
        }
      }
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    addBookmark: async (episodeId, positionMs, note) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep) return;
      const bm: EpisodeBookmark = {
        id: generateUid('bm'),
        episodeId,
        positionMs,
        note: note.trim() || 'Bookmark',
        createdAt: Date.now(),
      };
      const nextBookmarks = [...ep.bookmarks, bm].sort(
        (a, b) => a.positionMs - b.positionMs
      );
      set((s) => ({
        episodes: s.episodes.map((e) =>
          e.id === episodeId
            ? { ...e, bookmarks: nextBookmarks, updatedAt: Date.now() }
            : e
        ),
      }));
      await PineDatabase.updateEpisodeBookmarks(episodeId, nextBookmarks);
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    deleteBookmark: async (episodeId, bookmarkId) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep) return;
      const now = Date.now();
      const nextBookmarks = ep.bookmarks.filter((b) => b.id !== bookmarkId);
      const local = get().podcasts.some(p => p.id === ep.podcastId && !isSubscribedShow(p));
      const nextTombstones = local ? get().tombstones : {
        ...get().tombstones,
        deletedBookmarks: {
          ...get().tombstones.deletedBookmarks,
          [bookmarkId]: now,
        },
      };
      set((s) => ({
        episodes: s.episodes.map((e) =>
          e.id === episodeId
            ? { ...e, bookmarks: nextBookmarks, updatedAt: now }
            : e
        ),
        tombstones: nextTombstones,
      }));
      await PineDatabase.updateEpisodeBookmarks(episodeId, nextBookmarks);
      if (local) return sweepAfterRelease();
      await PineDatabase.saveSyncTombstones(get().tombstones);
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    loadChaptersForEpisode: loadChapters,

    downloadEpisode: async (episodeId, options = {}) => {
      const {
        bypassWifiCheck = false,
        automatic = false,
        queueIfBlocked = false,
        bypassQueueLimit = false,
        silentStreamCache = false,
      } = options;

      // If user explicitly requests a visible download for an episode already caching silently
      // while streaming, promote it cleanly into the visible Downloads queue without restarting!
      if (!silentStreamCache && get().silentStreamCacheById[episodeId]) {
        set((s) => {
          const nextSilent = { ...s.silentStreamCacheById };
          delete nextSilent[episodeId];
          return {
            silentStreamCacheById: nextSilent,
            episodes: s.episodes.map((e) =>
              e.id === episodeId ? { ...e, downloadedAutomatically: false } : e
            ),
          };
        });
        return;
      }

      if (pendingDownloadClaims.has(episodeId) || activeDownloadTokens.has(episodeId)) {
        return;
      }
      const epAtStart = get().episodes.find((e) => e.id === episodeId);
      if (
        !epAtStart ||
        epAtStart.downloadStatus === 'downloading' ||
        epAtStart.downloadStatus === 'downloaded'
      ) {
        return;
      }
      // Imported files are already local; a session-only archived copy has no row to keep a file.
      if (epAtStart.podcastId === IMPORTED_MEDIA_PODCAST_ID || isArchivePlaybackEpisode(epAtStart)) {
        return;
      }

      // Claim synchronously BEFORE any await (including network preflight) so cancelDownload() can abort cleanly!
      pendingDownloadClaims.add(episodeId);
      const token = downloadOpCounter++;
      activeDownloadTokens.set(episodeId, token);
      // "Download Anyway" on cellular must survive later Wi-Fi-only network events.
      if (bypassWifiCheck) wifiBypassEpisodeIds.add(episodeId);
      else wifiBypassEpisodeIds.delete(episodeId);

      const queueEpisode = async (logReason?: string) => {
        if (activeDownloadTokens.get(episodeId) !== token) return;
        const cur = get().episodes.find((e) => e.id === episodeId);
        if (!cur || cur.downloadStatus === 'downloaded' || cur.downloadStatus === 'downloading') {
          return;
        }
        if (cur.downloadStatus !== 'queued') {
          set((s) => ({
            episodes: s.episodes.map((e) =>
              e.id === episodeId
                ? {
                    ...e,
                    downloadStatus: 'queued',
                    downloadedAutomatically: automatic,
                    downloadError: undefined,
                  }
                : e
            ),
          }));
          await PineDatabase.updateEpisodeDownloadState({
            episodeId,
            downloadStatus: 'queued',
            downloadProgress: 0,
            downloadedAutomatically: automatic,
          });
        }
        if (logReason) {
          recordLog('info', 'Downloads', logReason);
        }
      };

      let transferStarted = false;
      try {
        // Respect paused queue for automatic / batch-queued downloads (unless explicitly bypassed for active stream)
        if (!bypassQueueLimit && (automatic || queueIfBlocked) && get().settings.downloadQueuePaused) {
          await queueEpisode(`Queued "${epAtStart.title}" while download queue is paused.`);
          return;
        }

        if (!bypassWifiCheck) {
          const net = await canDownloadOnCurrentNetwork(get().settings.wifiOnlyDownloads);
          if (activeDownloadTokens.get(episodeId) !== token) {
            return;
          }
          const block: NetworkBlockKind = net.allowed
            ? 'none'
            : net.offline
              ? 'offline'
              : 'wifi_only';
          if (get().networkBlockKind !== block) {
            set({ networkBlockKind: block });
          }
          if (!net.allowed) {
            if ((automatic || queueIfBlocked) && (net.wifiBlocked || net.offline)) {
              await queueEpisode(
                net.offline
                  ? `Queued "${epAtStart.title}" until internet reconnects.`
                  : `Queued "${epAtStart.title}" until Wi-Fi is available.`
              );
              return;
            }
            throw new Error(net.reason || 'Downloads restricted on current network.');
          }
        }

        // Re-check fresh episode state & cancellable token ownership after async network check
        const ep = get().episodes.find((e) => e.id === episodeId);
        if (
          !ep ||
          ep.downloadStatus === 'downloading' ||
          ep.downloadStatus === 'downloaded' ||
          activeDownloadTokens.get(episodeId) !== token
        ) {
          return;
        }

        // Always enforce concurrentDownloads limit cleanly unless explicitly bypassed for active stream caching
        if (!bypassQueueLimit) {
          const limit = Math.max(1, Math.min(3, get().settings.concurrentDownloads || 2));
          const silentMap = get().silentStreamCacheById;
          const activeCount = get().episodes.filter(
            (e) => e.downloadStatus === 'downloading' && !silentMap[e.id]
          ).length;
          if (activeCount >= limit) {
            await queueEpisode();
            return;
          }
        }

        // Mark 'downloading' synchronously BEFORE awaiting keychain
        transferStarted = true;

        const startedAtMs = Date.now();
        set((s) => ({
          episodes: s.episodes.map((e) =>
            e.id === episodeId
              ? {
                  ...e,
                  downloadStatus: 'downloading',
                  downloadProgress: 0,
                  downloadedAutomatically: automatic,
                  downloadError: undefined,
                }
              : e
          ),
          ...(silentStreamCache
            ? {
                silentStreamCacheById: {
                  ...s.silentStreamCacheById,
                  [episodeId]: true,
                },
              }
            : {
                downloadProgressById: { ...s.downloadProgressById, [episodeId]: 0 },
                downloadMetricsById: {
                  ...s.downloadMetricsById,
                  [episodeId]: {
                    progress: 0,
                    bytesWritten: 0,
                    totalBytes: ep.fileSizeBytes || 0,
                    startedAtMs,
                  },
                },
              }),
        }));

        // At the start, not the end: a listener who plays it as soon as it lands has its ads.
        askForEpisodeAdTimes(episodeId);

        // Persist 'queued' in SQLite for non-silent downloads so an abrupt OS kill mid-transfer resumes cleanly
        if (!silentStreamCache) {
          await PineDatabase.updateEpisodeDownloadState({
            episodeId,
            downloadStatus: 'queued',
            downloadProgress: 0,
            downloadedAutomatically: automatic,
          }).catch(() => {});
        }

        const podcast = get().podcasts.find((p) => p.id === ep.podcastId);
        const password = podcast?.settings.hasPassword
          ? await SecureSecrets.getPodcastPassword(podcast.id)
          : undefined;

        if (activeDownloadTokens.get(episodeId) !== token) {
          return;
        }

        // Release pre-flight claim now that activeDownloadTokens owns this episodeId
        pendingDownloadClaims.delete(episodeId);

        let outcome: Awaited<ReturnType<typeof downloadEpisodeMedia>>;
        try {
          let lastProgressPush = 0;
          const restored = await fetchRestoredCopyLink(ep);
          if (activeDownloadTokens.get(episodeId) !== token) return;
          const source = restored ? { ...ep, mediaUrl: requireArchiveLink(restored) } : ep;
          outcome = await downloadEpisodeMedia(source, podcast, password, {
            onProgress: (ratio, bytesWritten, totalBytes) => {
              if (activeDownloadTokens.get(episodeId) !== token) return;
              // Never emit downloadProgressById/downloadMetricsById churn for silent stream caches!
              if (get().silentStreamCacheById[episodeId]) return;
              // Suppress intermediate progress Zustand updates while backgrounded/inactive
              // (completion/failure still flushes immediately!).
              if (!isAppForegroundActive() && ratio < 1) return;
              const now = Date.now();
              if (now - lastProgressPush < 500 && ratio < 1) return;
              lastProgressPush = now;
              set((s) => ({
                downloadProgressById: { ...s.downloadProgressById, [episodeId]: ratio },
                downloadMetricsById: {
                  ...s.downloadMetricsById,
                  [episodeId]: {
                    progress: ratio,
                    bytesWritten,
                    totalBytes: totalBytes || ep.fileSizeBytes || 0,
                    startedAtMs,
                  },
                },
              }));
            },
            // Transfers that skip the store's limit (stream caches) also skip the manager's.
          }, { useSlot: !bypassQueueLimit });
        } catch (err) {
          if (activeDownloadTokens.get(episodeId) !== token) return;
          // The recovery key changed while its Archive link was asked for: a cancel, not a failure.
          if (err instanceof ArchiveKeyChangedError) {
            get().cancelDownload(episodeId);
            return;
          }
          const isStillSilent = Boolean(get().silentStreamCacheById[episodeId]);
          const message = err instanceof Error ? err.message : 'Download failed';
          set((s) => {
            const nextProg = { ...s.downloadProgressById };
            delete nextProg[episodeId];
            const nextMetrics = { ...s.downloadMetricsById };
            delete nextMetrics[episodeId];
            const nextSilent = { ...s.silentStreamCacheById };
            delete nextSilent[episodeId];
            return {
              downloadProgressById: nextProg,
              downloadMetricsById: nextMetrics,
              silentStreamCacheById: nextSilent,
              episodes: s.episodes.map((e) =>
                e.id === episodeId
                  ? {
                      ...e,
                      downloadStatus: isStillSilent ? 'not_downloaded' : 'failed',
                      downloadProgress: 0,
                      downloadError: isStillSilent ? undefined : message,
                    }
                  : e
              ),
            };
          });
          if (!isStillSilent) {
            await PineDatabase.updateEpisodeDownloadState({
              episodeId,
              downloadStatus: 'failed',
              downloadProgress: 0,
              downloadError: message,
            }).catch(() => {});
            recordLog('warn', 'Downloads', `Download failed for "${ep.title}": ${message}`);
            throw err;
          }
          return;
        }

        // Token check prevents late promise resolution from overwriting cancel/delete/unsubscribe!
        if (activeDownloadTokens.get(episodeId) !== token) {
          if (outcome.localFileUri) deleteLocalMediaFile(outcome.localFileUri);
          return;
        }

        // Unexpected OS-level cancellation while token is still current: re-queue cleanly (or revert if silent cache).
        // Same when the enclosure changed mid-transfer: never commit old media under the new URL.
        const mediaStillCurrent = shouldCommitDownload(
          ep,
          get().episodes.find((e) => e.id === episodeId)
        );
        if (outcome.cancelled || !mediaStillCurrent) {
          if (outcome.localFileUri) deleteLocalMediaFile(outcome.localFileUri);
          const isStillSilent = Boolean(get().silentStreamCacheById[episodeId]);
          set((s) => {
            const nextProg = { ...s.downloadProgressById };
            delete nextProg[episodeId];
            const nextMetrics = { ...s.downloadMetricsById };
            delete nextMetrics[episodeId];
            const nextSilent = { ...s.silentStreamCacheById };
            delete nextSilent[episodeId];
            return {
              downloadProgressById: nextProg,
              downloadMetricsById: nextMetrics,
              silentStreamCacheById: nextSilent,
              episodes: s.episodes.map((e) =>
                e.id === episodeId
                  ? {
                      ...e,
                      downloadStatus: isStillSilent ? 'not_downloaded' : 'queued',
                      downloadProgress: 0,
                    }
                  : e
              ),
            };
          });
          if (!isStillSilent) {
            await PineDatabase.updateEpisodeDownloadState({
              episodeId,
              downloadStatus: 'queued',
              downloadProgress: 0,
              downloadedAutomatically: automatic,
            }).catch(() => {});
          }
          return;
        }

        // Transfer succeeded — commit cleanly without letting post-download DB/retention errors mark it 'failed'!
        const downloadedAt = Date.now();
        const promotedToManual =
          silentStreamCache && !get().silentStreamCacheById[episodeId];
        const finalAutomatic = promotedToManual ? false : automatic;
        set((s) => {
          const hasProg = episodeId in s.downloadProgressById;
          const hasMetrics = episodeId in s.downloadMetricsById;
          const hasSilent = episodeId in s.silentStreamCacheById;
          const nextProg = hasProg ? { ...s.downloadProgressById } : s.downloadProgressById;
          if (hasProg) delete nextProg[episodeId];
          const nextMetrics = hasMetrics ? { ...s.downloadMetricsById } : s.downloadMetricsById;
          if (hasMetrics) delete nextMetrics[episodeId];
          const nextSilent = hasSilent ? { ...s.silentStreamCacheById } : s.silentStreamCacheById;
          if (hasSilent) delete nextSilent[episodeId];
          return {
            ...(hasProg ? { downloadProgressById: nextProg } : {}),
            ...(hasMetrics ? { downloadMetricsById: nextMetrics } : {}),
            ...(hasSilent ? { silentStreamCacheById: nextSilent } : {}),
            episodes: s.episodes.map((e) =>
              e.id === episodeId
                ? {
                    ...e,
                    downloadStatus: 'downloaded',
                    downloadProgress: 1,
                    downloadedAutomatically: finalAutomatic,
                    localFileUri: outcome.localFileUri,
                    fileSizeBytes: outcome.fileSizeBytes || e.fileSizeBytes,
                    downloadedAt,
                    downloadError: undefined,
                  }
                : e
            ),
          };
        });

        // If this episode is currently streaming remotely, mark it ready to seamlessly switch
        // to the local file on the next natural boundary (`pause -> play` or `seekToMs`).
        if (
          get().playback.currentEpisodeId === episodeId &&
          !isActiveSourceLocal() &&
          !get().playback.usingAlternateMedia &&
          outcome.localFileUri &&
          localFileExists(outcome.localFileUri)
        ) {
          pendingLocalSwitchEpisodeId = episodeId;
        }

        try {
          await PineDatabase.updateEpisodeDownloadState({
            episodeId,
            downloadStatus: 'downloaded',
            downloadProgress: 1,
            localFileUri: outcome.localFileUri,
            fileSizeBytes: outcome.fileSizeBytes,
            downloadedAt,
            downloadedAutomatically: finalAutomatic,
          });
        } catch (dbErr) {
          recordLog(
            'warn',
            'Downloads',
            `DB update warning after download "${ep.title}": ${dbErr instanceof Error ? dbErr.message : String(dbErr)}`
          );
        }

        const latestEp = get().episodes.find((e) => e.id === episodeId);
        if (latestEp) {
          if (latestEp.downloadStatus === 'downloaded' && latestEp.localFileUri === outcome.localFileUri) {
            get().loadChaptersForEpisode(episodeId).catch(() => {});
          }
          enqueueGPodderAction(podcast, latestEp, 'download');
          const dlRules = resolveEffectivePlaybackRules(
            podcast,
            get().settings,
            latestEp.mediaType
          );
          usePineNotesStore
            .getState()
            .onEpisodeDownloaded({
              ...buildCaptureInputFromStoreEpisode(latestEp, podcast),
              localFilePath: outcome.localFileUri,
              skipAdLookup: dlRules.smartSkipMode === 'off',
            })
            .catch(() => {});
          usePineNotesStore
            .getState()
            .maybeAutoArchiveEpisode({
              ...buildCaptureInputFromStoreEpisode(latestEp, podcast),
              localFilePath: outcome.localFileUri,
            })
            .catch(() => {});
        }
        recordLog('info', 'Downloads', `Downloaded "${ep.title}".`);
        if (podcast) {
          get().runRetentionCleanupForPodcast(podcast.id).catch(() => {});
        }
      } finally {
        if (activeDownloadTokens.get(episodeId) === token) {
          pendingDownloadClaims.delete(episodeId);
          activeDownloadTokens.delete(episodeId);
          wifiBypassEpisodeIds.delete(episodeId);
          if (get().silentStreamCacheById[episodeId]) {
            set((s) => {
              const nextSilent = { ...s.silentStreamCacheById };
              delete nextSilent[episodeId];
              return { silentStreamCacheById: nextSilent };
            });
          }
          // Automatically pump the next queued episode as soon as a real transfer slot frees up
          if (transferStarted && !silentStreamCache) {
            setTimeout(() => {
              get().drainQueuedDownloads().catch(() => {});
            }, 50);
          }
        }
      }
    },

    drainQueuedDownloads: async () => {
      if (drainingQueueInFlight) {
        pendingDrainRequested = true;
        return;
      }
      drainingQueueInFlight = true;
      try {
        do {
          pendingDrainRequested = false;
          const settings = get().settings;
          if (settings.downloadQueuePaused) return;

          const net = await canDownloadOnCurrentNetwork(settings.wifiOnlyDownloads);
          const block: NetworkBlockKind = net.allowed
            ? 'none'
            : net.offline
              ? 'offline'
              : 'wifi_only';
          if (get().networkBlockKind !== block) {
            set({ networkBlockKind: block });
          }
          if (!net.allowed) return;

          const latest = get();
          if (latest.settings.downloadQueuePaused) return;

          const limit = Math.max(1, Math.min(3, latest.settings.concurrentDownloads || 2));
          const activeCount = latest.episodes.filter(
            (e) =>
              e.downloadStatus === 'downloading' && !latest.silentStreamCacheById[e.id]
          ).length;
          const availableSlots = Math.max(0, limit - activeCount);
          if (availableSlots === 0) return;

          const queued = latest.episodes
            .filter(
              (e) =>
                e.downloadStatus === 'queued' &&
                !activeDownloadTokens.has(e.id) &&
                !pendingDownloadClaims.has(e.id)
            )
            .slice(0, availableSlots);

          for (const ep of queued) {
            get()
              .downloadEpisode(ep.id, {
                automatic: Boolean(ep.downloadedAutomatically),
                queueIfBlocked: true,
              })
              .catch(() => {});
          }
        } while (pendingDrainRequested);
      } finally {
        drainingQueueInFlight = false;
      }
    },

    toggleDownloadQueuePaused: async () => {
      const nextPaused = !get().settings.downloadQueuePaused;
      if (nextPaused) {
        await get().updateGlobalSettings({ downloadQueuePaused: true });
        await pauseActiveDownloadsBackToQueue();
      } else {
        await get().updateGlobalSettings({ downloadQueuePaused: false });
      }
    },

    cancelDownload: (episodeId) => {
      pendingDownloadClaims.delete(episodeId);
      activeDownloadTokens.delete(episodeId);
      cancelEpisodeDownload(episodeId);
      set((s) => {
        const nextProg = { ...s.downloadProgressById };
        delete nextProg[episodeId];
        const nextMetrics = { ...s.downloadMetricsById };
        delete nextMetrics[episodeId];
        const nextSilent = { ...s.silentStreamCacheById };
        delete nextSilent[episodeId];
        return {
          downloadProgressById: nextProg,
          downloadMetricsById: nextMetrics,
          silentStreamCacheById: nextSilent,
          episodes: s.episodes.map((e) =>
            e.id === episodeId
              ? {
                  ...e,
                  downloadStatus: 'not_downloaded',
                  downloadProgress: 0,
                  downloadError: undefined,
                }
              : e
          ),
        };
      });
      PineDatabase.updateEpisodeDownloadState({
        episodeId,
        downloadStatus: 'not_downloaded',
        downloadProgress: 0,
      }).catch(() => {});
      sweepAfterRelease();
      setTimeout(() => {
        get().drainQueuedDownloads().catch(() => {});
      }, 50);
    },

    deleteDownload: async (episodeId) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep) return;
      if (get().playback.currentEpisodeId === episodeId) {
        throw new Error(
          'Cannot delete the currently playing episode. Switch to another episode first.'
        );
      }
      // Protect imported local media from destructive deleteDownload (use deleteImportedEpisode explicitly!)
      if (ep.podcastId === IMPORTED_MEDIA_PODCAST_ID) {
        throw new Error(
          'Imported local media has no remote stream. Use "Delete Imported File" to permanently remove it.'
        );
      }

      const podcast = get().podcasts.find((p) => p.id === ep.podcastId);
      pendingDownloadClaims.delete(episodeId);
      activeDownloadTokens.delete(episodeId);
      cancelEpisodeDownload(episodeId);
      deleteLocalMediaFile(ep.localFileUri);

      set((s) => {
        const nextProg = { ...s.downloadProgressById };
        delete nextProg[episodeId];
        const nextMetrics = { ...s.downloadMetricsById };
        delete nextMetrics[episodeId];
        return {
          downloadProgressById: nextProg,
          downloadMetricsById: nextMetrics,
          episodes: s.episodes.map((e) =>
            e.id === episodeId
              ? {
                  ...e,
                  downloadStatus: 'not_downloaded',
                  downloadProgress: 0,
                  downloadedAutomatically: false,
                  localFileUri: undefined,
                  downloadedAt: undefined,
                  downloadError: undefined,
                }
              : e
          ),
        };
      });

      await PineDatabase.updateEpisodeDownloadState({
        episodeId,
        downloadStatus: 'not_downloaded',
        downloadProgress: 0,
        downloadedAutomatically: false,
      });
      enqueueGPodderAction(podcast, ep, 'delete');
      await get().sweepHiddenShows();
      setTimeout(() => {
        get().drainQueuedDownloads().catch(() => {});
      }, 50);
    },

    deleteImportedEpisode: async (episodeId) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep || ep.podcastId !== IMPORTED_MEDIA_PODCAST_ID) return;
      if (get().playback.currentEpisodeId === episodeId) clearCurrentEpisode();
      deleteLocalMediaFile(ep.localFileUri);
      await PineDatabase.deleteEpisode(episodeId);
      // A dead id must not linger in manual playlists, sync snapshots or backups.
      let changedPlaylistIds: string[] = [];
      set((s) => {
        const playlistEdit = removeEpisodeFromPlaylists(s.playlists, episodeId, Date.now());
        changedPlaylistIds = playlistEdit.changed.map((pl) => pl.id);
        return {
          episodes: s.episodes.filter((e) => e.id !== episodeId),
          playlists: playlistEdit.playlists,
          playback: {
            ...s.playback,
            queueEpisodeIds: s.playback.queueEpisodeIds.filter((id) => id !== episodeId),
          },
        };
      });
      scheduleSessionSave();
      // Write each playlist as it is at write time: a concurrent delete may have edited it
      // since, and an older copy would bring that episode id back into SQLite.
      for (const playlistId of changedPlaylistIds) {
        const current = get().playlists.find((p) => p.id === playlistId);
        if (current) await PineDatabase.upsertPlaylist(current).catch(() => {});
      }
      if (changedPlaylistIds.length > 0) {
        schedulePearSnapshotPush();
        scheduleCloudBackupSnapshot();
      }
    },

    deleteAllPlayedDownloads: async () => {
      const { episodes, playback } = get();
      const targets = episodes.filter(
        (e) =>
          e.downloadStatus === 'downloaded' &&
          e.isPlayed &&
          !e.isStarred &&
          e.id !== playback.currentEpisodeId &&
          e.podcastId !== IMPORTED_MEDIA_PODCAST_ID
      );
      if (targets.length === 0) return 0;

      for (const ep of targets) {
        deleteLocalMediaFile(ep.localFileUri);
      }
      const idSet = new Set(targets.map((t) => t.id));
      set((s) => ({
        episodes: s.episodes.map((e) =>
          idSet.has(e.id)
            ? {
                ...e,
                downloadStatus: 'not_downloaded',
                downloadProgress: 0,
                downloadedAutomatically: false,
                localFileUri: undefined,
                downloadedAt: undefined,
              }
            : e
        ),
      }));
      await PineDatabase.clearDownloadsBatch(targets.map((t) => t.id));
      await get().sweepHiddenShows();
      return targets.length;
    },

    deleteAllDownloads: async () => {
      const { episodes, playback } = get();
      const targets = episodes.filter(
        (e) =>
          e.downloadStatus === 'downloaded' &&
          !e.isStarred &&
          e.id !== playback.currentEpisodeId &&
          e.podcastId !== IMPORTED_MEDIA_PODCAST_ID
      );
      if (targets.length === 0) return 0;

      for (const ep of targets) {
        deleteLocalMediaFile(ep.localFileUri);
      }
      const idSet = new Set(targets.map((t) => t.id));
      set((s) => ({
        episodes: s.episodes.map((e) =>
          idSet.has(e.id)
            ? {
                ...e,
                downloadStatus: 'not_downloaded',
                downloadProgress: 0,
                downloadedAutomatically: false,
                localFileUri: undefined,
                downloadedAt: undefined,
              }
            : e
        ),
      }));
      await PineDatabase.clearDownloadsBatch(targets.map((t) => t.id));
      await get().sweepHiddenShows();
      return targets.length;
    },

    deleteDownloadsForPodcast: async (podcastId) => {
      if (podcastId === IMPORTED_MEDIA_PODCAST_ID) {
        return { deletedCount: 0, skippedCurrent: false };
      }
      const { episodes, playback } = get();
      const matching = episodes.filter(
        (e) =>
          e.podcastId === podcastId &&
          (e.downloadStatus === 'downloaded' || Boolean(e.localFileUri))
      );
      const skippedCurrent = matching.some((e) => e.id === playback.currentEpisodeId);
      const targets = matching.filter(
        (e) => e.id !== playback.currentEpisodeId && !e.isStarred
      );
      if (targets.length === 0) {
        return { deletedCount: 0, skippedCurrent };
      }

      const idSet = new Set(targets.map((t) => t.id));
      for (const ep of targets) {
        pendingDownloadClaims.delete(ep.id);
        activeDownloadTokens.delete(ep.id);
        cancelEpisodeDownload(ep.id);
        deleteLocalMediaFile(ep.localFileUri);
      }

      set((s) => {
        const nextProg = { ...s.downloadProgressById };
        const nextMetrics = { ...s.downloadMetricsById };
        for (const id of idSet) {
          delete nextProg[id];
          delete nextMetrics[id];
        }
        return {
          downloadProgressById: nextProg,
          downloadMetricsById: nextMetrics,
          episodes: s.episodes.map((e) =>
            idSet.has(e.id)
              ? {
                  ...e,
                  downloadStatus: 'not_downloaded',
                  downloadProgress: 0,
                  downloadedAutomatically: false,
                  localFileUri: undefined,
                  downloadedAt: undefined,
                  downloadError: undefined,
                }
              : e
          ),
        };
      });

      await PineDatabase.clearDownloadsBatch(targets.map((t) => t.id));
      await get().sweepHiddenShows();
      setTimeout(() => {
        get().drainQueuedDownloads().catch(() => {});
      }, 50);
      return { deletedCount: targets.length, skippedCurrent };
    },

    runRetentionCleanupForPodcast: async (podcastId, shield) => {
      const state = get();
      const podcast = findPodcastById(state.podcasts, podcastId);
      if (!podcast || podcast.isImportedMedia) return 0;
      const shieldIds = retentionShieldIds(shield, playbackShield());
      const idsToDelete = planRetentionCleanup([podcast], state.settings, shieldIds[0] ?? null)
        .filter((id) => !shieldIds.includes(id));
      if (idsToDelete.length === 0) return 0;

      const idSet = new Set(idsToDelete);
      for (let i = 0; i < idsToDelete.length; i++) {
        const ep = findEpisodeById(state.episodes, idsToDelete[i]);
        if (ep) {
          deleteLocalMediaFile(ep.localFileUri);
        }
      }
      set((s) => ({
        episodes: s.episodes.map((e) =>
          idSet.has(e.id)
            ? {
                ...e,
                downloadStatus: 'not_downloaded',
                downloadProgress: 0,
                downloadedAutomatically: false,
                localFileUri: undefined,
                downloadedAt: undefined,
              }
            : e
        ),
      }));
      await PineDatabase.clearDownloadsBatch(idsToDelete);
      await get().sweepHiddenShows();
      recordLog(
        'info',
        'Retention',
        `Cleaned up ${idsToDelete.length} downloaded episode(s) for "${podcast.title}".`
      );
      return idsToDelete.length;
    },

    runRetentionCleanupAll: async () => {
      const state = get();
      const eligiblePodcasts = state.podcasts.filter((p) => !p.isImportedMedia);
      if (eligiblePodcasts.length === 0) return 0;
      const shieldIds = retentionShieldIds(undefined, playbackShield());
      const idsToDelete = planRetentionCleanup(
        eligiblePodcasts,
        state.settings,
        shieldIds[0] ?? null
      ).filter((id) => !shieldIds.includes(id));
      if (idsToDelete.length === 0) return 0;

      const idSet = new Set(idsToDelete);
      const touchedPodcastIds = new Set<string>();
      for (let i = 0; i < idsToDelete.length; i++) {
        const ep = findEpisodeById(state.episodes, idsToDelete[i]);
        if (ep) {
          touchedPodcastIds.add(ep.podcastId);
          deleteLocalMediaFile(ep.localFileUri);
        }
      }
      set((s) => ({
        episodes: s.episodes.map((e) =>
          idSet.has(e.id)
            ? {
                ...e,
                downloadStatus: 'not_downloaded',
                downloadProgress: 0,
                downloadedAutomatically: false,
                localFileUri: undefined,
                downloadedAt: undefined,
              }
            : e
        ),
      }));
      await PineDatabase.clearDownloadsBatch(idsToDelete);
      await get().sweepHiddenShows();
      recordLog(
        'info',
        'Retention',
        `Cleaned up ${idsToDelete.length} downloaded episode(s) across ${touchedPodcastIds.size} podcast(s).`
      );
      return idsToDelete.length;
    },

    importLocalMediaFile: async ({ uri, name, mimeType, size }) => {
      const now = Date.now();
      let container = get().podcasts.find((p) => p.id === IMPORTED_MEDIA_PODCAST_ID);
      if (!container) {
        container = {
          id: IMPORTED_MEDIA_PODCAST_ID,
          feedUrl: IMPORTED_MEDIA_FEED_URL,
          title: 'Imported Media',
          author: 'Local Audio & Video Files',
          description:
            'Standalone audio and video files imported into Spruce.',
          artworkUrl: '',
          categories: ['Imported'],
          explicit: false,
          isImportedMedia: true,
          lastRefreshedAt: now,
          subscribedAt: now,
          settings: { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'off' },
        };
        await PineDatabase.upsertPodcast(container);
        // Two overlapping imports both reach this point; only the first container is kept.
        set((s) => ({ podcasts: appendPodcastOnce(s.podcasts, container!) }));
      }

      const epId = generateUid('imp');
      const copied = await copyImportedMediaFile(uri, name, epId);
      const lowerName = name.toLowerCase();
      const lowerMime = (mimeType ?? '').toLowerCase();
      const isVideo =
        lowerMime.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv)$/.test(lowerName);
      const mediaType: MediaType = isVideo ? 'video' : 'audio';

      const cleanTitle = name.replace(/\.[^.]+$/, '');
      const episode: Episode = {
        id: epId,
        podcastId: IMPORTED_MEDIA_PODCAST_ID,
        guid: epId,
        title: cleanTitle || 'Imported Episode',
        description: `Imported local ${mediaType} file (${name}).`,
        pubDate: now,
        durationMs: 0,
        positionMs: 0,
        mediaUrl: copied.localFileUri,
        mediaType,
        mimeType: mimeType || (isVideo ? 'video/mp4' : 'audio/mpeg'),
        fileSizeBytes: copied.fileSizeBytes || size || 0,
        isPlayed: false,
        isStarred: false,
        downloadStatus: 'downloaded',
        downloadProgress: 1,
        downloadedAutomatically: false,
        localFileUri: copied.localFileUri,
        downloadedAt: now,
        chapters: [],
        bookmarks: [],
        addedAt: now,
      };

      await PineDatabase.upsertEpisode(episode).catch(discardImportedFile(copied.localFileUri));
      set((s) => ({ episodes: [episode, ...s.episodes] }));
      get().loadChaptersForEpisode(episode.id).catch(() => {});
      syncAppIconBadge();
      recordLog('info', 'Import', `Imported local media file "${name}".`);
      return episode;
    },

    importMediaFromUrl: async ({ url, title, onProgress }) => {
      const now = Date.now();
      const epId = generateUid('impurl');
      const downloaded = await downloadDirectMediaToLibrary({
        rawUrl: url,
        customTitle: title,
        episodeId: epId,
        onProgress,
      });

      let container = get().podcasts.find((p) => p.id === IMPORTED_MEDIA_PODCAST_ID);
      if (!container) {
        container = {
          id: IMPORTED_MEDIA_PODCAST_ID,
          feedUrl: IMPORTED_MEDIA_FEED_URL,
          title: 'Imported Media',
          author: 'Local & Direct URL Media',
          description:
            'Standalone audio and video files imported into Spruce from local storage or direct URLs.',
          artworkUrl: '',
          categories: ['Imported'],
          explicit: false,
          isImportedMedia: true,
          lastRefreshedAt: now,
          subscribedAt: now,
          settings: { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'off' },
        };
        await PineDatabase.upsertPodcast(container).catch(discardImportedFile(downloaded.localFileUri));
        set((s) => ({
          podcasts: s.podcasts.some((p) => p.id === IMPORTED_MEDIA_PODCAST_ID)
            ? s.podcasts
            : [...s.podcasts, container!],
        }));
      }

      const episode: Episode = {
        id: epId,
        podcastId: IMPORTED_MEDIA_PODCAST_ID,
        guid: epId,
        title: downloaded.title,
        description: `Imported ${downloaded.mediaType} from ${downloaded.normalizedUrl}`,
        pubDate: now,
        durationMs: 0,
        positionMs: 0,
        mediaUrl: downloaded.normalizedUrl,
        mediaType: downloaded.mediaType,
        mimeType: downloaded.mimeType,
        fileSizeBytes: downloaded.fileSizeBytes,
        isPlayed: false,
        isStarred: false,
        downloadStatus: 'downloaded',
        downloadProgress: 1,
        downloadedAutomatically: false,
        localFileUri: downloaded.localFileUri,
        downloadedAt: now,
        chapters: [],
        bookmarks: [],
        addedAt: now,
      };

      await PineDatabase.upsertEpisode(episode).catch(discardImportedFile(downloaded.localFileUri));
      set((s) => ({ episodes: [episode, ...s.episodes] }));
      get().loadChaptersForEpisode(episode.id).catch(() => {});
      syncAppIconBadge();
      scheduleCloudBackupSnapshot();
      recordLog('info', 'Import', `Imported media from URL "${downloaded.title}".`);
      return episode;
    },

    createPlaylist: async (input) => {
      const now = Date.now();
      const maxOrder = get().playlists.reduce(
        (m, p) => Math.max(m, p.displayOrder),
        -1
      );
      const playlist: Playlist = {
        ...input,
        id: generateUid('pl'),
        displayOrder: maxOrder + 1,
        rules: input.isSmart ? input.rules ?? { ...DEFAULT_SMART_RULES } : undefined,
        manualEpisodeIds: input.manualEpisodeIds ?? [],
        createdAt: now,
        updatedAt: now,
      };
      await PineDatabase.upsertPlaylist(playlist);
      set((s) => ({ playlists: [...s.playlists, playlist] }));
      if (playlist.isSmart && playlist.rules?.autoDownloadMatching) {
        const autoIds = selectSmartPlaylistAutoDownloadIds(
          [playlist],
          get().episodes,
          buildPodcastsMap(get().podcasts)
        ).slice(0, 10);
        for (const epId of autoIds) {
          get().downloadEpisode(epId, { automatic: true }).catch(() => {});
        }
      }
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
      return playlist;
    },

    updatePlaylist: async (playlistId, patch) => {
      const live = get().playlists.find((p) => p.id === playlistId);
      if (!live) return;
      // Installed before the row write, so an edit or a Pear merge that starts meanwhile
      // builds on this one instead of on the record this edit replaces.
      const updated = withPlaylistPatch(live, patch, Date.now());
      set((s) => ({
        playlists: s.playlists.map((p) => (p.id === playlistId ? updated : p)),
      }));
      try {
        await PineDatabase.upsertPlaylist(updated);
      } catch (err) {
        // Not saved: the record it replaced comes back, unless a newer edit replaced it.
        set((s) => ({ playlists: s.playlists.map((p) => (p === updated ? live : p)) }));
        throw err;
      }
      if (patch.manualEpisodeIds || patch.isSmart) sweepAfterRelease();
      // A new order of the playing playlist, such as Unplayed Order, shows in Up Next now (Q2).
      if (updated.sortOrder !== live.sortOrder && playlistId === get().playback.activePlaylistId) {
        commitRefreshedQueue();
      }
      if (
        updated.isSmart &&
        updated.rules?.autoDownloadMatching &&
        (patch.isSmart !== undefined || patch.rules !== undefined)
      ) {
        const autoIds = selectSmartPlaylistAutoDownloadIds(
          [updated],
          get().episodes,
          buildPodcastsMap(get().podcasts)
        ).slice(0, 10);
        for (const epId of autoIds) {
          get().downloadEpisode(epId, { automatic: true }).catch(() => {});
        }
      }
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    deletePlaylist: async (playlistId) => {
      const target = get().playlists.find((p) => p.id === playlistId);
      if (!target || target.isBuiltIn) return;
      await PineDatabase.deletePlaylist(playlistId);
      const nextTombstones = {
        ...get().tombstones,
        deletedPlaylists: {
          ...get().tombstones.deletedPlaylists,
          [playlistId]: Date.now(),
        },
      };
      set((s) => ({
        playlists: s.playlists.filter((p) => p.id !== playlistId),
        tombstones: nextTombstones,
      }));
      await PineDatabase.saveSyncTombstones(get().tombstones);
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot(true);
      sweepAfterRelease();
    },

    reorderPlaylists: async (orderedIds) => {
      // Only moved playlists get a new revision, so peers' edits to the others survive.
      const { playlists, changed } = reorderPlaylistsByIds(get().playlists, orderedIds, Date.now());
      if (changed.length === 0) return;
      set({ playlists });
      for (const pl of changed) {
        await PineDatabase.upsertPlaylist(pl);
      }
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    addEpisodeToManualPlaylist: async (playlistId, episodeId) => {
      const pl = get().playlists.find((p) => p.id === playlistId);
      if (!pl || pl.isSmart) return;
      if (pl.manualEpisodeIds.includes(episodeId)) return;
      const episode = get().episodes.find((e) => e.id === episodeId);
      // A session-only archive stream has no saved row, so a playlist could not keep it.
      if (!episode || isArchivePlaybackEpisode(episode)) return;
      await get().updatePlaylist(playlistId, {
        manualEpisodeIds: [...pl.manualEpisodeIds, episodeId],
      });
    },

    removeEpisodeFromManualPlaylist: async (playlistId, episodeId) => {
      const pl = get().playlists.find((p) => p.id === playlistId);
      if (!pl || pl.isSmart) return;
      await get().updatePlaylist(playlistId, {
        manualEpisodeIds: pl.manualEpisodeIds.filter((id) => id !== episodeId),
      });
    },

    moveEpisodeInManualPlaylistById: async (playlistId, episodeId, direction) => {
      const pl = get().playlists.find((p) => p.id === playlistId);
      if (!pl || pl.isSmart) return;
      const next = [...pl.manualEpisodeIds];
      const fromIndex = next.indexOf(episodeId);
      const visible = visibleEpisodeIds(get().podcasts, get().episodes);
      if (fromIndex < 0 || !visible.has(episodeId)) return;
      let toIndex = fromIndex + direction;
      while (toIndex >= 0 && toIndex < next.length && !visible.has(next[toIndex])) toIndex += direction;
      if (toIndex < 0 || toIndex >= next.length) return;
      [next[fromIndex], next[toIndex]] = [next[toIndex], next[fromIndex]];
      await get().updatePlaylist(playlistId, {
        manualEpisodeIds: next,
        sortOrder: 'manual',
      });
    },

    playEpisode: async (episodeId, options) => {
      get().stopInlineVideoHere(); // the outgoing episode keeps the inline video's place
      const state = get();
      const episode = state.episodes.find((e) => e.id === episodeId);
      // Gone from the library: no request is claimed, so nothing in flight is cancelled.
      if (!episode) return;
      const reqId = ++playOrder;
      const dropped = () => reqId < playRequestCounter || options?.stillWanted?.() === false;
      // The queue is built now; queue edits made during the load are replayed at commit.
      const queueEditMark = queueEditMarkForLoad(queueEditLog, options?.queueEditsSince);
      const podcast = state.podcasts.find((p) => p.id === episode.podcastId);

      const variant = clearedPlayerVariant(state, episode);
      const mediaType = variant?.type ?? episode.mediaType;
      const isLocal =
        !variant &&
        episode.downloadStatus === 'downloaded' &&
        localFileExists(episode.localFileUri);
      if (!isLocal) {
        // A silent stream cache is the app's own copy of a stream: the episode streams on.
        if (
          (episode.downloadStatus === 'queued' ||
            episode.downloadStatus === 'downloading') &&
          !state.silentStreamCacheById[episodeId] &&
          !state.settings.playableDownloads
        ) {
          throw new Error(
            'Playable Downloads is turned off in Settings. Wait for this download to complete or enable Playable Downloads to stream while downloading.'
          );
        }
        if (!(await streamAllowedNow(dropped))) return;
      }

      const rules = resolveEffectivePlaybackRules(podcast, state.settings, mediaType);

      // Threshold-marked episodes resume where the listener stopped; only finished ones restart.
      const startPosition = resolveStartPositionMs({
        episode,
        explicitStartMs: options?.startPositionMs,
        skipIntroSeconds: rules.skipIntroSeconds,
      });
      let startPos = startPosition.startMs;
      // The player checks it against the length it measures, before its start seek.
      const startCheck = startCheckFor({ start: startPosition, explicitStartMs: options?.startPositionMs, episode });

      // Build playback queue from full sorted podcast list if no explicit queue passed
      let queueIds = options?.queueIds;
      if (!queueIds) {
        const sortOrder = podcast?.isImportedMedia
          ? state.settings.localEpisodesSort === 'date_asc'
            ? 'oldest_first'
            : 'newest_first'
          : podcast?.settings.episodeSortOrder ?? 'newest_first';
        // Archived ones too: the started episode keeps its place, and the queue drops the rest.
        const sameShow = state.episodes
          .filter((e) => e.podcastId === episode.podcastId)
          .sort((a, b) => {
            switch (sortOrder) {
              case 'oldest_first':
                return (a.pubDate || a.addedAt) - (b.pubDate || b.addedAt);
              case 'shortest_first':
                return (
                  (a.durationMs || Number.MAX_SAFE_INTEGER) -
                  (b.durationMs || Number.MAX_SAFE_INTEGER)
                );
              case 'longest_first':
                return b.durationMs - a.durationMs;
              case 'newest_first':
              default:
                return (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt);
            }
          });
        // The show's unplayed list (plus this episode), so Loop Lists never loops one track;
        // its untouched back catalogue only when this episode starts inside it (ADR-041).
        queueIds = buildShowQueueIds(
          sameShow,
          episodeId,
          getBacklogIndex(state.podcasts, state.episodes)
        );
      }

      // Default ad-hoc playback clears stale activePlaylistId unless explicitly provided
      const activePlaylistId =
        options?.playlistId !== undefined ? options.playlistId : null;

      const feedPassword = podcast?.settings.hasPassword
        ? await SecureSecrets.getPodcastPassword(podcast.id)
        : undefined;
      if (dropped()) return;
      // A restored copy without its file streams from its Archive copy, not the deleted file.
      let archiveLink: string | null = null;
      let restored: ArchiveLinkResult | null = null;
      try {
        restored = isLocal || variant ? null : await fetchRestoredCopyLink(episode);
        if (dropped()) return;
        archiveLink = restored && requireArchiveLink(restored);
      } catch (err) {
        // A newer play, a load no longer wanted, or a recovery key change ends this one quietly.
        if (dropped() || err instanceof ArchiveKeyChangedError) return;
        // A retry of the current episode, or a play with nothing loaded, says why in the
        // player (callers that show errors only there, too). Another loaded episode, playing
        // or paused, keeps its player as it was (its variant, its place): this play never
        // reached the player. CarPlay could not say why it stopped; callers that alert still do.
        if (err instanceof ArchivePaymentDueError) {
          if (get().playback.currentEpisodeId === episodeId || activePlaybackGen === 0) {
            stopForRefusedPlay(err.message);
          }
        }
        throw err;
      }
      if (dropped()) return;
      // The network can change during the waits above: Wi-Fi Only is checked again.
      if (!isLocal && !(await streamAllowedNow(dropped))) return;
      // Checked again with no wait before the load: a newer play, a load no longer wanted or a
      // key change meanwhile ends it quietly. (`clearArchiveProgress` supersedes a stream's own
      // play, a dead-source reload too; a restored copy's link is checked against the wallet.)
      if (dropped()) return;
      if (restored && currentArchiveLink(restored).kind === 'stale') return;

      // Only an eligible request may interrupt the outgoing item or its download.
      if (isArchivePlaybackEpisode(episode) && !get().episodes.some((e) => e.id === episodeId)) return;
      claimPlayRequest(reqId, options?.automatic ? 'automatic' : 'listener');
      options?.onClaimed?.();
      // An Archive row's choice of copy holds only while its episode plays.
      if (preferredArchiveCopy?.episodeId !== episodeId) preferredArchiveCopy = null;
      if (isArchivePlaybackEpisode(episode)) archiveStreamReqId = reqId;
      clipOpSeq++;
      stickyPlaybackError = false;

      // Flush outgoing episode progress, listening stats & Smart Speed time saved before switching!
      const outgoingState = get();
      flushSmartSpeedSaved(true);
      if (outgoingState.playback.currentEpisodeId && outgoingState.playback.currentEpisodeId !== episodeId) {
        const outgoingId = outgoingState.playback.currentEpisodeId;
        if (pendingLocalSwitchEpisodeId === outgoingId) {
          pendingLocalSwitchEpisodeId = null;
        }
        // Cancel unfinished silent stream-cache download if user switches away early
        if (outgoingState.silentStreamCacheById[outgoingId]) {
          get().cancelDownload(outgoingId);
        }
        const outgoing = outgoingState.episodes.find((e) => e.id === outgoingId);
        if (outgoing) {
          const outLive = getLivePlaybackPosition(outgoingState.playback);
          flushListeningStats(outgoing.podcastId, true);
          commitCurrentPositionToEpisodesList(
            outgoing.id,
            outLive.positionMs,
            outLive.durationMs
          );
          const outPod = outgoingState.podcasts.find((p) => p.id === outgoing.podcastId);
          const outDuration = outLive.durationMs || outgoing.durationMs;
          enqueueGPodderPlay(outPod, outgoing, outLive.positionMs, outDuration);
        }
      }

      // Load native controller FIRST to get the authoritative generation token!
      let loadRes: Awaited<ReturnType<typeof audioController.loadAndPlay>> | null = null;
      let usedArchivedFallback = false;
      // The answer whose Archive link the player loaded: it belongs to the wallet it was asked in.
      let loadedLinkAnswer: ArchiveLinkResult | null = archiveLink ? restored : null;
      const playParams = {
        episode,
        podcast,
        feedPassword,
        beforeStream: () => streamAllowedNow(() => reqId !== lastLoadStartReqId ||
          options?.stillWanted?.() === false ||
          (loadedLinkAnswer !== null && currentArchiveLink(loadedLinkAnswer).kind !== 'ok')),
        overrideMediaUrl: archiveLink ?? variant?.url,
        overrideMediaType: variant?.type,
        startPositionMs: startPos,
        startCheck,
        playbackRate: rules.playbackSpeed,
        skipForwardSeconds: rules.skipForwardSeconds,
        skipBackwardSeconds: rules.skipBackwardSeconds,
        autoPlay: true,
        showLockScreenArtwork: state.settings.lockScreenArtwork,
        remoteMediaSkip: state.settings.remoteMediaSkip,
        volumeAdjustment: state.settings.volumeAdjustment,
        smartSpeed: rules.smartSpeed,
        smartSpeedLevel: state.settings.smartSpeedLevel ?? 'gentle',
        voiceBoost: rules.voiceBoost,
      };
      lastLoadStartReqId = reqId;
      const seekAtLoad = clipOpSeq;
      try {
        loadRes = await audioController.loadAndPlay(playParams);
      } catch (loadErr) {
        let err = loadErr;
        // A newer load owns the player and its cleanup. A Pause does not: it only cancels
        // the archive fallback below, and the failed load must still be cleared.
        if (reqId !== lastLoadStartReqId) return;
        if (!isLocal && !podcast?.isImportedMedia && !dropped()) {
          try {
            // A session-only archive stream whose link expired gets a fresh link here.
            // A stream or restored copy carries its own key; a library guess must be listed.
            const answer = await usePineNotesStore
              .getState()
              .getArchivedMediaUrl(archiveKeyOf(episode), { ownKey: hasOwnArchiveKey(episode) });
            const link = currentArchiveLink(answer);
            // A refusal for payment proves the server was reached: say to add credits.
            if (link.kind === 'payment_due') err = new ArchivePaymentDueError();
            const archivedUrl = link.kind === 'ok' ? link.url : null;
            // Blocked by Wi-Fi Only now: the original failure stands.
            const allowed = Boolean(archivedUrl) && (await streamAllowedNow(dropped));
            // Still this wallet's link and still wanted, with no wait before the load (a key
            // change, a newer play, a Pause meanwhile).
            const fresh = currentArchiveLink(answer).kind === 'ok' && !dropped();
            if (archivedUrl && allowed && fresh && reqId === lastLoadStartReqId) {
              // The Archive copy is the episode's own media, not the alternate variant.
              const scrubbed = clipOpSeq !== seekAtLoad && get().playback.currentEpisodeId === episodeId;
              if (scrubbed) startPos = livePositionOr(episode);
              loadRes = await audioController.loadAndPlay({
                ...playParams,
                startPositionMs: startPos,
                startCheck: scrubbed ? null : startCheck,
                beforeStream: () => streamAllowedNow(() => reqId !== lastLoadStartReqId ||
                  options?.stillWanted?.() === false || currentArchiveLink(answer).kind !== 'ok'),
                overrideMediaUrl: archivedUrl,
                overrideMediaType: undefined,
              });
              usedArchivedFallback = true;
              loadedLinkAnswer = answer;
              if (isArchivePlaybackEpisode(episode)) rememberArchiveLink(episode.id, archivedUrl);
            }
          } catch {
            // Preserve original load failure below
          }
        }
        if (!loadRes) {
          const failureOwner = classifyLoadFailure({
            requestId: reqId,
            lastLoadStartRequestId: lastLoadStartReqId,
            currentRequestId: playRequestCounter,
          });
          if (failureOwner === 'newer_load') return;
          // Save the live position before the next Play has to load cold.
          saveAndClearPlaybackGeneration();
          // A load no longer wanted stops quietly: no message, no alert, and the player is
          // cleared, so it never holds an episode the store does not show.
          const unwanted = options?.stillWanted?.() === false;
          const msg = err instanceof Error ? err.message : 'Unable to start playback.';
          set((s) => ({
            playback: {
              ...s.playback,
              isPlaying: false,
              isBuffering: false,
              playbackError: unwanted ? s.playback.playbackError : msg,
            },
          }));
          if (unwanted) return clearDroppedLoad(reqId);
          // The listener paused during the load; the error shows in the player, not an alert.
          if (failureOwner === 'paused') return;
          throw err;
        }
      }

      // A Pause during the load leaves the player on this episode: commit it paused so the
      // store and the player agree. A newer load (superseded) owns the player instead.
      const loadOutcome = classifyLoadOutcome({
        superseded: loadRes.superseded,
        requestIsCurrent: reqId === playRequestCounter,
        conditional: options?.stillWanted !== undefined,
      });
      if (loadOutcome === 'discard') {
        if (!audioController.getActiveEpisodeId()) clearDroppedLoad(reqId);
        return;
      }
      // The player and the lock screen already hold this episode: clear them.
      if (loadOutcome === 'drop' || options?.stillWanted?.() === false) {
        return clearDroppedLoad(reqId);
      }
      // A recovery-key change during the load: the Archive link it plays is the old wallet's.
      if (loadedLinkAnswer && currentArchiveLink(loadedLinkAnswer).kind === 'stale') return clearDroppedLoad(reqId);
      // The episode went while it loaded (a key change removes archive streams): drop the load.
      if (!get().episodes.some((e) => e.id === episodeId)) {
        audioController.stopAndClear();
        clearPlaybackGeneration();
        set((s) => ({ playback: { ...s.playback, isPlaying: false, isBuffering: false } }));
        return;
      }
      startPos = loadRes.videoPositionMs ?? startPos;
      const startPaused = loadOutcome === 'commit_paused' || loadRes.paused === true;
      if (startPaused) audioController.pause();
      const { generation, effectiveRate } = loadRes;

      activePlaybackGen = generation;
      activeSourceLocalGen = loadRes.playingLocal ? generation : 0;
      // A new play of a played stream is new listening: its saves follow the player again.
      if (heldEnd?.episodeId === episodeId) heldEnd = null;
      // So is any new play: a place the check box took is the player's from now on.
      markedPlaces.forget(episodeId);
      pendingLocalSwitchEpisodeId = null;
      streamCacheEpisodeId = episodeId;
      streamCacheAccumulatedMs = 0;
      streamCacheLastTickAt = 0;
      streamCacheTriggeredForGen = 0;
      syncLivePlaybackRef(episodeId, startPos, episode.durationMs, false);
      lastLiveChapterEpisodeId = episodeId;
      lastLiveChapterIdx =
        episode.chapters.length > 0
          ? getActiveChapterIndex(episode.chapters, startPos)
          : -1;
      const editsDuringLoad = queueEditActionsAfter(queueEditLog, queueEditMark);
      const replayed = replayQueueEdits(queueIds!, episodeId, editsDuringLoad);
      // A new queue drops older edits, but not the ones made while it loaded.
      queueEdits = consumePinnedEpisode(
        options?.keepQueueEdits ? queueEdits : replayed.edits,
        episodeId
      );
      // A new queue is a new run: what Next passed before may come back through Unplayed.
      if (!options?.keepQueueEdits) {
        passedEpisodeIds.clear();
        fallbackAppendedIds.clear();
        queueWrapped = false;
      }
      if (options?.wrapsQueue) queueWrapped = true;
      // A fresh session-only link can expire again later, so it keeps a refresh of its own.
      const onArchivedCopy = usedArchivedFallback && !isArchivePlaybackEpisode(episode);
      // The variant kept from before the player was cleared, unless the Archive copy plays.
      const shownVariant = usedArchivedFallback ? null : variant;
      archiveFallbackTriedForGen = onArchivedCopy ? generation : 0;
      usingArchivedMediaForGen = onArchivedCopy ? generation : 0;
      lastPersistedPosMs = startPos;
      lastPosDbWriteAt = Date.now();
      beginLoadAt(generation, startPos);
      pausedAtMs = startPaused ? Date.now() : null;
      thresholdFiredForEpisodeId = episode.isPlayed ? episode.id : null;
      smartSkipEpisodeId = episode.id;
      dismissedSmartSkipKeys.clear();
      dismissedSmartSkipRanges = [];
      rewoundSmartSkipRanges = [];
      autoSkippedSmartSkipRanges = [];
      smartSkipCacheKey = '';
      smartSkipLastChapters = undefined;
      smartSkipLastExactAdRef = null;
      smartSkipLastExactPossibleAdRef = null;
      smartSkipLastAdCacheRef = null;
      smartSkipLastPossibleAdCacheRef = null;
      smartSkipLastNoteAdRef = null;
      smartSkipLastNotePossibleAdRef = null;
      smartSkipLastAlignedAdRef = null;
      smartSkipLastAlignedPossibleAdRef = null;
      smartSkipCachedSegments = [];
      smartSkipCachedPossibleSegments = [];
      chapterSleepBoundaryMs = nextChapterStart(episode.chapters, startPos);
      chapterSleepArmed = get().playback.sleepTimer.type === 'end_of_chapter';
      clipEpisodeId = episodeId;
      clipWindowSeq++;
      // The load resolved at its start: a status at or past the clip end now is real.
      clipEndArmed = true;
      const replacedId = get().playback.currentEpisodeId;

      // Reconcile per-podcast / global Smart Speed and Voice Boost against live state in case
      // settings changed while async pre-flight checks or stream loading ran.
      const commitState = get();
      const commitPodcast = findPodcastById(commitState.podcasts, episode.podcastId);
      const commitRules = resolveEffectivePlaybackRules(
        commitPodcast,
        commitState.settings,
        shownVariant?.type ?? episode.mediaType
      );
      audioController.setSmartSpeed(commitRules.smartSpeed);
      audioController.setSmartSpeedLevel(commitState.settings.smartSpeedLevel ?? 'gentle');
      audioController.setVoiceBoost(commitRules.voiceBoost);

      set((s) => ({
        playback: {
          ...s.playback,
          currentEpisodeId: episodeId,
          queueEpisodeIds: keepLiveQueueIds(
            replayed.queue,
            episodeId,
            new Set(s.episodes.map((e) => e.id)),
            queueEdits.removedIds
          ),
          activePlaylistId,
          activeMediaType: shownVariant?.type ?? episode.mediaType,
          usingAlternateMedia: shownVariant !== null,
          positionMs: startPos,
          durationMs: episode.durationMs,
          playbackSpeed: effectiveRate,
          smartSpeedTrimming: false,
          isPlaying: !startPaused,
          isBuffering: !startPaused && !isLocal,
          clipEndMs:
            typeof options?.clipEndMs === 'number' && options.clipEndMs > startPos
              ? options.clipEndMs
              : null,
          activeAdSegment: null,
          activePossibleAdSegment: null,
          lastSmartSkipNotice: null,
          playbackError: null,
        },
      }));
      options?.onCommitted?.();
      // Up Next shows what Next plays, after any start, tap, Previous, advance or wrap (R1).
      commitRefreshedQueue();

      scheduleSessionSave();
      // Only now, after the commit: the new current episode and its queue are in the shield.
      cleanupReplacedEpisode(replacedId, episodeId, options?.automatic === true);
      // Every load, also one committed paused: a downloaded file's own chapters may be new.
      loadChapters(episodeId).catch(() => {});
      if (startPaused) return;
      notesNotifiedEpisodeIds.delete(episodeId);

      if (options?.warmVideoLookup === true && !options?.automatic) {
        scheduleVideoLookupWarm(episodeId);
      }

      // Silent stream-caching is delayed by 45s of continuous Wi-Fi playback inside
      // `audioController.setStatusListener` so quick previews never waste radio/flash.

      // Non-blocking lookup/pre-warm of hashed ad timestamps only when Smart Skip is active (Auto or Manual)
      if (rules.smartSkipMode !== 'off') {
        usePineNotesStore
          .getState()
          .ensureAdTimestampsForEpisode({
            ...buildCaptureInputFromStoreEpisode(episode, podcast),
            localFilePath: isLocal ? episode.localFileUri : undefined,
          })
          // After the free lookup: an episode that plays with no ad times asks for them.
          .then(() => askForEpisodeAdTimes(episodeId))
          .catch(() => {});
      }

      // A stream from the archive is already archived; its temporary link must not be.
      if (!isArchivePlaybackEpisode(episode)) {
        usePineNotesStore
          .getState()
          .maybeAutoArchiveEpisode({
            ...buildCaptureInputFromStoreEpisode(episode, podcast),
            localFilePath: isLocal ? episode.localFileUri : undefined,
          })
          .catch(() => {});
      }

      recordLog('info', 'Playback', `Playing "${episode.title}" at ${effectiveRate}x.`);
    },

    playEpisodeClip: async (episodeId, startMs, endMs) => {
      get().stopInlineVideoHere(); // A clip is the podcast's: an inline video stops.
      const safeStart = Math.max(0, Math.round(startMs));
      const safeEnd = Math.max(safeStart + 1000, Math.round(endMs));
      const state = get();
      if (state.playback.currentEpisodeId === episodeId && activePlaybackGen > 0 &&
          !audioController.needsVideoReload()) {
        const myClipSeq = ++clipOpSeq;
        const myGen = activePlaybackGen;
        const dropped = () => clipOpSeq !== myClipSeq || activePlaybackGen !== myGen;
        if (!isActiveSourceLocal() && !(await streamAllowedNow(dropped))) return;
        if (heldEnd?.episodeId === episodeId) heldEnd = null;
        noteListenerAction();
        stickyPlaybackError = false;
        clipEpisodeId = episodeId;
        clipWindowSeq++;
        clipEndArmed = false;
        set((s) => ({ playback: { ...s.playback, clipEndMs: safeEnd } }));
        await seekPlayer(safeStart);
        if (
          clipOpSeq !== myClipSeq ||
          activePlaybackGen !== myGen ||
          get().playback.currentEpisodeId !== episodeId
        ) {
          return;
        }
        if (!isActiveSourceLocal() && !(await streamAllowedNow(dropped))) return;
        moveLiveMarker(safeStart);
        // The seek landed: from now on the clip end stops playback.
        clipEndArmed = true;
        set((s) => ({
          playback: {
            ...s.playback,
            positionMs: safeStart,
            clipEndMs: safeEnd,
            isPlaying: true,
          },
        }));
        audioController.play();
        return;
      }
      await get().playEpisode(episodeId, {
        startPositionMs: safeStart,
        clipEndMs: safeEnd,
      });
    },

    armClipEnd: (episodeId, intent) => {
      const { playback } = get();
      // The seek may have moved to the downloaded file (a new item): the episode and the
      // listener's intent decide, not the item.
      if (playback.currentEpisodeId !== episodeId || clipEpisodeId !== episodeId) return;
      if (isPlayIntentCurrent(intent) && playback.clipEndMs !== null) clipEndArmed = true;
    },

    setActiveClipEndMs: (episodeId, endMs, generation) => {
      // Bound to the item it was set for: a newer episode or load keeps its own clip state.
      const { playback } = get();
      if (playback.currentEpisodeId !== episodeId || activePlaybackGen !== generation) return null;
      if (!Number.isFinite(endMs) || endMs <= 0) return null;
      clipOpSeq++;
      clipEpisodeId = episodeId;
      clipEndArmed = false;
      set((s) => ({ playback: { ...s.playback, clipEndMs: Math.round(endMs) } }));
      return ++clipWindowSeq;
    },

    clearClipEnd: (clip) => {
      // A newer clip keeps its own end.
      if (clip !== clipWindowSeq) return;
      clipEndArmed = false;
      if (get().playback.clipEndMs === null) return;
      set((s) => ({ playback: { ...s.playback, clipEndMs: null } }));
    },

    playPlaylist: async (playlistId, startEpisodeId, options) => {
      const state = get();
      const playlist = state.playlists.find((p) => p.id === playlistId);
      if (!playlist) return false;

      const podMap = buildPodcastsMap(state.podcasts);
      const start = planPlaylistStart({
        playlist,
        list: evaluatePlaylist(playlist, state.episodes, podMap),
        podcastsById: podMap,
        priorityPlay: state.settings.priorityPlay,
        startEpisodeId,
        inLibrary: (id) => state.episodes.some((e) => e.id === id),
      });
      if (!start) return false;

      await get().playEpisode(start.startId, {
        playlistId,
        queueIds: start.queueIds,
        ...(options?.warmVideoLookup ? { warmVideoLookup: true } : {}),
      });
      return true;
    },

    playArchivedEpisode: async (item) => {
      // An unavailable Archive link must not take over the current playback.
      const reqId = ++playOrder;
      const epoch = walletEpoch.current();
      // Play Next or Add to Queue tapped while the link loads must survive the new queue.
      const queueEditsSince = queueEditLog.lastSeq;
      const link = await usePineNotesStore
        .getState()
        .getArchivedMediaUrl(item.episodeKey, { ownKey: true });
      // A link for a replaced recovery key ends the tap quietly (checked again before use).
      if (reqId < playRequestCounter || !walletEpoch.isCurrent(epoch) || currentArchiveLink(link).kind === 'stale') return;
      const mediaUrl = requireArchiveLink(link);
      const episodeId = archivePlaybackEpisodeId(item.episodeKey);
      archiveLinkFetchedAtById.set(episodeId, Date.now());
      // This session's progress wins; the first play after a launch resumes from the saved map.
      const saved = await archiveProgress.saved(item.episodeKey);
      if (reqId < playRequestCounter || !walletEpoch.isCurrent(epoch) || currentArchiveLink(link).kind === 'stale') return;
      set((s) => ({
        episodes: withArchivePlaybackEpisode(s.episodes, item, mediaUrl, Date.now(), saved),
      }));
      await get().playEpisode(episodeId, { queueIds: [episodeId], queueEditsSince });
    },

    forgetArchiveProgress: (episodeKey, epoch) => {
      if (!walletEpoch.isCurrent(epoch)) return;
      if (preferredArchiveCopy?.episodeKey === episodeKey) preferredArchiveCopy = null;
      archiveProgress.forget(episodeKey, epoch);
    },

    preferArchiveCopy: (episodeId, episodeKey) => {
      preferredArchiveCopy = { episodeId, episodeKey };
    },

    clearArchiveProgress: async () => {
      // A stream's play in flight belongs to the old key; a library play does not. The
      // archive answers of other plays are dropped by the wallet epoch.
      // A newer library request can still be checking Wi-Fi. Its order survives
      // this key change. Removed streams also fail the membership check before load.
      if (archiveStreamReqId === playRequestCounter && playOrder === playRequestCounter) {
        supersedePendingPlays();
      }
      preferredArchiveCopy = null;
      heldEnd = null;
      const streams = get().episodes.filter(isArchivePlaybackEpisode);
      stopPlaybackOfRemovedEpisodes(streams, false);
      deadArchiveSource = null;
      archiveLinkFetchedAtById.clear();
      if (streams.length > 0) {
        const gone = new Set(streams.map((e) => e.id));
        set((s) => ({
          episodes: s.episodes.filter((e) => !gone.has(e.id)),
          playback: {
            ...s.playback,
            queueEpisodeIds: s.playback.queueEpisodeIds.filter((id) => !gone.has(id)),
          },
        }));
        scheduleSessionSave();
      }
      await archiveProgress.clear();
    },

    archiveListChanged: (episodeKeys) => archiveProgress.relist(episodeKeys),

    setArchiveProgressWallet: (creditKey) =>
      archiveProgress.setWallet(creditKey ? archiveWalletTag(creditKey) : null),

    refreshAppIconBadge: () => syncAppIconBadge(true),
    flushAppIconBadge: () => flushAppIconBadge(),

    // Removed as an upload's acknowledgement removes them: exactly these rows, never a newer one.
    withdrawSyncActions: (actions) => acknowledgeGPodderUploads([...actions]),

    // An explicit placement always plays before any Priority Play pick.
    // The current episode stays where it is: Play Next on it changes nothing.
    playNextInQueue: (episodeId) => {
      if (episodeId !== get().playback.currentEpisodeId) {
        editQueue({ kind: 'play_next', episodeId });
        touchQueuedEpisode(episodeId);
      }
    },

    // Add to End on the current episode changes nothing either (the queue edit ignores it).
    addToQueueEnd: (episodeId) => {
      if (episodeId !== get().playback.currentEpisodeId) {
        editQueue({ kind: 'add_to_end', episodeId });
        touchQueuedEpisode(episodeId);
      }
    },

    // A refreshed playlist must not bring the removed episode back as the next one.
    removeFromQueue: (episodeId) => editQueue({ kind: 'remove', episodeId }),

    togglePlayPause: async (options) => {
      // A YouTube video playing inline in the player takes the player's controls (inlineYoutube.ts).
      const inline = currentInlineTransport();
      if (inline) {
        inline.togglePlay();
        return;
      }
      const state = get();
      const epId = state.playback.currentEpisodeId;
      if (!epId) return;

      const ep = findEpisodeById(state.episodes, epId);
      if (!ep) return;
      if (wantsPlayback(state.playback)) {
        noteListenerAction();
        const livePos = getLivePlaybackPosition(state.playback);
        supersedePendingPlays();
        clipOpSeq++;
        lastStatusPlaying = false;
        audioController.pause();
        pausedAtMs = Date.now();
        flushListeningStats(ep.podcastId, true);
        flushSmartSpeedSaved(true);
        const saved = positionForSave(ep.id, livePos.positionMs, livePos.durationMs);
        lastPersistedPosMs = saved.positionMs;
        lastPosDbWriteAt = Date.now();
        commitCurrentPositionToEpisodesList(
          ep.id,
          livePos.positionMs,
          livePos.durationMs
        );
        const podcast = findPodcastById(state.podcasts, ep.podcastId);
        enqueueGPodderPlay(podcast, ep, livePos.positionMs, livePos.durationMs || ep.durationMs);
        schedulePearSnapshotPush();
        schedulePlaybackCloudBackup();
        set((s) => ({
          playback: {
            ...s.playback,
            positionMs: livePos.positionMs,
            durationMs: livePos.durationMs,
            isPlaying: false,
            isBuffering: false,
          },
        }));
        return;
      }

      if (!playerHoldsLiveItem(epId, false)) {
        // The displayed episode can differ from the native item while a replacement opens.
        // A cold restore still uses the normal finished-episode restart rules.
        await get().playEpisode(epId, {
          playlistId: state.playback.activePlaylistId,
          queueIds: state.playback.queueEpisodeIds,
          keepQueueEdits: true,
          ...(options?.warmVideoLookup ? { warmVideoLookup: true } : {}),
          ...(latestPlaybackEpisodeId === epId ? {
            startPositionMs: getLivePlaybackPosition(state.playback).positionMs,
            clipEndMs: state.playback.clipEndMs ?? undefined,
          } : {}),
        });
        return;
      }

      if (deadArchiveSource?.gen === activePlaybackGen) {
        await reloadDeadArchiveSource(ep);
        return;
      }

      const livePos = getLivePlaybackPosition(state.playback);
      // Smart Resume-Back after pause (> 5s)
      const resumeBackMs = resolveResumeBackTargetMs({
        pausedAtMs,
        nowMs: Date.now(),
        positionMs: livePos.positionMs,
        resumeBackSeconds: state.settings.resumeBackSeconds,
      });
      const targetResumePosMs = resumeBackMs ?? livePos.positionMs;

      // If silent stream-cache completed while streaming, seamlessly switch to the local file now!
      if (
        pendingLocalSwitchEpisodeId === epId &&
        !isActiveSourceLocal() &&
        !state.playback.usingAlternateMedia
      ) {
        const switchResult = await trySwitchCurrentToLocalFile(targetResumePosMs, true);
        if (switchResult === 'switched') {
          noteListenerAction();
          notesNotifiedEpisodeIds.delete(epId);
          if (
            options?.warmVideoLookup &&
            get().playback.isPlaying &&
            get().playback.currentEpisodeId === epId
          ) {
            scheduleVideoLookupWarm(epId);
          }
        }
        if (switchResult !== 'fallback') return;
      }

      const resumeReqId = ++playOrder;
      const resumeGen = activePlaybackGen;
      const stale = () => resumeReqId < playRequestCounter || activePlaybackGen !== resumeGen;
      if (!isActiveSourceLocal() && !(await streamAllowedNow(stale))) return;
      if (stale()) return;
      noteListenerAction();
      playRequestCounter = resumeReqId;
      stickyPlaybackError = false;
      if (isArchivePlaybackEpisode(ep)) archiveStreamReqId = resumeReqId;

      if (resumeBackMs !== null) {
        moveLiveMarker(resumeBackMs);
        await seekPlayer(resumeBackMs);
        if (resumeReqId !== playRequestCounter || activePlaybackGen !== resumeGen) return;
        set((s) => ({ playback: { ...s.playback, positionMs: resumeBackMs } }));
      }
      if (resumeReqId !== playRequestCounter || activePlaybackGen !== resumeGen) return;
      notesNotifiedEpisodeIds.delete(epId);
      pausedAtMs = null;
      // The listener plays it again (round 17): the status rule cannot tell, as this resume
      // marks the player playing before its status arrives.
      releaseGPodderMark(epId);
      lastStatusPlaying = true;
      audioController.play();
      // A resumed Notes clip still stops at its end.
      set((s) => ({
        playback: {
          ...s.playback,
          positionMs: targetResumePosMs,
          durationMs: livePos.durationMs,
          isPlaying: true,
          clipEndMs: resumeClipEndMs(s.playback.clipEndMs, targetResumePosMs),
        },
      }));
      if (options?.warmVideoLookup) {
        scheduleVideoLookupWarm(epId);
      }
    },

    stopInlineVideoHere: () => {
      if (!currentInlineTransport()) return false;
      touchedInlineSession = null;
      stopInlineVideo();
      const pb = get().playback;
      if (!pb.currentEpisodeId) return false;
      const live = getLivePlaybackPosition(pb);
      commitCurrentPositionToEpisodesList(pb.currentEpisodeId, live.positionMs, live.durationMs);
      if (latestPlaybackEpisodeId === pb.currentEpisodeId) seekPlayer(live.positionMs, activePlaybackGen, true).catch(() => {});
      return true;
    },

    showInlineVideoPosition: (episodeId, positionMs) => {
      const pb = get().playback;
      if (pb.isPlaying || pb.currentEpisodeId !== episodeId || !Number.isFinite(positionMs)) return;
      const clamped = Math.max(0, positionMs);
      if (latestPlaybackEpisodeId === episodeId) moveLiveMarker(clamped);
      set((s) => ({ playback: { ...s.playback, positionMs: clamped } }));
      // Inline YouTube playback counts as a touch once per visible main-video playing session
      // (never on ads, covered starts, or synthetic seek updates), even at position 0.
      const inline = currentInlineTransport();
      if (
        inline?.isMainPlaying() &&
        (touchedInlineSession?.transport !== inline ||
          touchedInlineSession.episodeId !== episodeId ||
          touchedInlineSession.startedAt !== inline.startedAt())
      ) {
        touchedInlineSession = { transport: inline, episodeId, startedAt: inline.startedAt() };
        touchPlayedEpisode(episodeId);
      }
      // Watched progress is saved as it goes, as a playing podcast's is, so a crash or a swipe
      // from the app switcher keeps it.
      const now = Date.now();
      if (now - lastInlineCommitAt >= INLINE_PROGRESS_SAVE_MS) {
        lastInlineCommitAt = now;
        commitCurrentPositionToEpisodesList(episodeId, clamped, pb.durationMs);
      }
    },

    resumeAtPosition: async () => {
      // A link's or a note's time while YouTube plays inline: the podcast takes over there.
      const inline = currentInlineTransport();
      if (inline) {
        await inline.handBack('audio_resumed');
        return;
      }
      const { playback } = get();
      if (wantsPlayback(playback)) return;
      // Resume-Back reads the pause time as the resume starts: with none, the time stays exact.
      pausedAtMs = null;
      await get().togglePlayPause();
    },

    pausePlayback: () => {
      const inline = currentInlineTransport();
      if (inline) {
        inline.pause();
        return;
      }
      supersedePendingPlays();
      noteListenerAction();
      clipOpSeq++;
      const state = get();
      const livePos = getLivePlaybackPosition(state.playback);
      lastStatusPlaying = false;
      audioController.pause();
      pausedAtMs = Date.now();
      flushSmartSpeedSaved(true);
      if (state.playback.currentEpisodeId) {
        const ep = findEpisodeById(state.episodes, state.playback.currentEpisodeId);
        if (ep) {
          flushListeningStats(ep.podcastId, true);
          const saved = positionForSave(ep.id, livePos.positionMs, livePos.durationMs);
          lastPersistedPosMs = saved.positionMs;
          lastPosDbWriteAt = Date.now();
          commitCurrentPositionToEpisodesList(
            ep.id,
            livePos.positionMs,
            livePos.durationMs
          );
          schedulePearSnapshotPush();
          schedulePlaybackCloudBackup();
        }
      }
      // Keep clipEndMs: a resumed Notes clip still stops at its end.
      set((s) => ({
        playback: {
          ...s.playback,
          positionMs: livePos.positionMs,
          durationMs: livePos.durationMs,
          isPlaying: false,
          isBuffering: false,
        },
      }));
    },

    seekToMs: (positionMs) => {
      const inline = currentInlineTransport();
      if (inline) {
        inline.seekToAudioMs(positionMs);
        return Promise.resolve();
      }
      return seekCurrentTo(positionMs, false);
    },

    skipForward: async () => {
      const state = get();
      const ep = state.episodes.find((e) => e.id === state.playback.currentEpisodeId);
      const podcast = ep
        ? state.podcasts.find((p) => p.id === ep.podcastId)
        : undefined;
      const rules = resolveEffectivePlaybackRules(
        podcast,
        state.settings,
        state.playback.activeMediaType
      );
      const livePos = getLivePlaybackPosition(state.playback);
      await get().seekToMs(livePos.positionMs + rules.skipForwardSeconds * 1000);
    },

    skipBackward: async () => {
      const state = get();
      const ep = state.episodes.find((e) => e.id === state.playback.currentEpisodeId);
      const podcast = ep
        ? state.podcasts.find((p) => p.id === ep.podcastId)
        : undefined;
      const rules = resolveEffectivePlaybackRules(
        podcast,
        state.settings,
        state.playback.activeMediaType
      );
      const livePos = getLivePlaybackPosition(state.playback);
      await get().seekToMs(livePos.positionMs - rules.skipBackwardSeconds * 1000);
    },

    skipToNextChapter: async () => {
      const state = get();
      const ep = state.episodes.find((e) => e.id === state.playback.currentEpisodeId);
      if (!ep || ep.chapters.length === 0) {
        await get().playNextEpisode();
        return;
      }
      const next = getNextChapter(ep.chapters, getLivePlaybackPosition(state.playback).positionMs);
      if (next) {
        await get().seekToMs(next.startMs);
      } else {
        await get().playNextEpisode();
      }
    },

    skipToPreviousChapter: async () => {
      const state = get();
      const ep = state.episodes.find((e) => e.id === state.playback.currentEpisodeId);
      const livePosMs = getLivePlaybackPosition(state.playback).positionMs;
      if (!ep || ep.chapters.length === 0) {
        if (livePosMs > 5000) {
          await get().seekToMs(0);
        } else {
          await get().playPreviousEpisode();
        }
        return;
      }
      const prev = getPreviousChapter(ep.chapters, livePosMs);
      if (prev) {
        await get().seekToMs(prev.startMs);
      } else {
        await get().playPreviousEpisode();
      }
    },

    playNextEpisode: async () => {
      get().stopInlineVideoHere(); // the next episode, or none: an inline video stops either way
      const state = get();
      const currentId = state.playback.currentEpisodeId;
      const current = currentId ? state.episodes.find((e) => e.id === currentId) : undefined;
      // Passed unplayed: the Unplayed fallback must not bring it back this run.
      if (current && !current.isPlayed) {
        rememberRunIds(passedEpisodeIds, [current.id]);
        scheduleSessionSave();
      }
      // With nothing current, the whole queue is ahead: the same rules pick its first entry.
      const selection = resolveNextEpisodeSelection(currentId ?? '', state, { allowLoop: true });
      if (!selection.nextId) {
        audioController.pause();
        set((s) => ({ playback: { ...s.playback, isPlaying: false } }));
        return;
      }
      const nextId = selection.nextId;
      const atNext = listenerActionCounter;
      // A pause supersedes the load; a seek or resume on the old episode stops it too.
      const stillWanted = () =>
        nextStillWanted({
          ...liveAdvanceTarget(get(), nextId, selection),
          listenerActed: listenerActionCounter !== atNext,
        });
      const advance = startAdvance(nextId, selection, { automatic: false, stillWanted });
      try {
        await advance.done;
      } catch (err) {
        // The outgoing episode keeps playing otherwise, and the failure would go unseen.
        pauseAfterFailedAdvance(err, advance.reqId, 'Next paused');
        throw err;
      }
    },

    playPreviousEpisode: async () => {
      const { playback } = get();
      if (getLivePlaybackPosition(playback).positionMs > 5000) {
        await get().seekToMs(0);
        return;
      }
      const idx = playback.currentEpisodeId
        ? playback.queueEpisodeIds.indexOf(playback.currentEpisodeId)
        : -1;
      if (idx > 0) {
        await get().playEpisode(playback.queueEpisodeIds[idx - 1], {
          playlistId: playback.activePlaylistId,
          queueIds: playback.queueEpisodeIds,
          keepQueueEdits: true,
        });
      } else {
        await get().seekToMs(0);
      }
    },

    setPlaybackSpeed: async (rate, saveToCurrentPodcast = false) => {
      // A speed is the podcast's (YouTube's player has its own): an inline video hands back first.
      await leaveInlineVideo();
      const ep = get().episodes.find((e) => e.id === get().playback.currentEpisodeId);
      const mediaType: MediaType = get().playback.activeMediaType;
      const clamped = clampSpeedForMediaType(rate, mediaType);
      const effectiveRate = audioController.applyPlaybackRate(clamped);

      set((s) => ({
        playback: { ...s.playback, playbackSpeed: effectiveRate },
      }));

      if (saveToCurrentPodcast && ep) {
        await get().updatePodcastSettings(ep.podcastId, {
          playbackSpeed: effectiveRate,
        });
      } else if (!saveToCurrentPodcast) {
        // Save global default (clamped to audio range so audio shows stay accurate),
        // without downgrading an active >2.0x video session!
        const nextDefault = Math.min(AUDIO_MAX_SPEED, effectiveRate);
        const nextSettings: GlobalSettings = {
          ...get().settings,
          defaultPlaybackSpeed: nextDefault,
        };
        set({ settings: nextSettings });
        await PineDatabase.saveSettings(nextSettings);
        scheduleCloudBackupSnapshot();
      }
    },

    clearCurrentPodcastSpeedOverride: async () => {
      const ep = get().episodes.find((e) => e.id === get().playback.currentEpisodeId);
      if (!ep) return;
      await get().updatePodcastSettings(ep.podcastId, { playbackSpeed: null });
    },

    cyclePlaybackSpeed: async () => {
      await leaveInlineVideo();
      const { settings, playback, episodes } = get();
      const ep = episodes.find((e) => e.id === playback.currentEpisodeId);
      const basePresets =
        settings.speedCyclePresets.length > 0
          ? settings.speedCyclePresets
          : [1.0, 1.25, 1.5, 1.75, 2.0];
      const presets =
        playback.activeMediaType === 'video'
          ? Array.from(new Set([...basePresets, 2.5, 3.0]))
              .filter((p) => p <= 3.0)
              .sort((a, b) => a - b)
          : basePresets.filter((p) => p <= AUDIO_MAX_SPEED);
      const current = playback.playbackSpeed;
      const nextPreset = presets.find((p) => p > current + 0.01) ?? presets[0] ?? 1.0;

      // Apply to current session + preserve whether this show has a per-podcast override
      const podcast = ep ? get().podcasts.find((p) => p.id === ep.podcastId) : undefined;
      const isPerShow = Boolean(
        podcast &&
          podcast.settings.playbackSpeed !== null &&
          podcast.settings.playbackSpeed !== undefined
      );
      await get().setPlaybackSpeed(nextPreset, isPerShow);
      return nextPreset;
    },

    setSmartSpeedEnabled: async (enabled) => {
      await get().updateGlobalSettings({ smartSpeed: enabled });
    },

    setVoiceBoostEnabled: async (enabled, saveToCurrentPodcast = false) => {
      if (saveToCurrentPodcast) {
        const ep = get().episodes.find((e) => e.id === get().playback.currentEpisodeId);
        if (ep) {
          await get().updatePodcastSettings(ep.podcastId, { voiceBoost: enabled });
          return;
        }
      }
      await get().updateGlobalSettings({ voiceBoost: enabled });
    },

    setSmartSkipMode: async (mode, saveToCurrentPodcast = false) => {
      if (saveToCurrentPodcast) {
        const ep = get().episodes.find((e) => e.id === get().playback.currentEpisodeId);
        if (ep) {
          await get().updatePodcastSettings(ep.podcastId, {
            smartSkipMode: mode,
            smartSkip: mode !== 'off',
          });
        }
      } else {
        await get().updateGlobalSettings({
          smartSkipMode: mode,
          smartSkip: mode !== 'off',
        });
      }

      syncSmartSkipPlaybackState();
    },

    skipActiveAdSegment: async () => {
      const state = get();
      const ep = state.episodes.find((e) => e.id === state.playback.currentEpisodeId);
      if (!ep) return;
      const podcast = state.podcasts.find((p) => p.id === ep.podcastId);
      const livePos = getLivePlaybackPosition(state.playback);
      const effectiveDur = livePos.durationMs || ep.durationMs;
      const posSec = livePos.positionMs / 1000;
      const target =
        state.playback.activeAdSegment ??
        findActiveManualAdSegment(
          posSec,
          getSmartSkipSegmentsForEpisode(ep, podcast, effectiveDur)
        );
      if (!target) return;

      dismissedSmartSkipKeys.add(target.key);
      dismissedSmartSkipRanges.push({
        startSec: target.startSec,
        endSec: target.endSec,
      });
      const targetMs = adSkipTargetMs(ep.id, target.endSec);
      const savedSec = Math.max(1, Math.round(target.endSec - posSec));

      set((s) => ({
        playback: {
          ...s.playback,
          activeAdSegment: null,
          lastSmartSkipNotice: {
            segmentKey: target.key,
            startSec: target.startSec,
            endSec: target.endSec,
            sponsor: target.sponsor,
            savedSec,
            atMs: Date.now(),
          },
        },
      }));
      await seekCurrentTo(targetMs, true);
      recordLog(
        'info',
        'SmartSkip',
        `Manually skipped ${target.sponsor ? `${target.sponsor} ` : ''}ad (${Math.round(target.startSec)}s → ${Math.round(target.endSec)}s).`
      );
    },

    skipActivePossibleAdSegment: async () => {
      const state = get();
      const ep = state.episodes.find((e) => e.id === state.playback.currentEpisodeId);
      if (!ep) return;
      const podcast = state.podcasts.find((p) => p.id === ep.podcastId);
      const livePos = getLivePlaybackPosition(state.playback);
      const effectiveDur = livePos.durationMs || ep.durationMs;
      const posSec = livePos.positionMs / 1000;
      const segments = getSmartSkipSegmentsForEpisode(ep, podcast, effectiveDur);
      const mode = resolveEffectivePlaybackRules(podcast, state.settings, state.playback.activeMediaType).smartSkipMode;
      const currentActive = state.playback.activePossibleAdSegment;
      const target =
        (currentActive &&
          [...smartSkipCachedPossibleSegments, ...segments].find((s) => s.key === currentActive.key)) ??
        findPossibleButtonAd(posSec, segments, mode);
      if (!target) return;

      dismissedSmartSkipKeys.add(target.key);
      dismissedSmartSkipRanges.push({
        startSec: target.startSec,
        endSec: target.endSec,
      });
      const targetMs = adSkipTargetMs(ep.id, target.endSec);
      const savedSec = Math.max(1, Math.round(target.endSec - posSec));

      set((s) => ({
        playback: {
          ...s.playback,
          activePossibleAdSegment: null,
          lastSmartSkipNotice: {
            segmentKey: target.key,
            startSec: target.startSec,
            endSec: target.endSec,
            savedSec,
            atMs: Date.now(),
          },
        },
      }));
      await seekCurrentTo(targetMs, true);
      recordLog(
        'info',
        'SmartSkip',
        `Manually skipped possible ${target.sponsor ? `${target.sponsor} ` : ''}ad (${Math.round(target.startSec)}s → ${Math.round(target.endSec)}s).`
      );
    },

    undoLastSmartSkip: async () => {
      const notice = get().playback.lastSmartSkipNotice;
      if (!notice) return;
      dismissedSmartSkipKeys.add(notice.segmentKey);
      dismissedSmartSkipRanges.push({
        startSec: notice.startSec,
        endSec: notice.endSec,
      });
      set((s) => ({
        playback: {
          ...s.playback,
          lastSmartSkipNotice: null,
        },
      }));
      // Back to the ad's start, which may lie past the feed's length, as its skip did.
      await seekCurrentTo(Math.round(notice.startSec * 1000), true);
    },

    dismissSmartSkipNotice: () => {
      set((s) => ({
        playback: {
          ...s.playback,
          lastSmartSkipNotice: null,
        },
      }));
    },

    toggleContinuousPlayForActiveContext: async () => {
      const { playback, playlists, settings } = get();
      const activePlaylist = playback.activePlaylistId
        ? playlists.find((p) => p.id === playback.activePlaylistId)
        : undefined;
      if (activePlaylist) {
        const next = !activePlaylist.continuousPlay;
        await get().updatePlaylist(activePlaylist.id, { continuousPlay: next });
        return next;
      }
      const next = !settings.continuousPlayback;
      await get().updateGlobalSettings({ continuousPlayback: next });
      return next;
    },

    setSleepTimer: (mode) => {
      // A timer set while an episode ends wins over its auto-advance.
      if (mode.type !== 'off') noteListenerAction();
      // A sleep timer counts the podcast: a YouTube video playing inline hands back first.
      leaveInlineVideo().catch(() => {});
      audioController.restoreBaseVolume();
      chapterSleepArmed = false;
      chapterSleepBoundaryMs = undefined;

      if (mode.type === 'off') {
        latestSleepRemainingMs = null;
        set((s) => ({
          playback: {
            ...s.playback,
            sleepTimer: { type: 'off' },
            sleepRemainingMs: null,
          },
        }));
        return;
      }

      if (mode.type === 'duration') {
        const remaining = Math.max(0, mode.endsAtMs - Date.now());
        latestSleepRemainingMs = remaining;
        set((s) => ({
          playback: {
            ...s.playback,
            sleepTimer: mode,
            sleepRemainingMs: remaining,
          },
        }));
        return;
      }

      if (mode.type === 'end_of_chapter') {
        const ep = get().episodes.find((e) => e.id === get().playback.currentEpisodeId);
        chapterSleepBoundaryMs = ep
          ? nextChapterStart(ep.chapters, getLivePlaybackPosition(get().playback).positionMs)
          : undefined;
        chapterSleepArmed = true;
      }

      set((s) => ({
        playback: {
          ...s.playback,
          sleepTimer: mode,
          sleepRemainingMs: null,
        },
      }));
    },

    extendSleepTimer: (minutes) => {
      const { playback } = get();
      if (playback.sleepTimer.type !== 'duration') return;
      const nextEnds = playback.sleepTimer.endsAtMs + minutes * 60000;
      get().setSleepTimer({
        type: 'duration',
        endsAtMs: nextEnds,
        durationMinutes: playback.sleepTimer.durationMinutes + minutes,
      });
    },

    switchCurrentEpisodeMediaVariant: async (expectedEpisodeId) => {
      // A stale feed control cannot replace the podcast under an inline video.
      if (currentInlineTransport()) return null;
      const state = get();
      const epId = state.playback.currentEpisodeId;
      if (!epId || (expectedEpisodeId !== undefined && epId !== expectedEpisodeId)) return null;
      const episode = state.episodes.find((e) => e.id === epId);
      if (!episode || !episode.alternateMediaUrl || !episode.alternateMediaType) {
        return null;
      }

      const podcast = state.podcasts.find((p) => p.id === episode.podcastId);
      const nextUsingAlternate = !state.playback.usingAlternateMedia;
      // A YouTube or Spotify page an older parse kept as the alternate is never loaded.
      if (nextUsingAlternate && !hasNativeAlternateMedia(episode)) return null;
      const nextMediaType: MediaType = nextUsingAlternate
        ? episode.alternateMediaType
        : episode.mediaType;
      const overrideMediaUrl = nextUsingAlternate
        ? episode.alternateMediaUrl
        : undefined;

      const willUseLocal =
        !nextUsingAlternate &&
        episode.downloadStatus === 'downloaded' &&
        localFileExists(episode.localFileUri);

      const reqId = ++playOrder;
      if (!willUseLocal) {
        const net = await canStreamOnCurrentNetwork(state.settings.wifiOnlyStreaming);
        if (reqId < playRequestCounter) return null;
        if (!net.allowed) {
          throw new Error(net.reason || STREAM_BLOCKED_MESSAGE);
        }
      }

      const startPosMs = getLivePlaybackPosition(state.playback).positionMs;
      // The other variant is another file, maybe shorter: its measured length decides the
      // start, as for a link's time, so a start past its end never finishes the episode.
      const startCheck = startCheckFor({
        start: { startMs: startPosMs, skipIntroApplied: false },
        explicitStartMs: startPosMs,
        episode,
      });
      const wasPlaying = wantsPlayback(state.playback);
      const rules = resolveEffectivePlaybackRules(podcast, state.settings, nextMediaType);
      const feedPassword = podcast?.settings.hasPassword
        ? await SecureSecrets.getPodcastPassword(podcast.id)
        : undefined;
      if (reqId < playRequestCounter || get().playback.currentEpisodeId !== episode.id) return null;

      claimPlayRequest(reqId, 'listener');
      clipOpSeq++;
      lastLoadStartReqId = reqId;
      const loadRes = await audioController
        .loadAndPlay({
          episode,
          podcast,
          feedPassword,
          startPositionMs: startPosMs,
          startCheck,
          playbackRate: rules.playbackSpeed,
          skipForwardSeconds: rules.skipForwardSeconds,
          skipBackwardSeconds: rules.skipBackwardSeconds,
          autoPlay: wasPlaying,
          showLockScreenArtwork: state.settings.lockScreenArtwork,
          remoteMediaSkip: state.settings.remoteMediaSkip,
          volumeAdjustment: state.settings.volumeAdjustment,
          smartSpeed: rules.smartSpeed,
          smartSpeedLevel: state.settings.smartSpeedLevel ?? 'gentle',
          voiceBoost: rules.voiceBoost,
          overrideMediaUrl,
          overrideMediaType: nextMediaType,
          beforeStream: () => streamAllowedNow(() => reqId !== lastLoadStartReqId),
        })
        .catch((err: unknown) => {
          // The controller dropped the failed load; the next Play must load cold. A Pause
          // during the switch does not hand the player over; only a newer load does.
          if (reqId === lastLoadStartReqId) {
            saveAndClearPlaybackGeneration();
            set((s) => ({ playback: { ...s.playback, isPlaying: false, isBuffering: false } }));
          }
          throw err;
        });

      // A Pause during the switch still leaves the player on the new variant: commit it paused.
      const switchOutcome = classifyLoadOutcome({
        superseded: loadRes.superseded,
        requestIsCurrent: reqId === playRequestCounter,
      });
      if (switchOutcome === 'discard') {
        if (!audioController.getActiveEpisodeId()) clearDroppedLoad(reqId);
        return null;
      }
      const keepPlaying = wasPlaying && !loadRes.paused && switchOutcome === 'commit_playing';
      if (!keepPlaying) audioController.pause();
      const postSwitchState = get();
      const postSwitchPod = findPodcastById(postSwitchState.podcasts, episode.podcastId);
      const postSwitchRules = resolveEffectivePlaybackRules(
        postSwitchPod,
        postSwitchState.settings,
        nextMediaType
      );
      audioController.setSmartSpeed(postSwitchRules.smartSpeed);
      audioController.setSmartSpeedLevel(postSwitchState.settings.smartSpeedLevel ?? 'gentle');
      audioController.setVoiceBoost(postSwitchRules.voiceBoost);

      activePlaybackGen = loadRes.generation;
      activeSourceLocalGen = loadRes.playingLocal ? loadRes.generation : 0;
      beginLoadAt(loadRes.generation, loadRes.videoPositionMs ?? startPosMs);
      pendingLocalSwitchEpisodeId = null;
      latestSmartSpeedTrimming = false;
      stickyPlaybackError = false;
      set((s) => ({
        playback: {
          ...s.playback,
          activeMediaType: nextMediaType,
          usingAlternateMedia: nextUsingAlternate,
          playbackSpeed: loadRes.effectiveRate,
          smartSpeedTrimming: false,
          isPlaying: keepPlaying,
          isBuffering: keepPlaying && !willUseLocal,
          playbackError: null,
        },
      }));

      recordLog(
        'info',
        'Playback',
        `Switched "${episode.title}" stream to ${nextMediaType.toUpperCase()} at ${Math.round(startPosMs / 1000)}s.`
      );
      // Back on the primary audio, a download that finished meanwhile now plays: read it.
      loadChapters(episode.id).catch(() => {});
      return nextMediaType;
    },

    // --- Automatic OS Cloud Backup (iOS iCloud Backup & Android Google Auto Backup) ---
    setCloudBackupCategoryEnabled: async (category, enabled) => {
      const cur = get().settings;
      const nextCloudBackup: CloudBackupConfig = {
        ...cur.cloudBackup,
        [category]: {
          ...cur.cloudBackup[category],
          enabled,
        },
      };
      const nextSettings: GlobalSettings = {
        ...cur,
        cloudBackup: nextCloudBackup,
      };
      set({ settings: nextSettings });
      await PineDatabase.saveSettings(nextSettings);
      await persistCloudBackupSnapshotNow({ updateSettingsState: true });
    },

    runCloudBackupNow: async () => {
      const res = await persistCloudBackupSnapshotNow({ updateSettingsState: true });
      recordLog(
        'info',
        'CloudBackup',
        res.written
          ? `Updated OS cloud recovery snapshot (${formatKilobytes(res.sizeBytes)}).`
          : 'All cloud backup categories are disabled.'
      );
      return res;
    },

    restoreFromCloudBackupSnapshot: async () => {
      const snap = await readCloudBackupSnapshot();
      if (!snap) {
        return { podcastsRestored: 0, podcastsSkipped: 0, podcastsDeferred: 0, playlistsRestored: 0, episodeStatesApplied: 0 };
      }

      // Guard against intermediate debounced backup writes clobbering `pine_cloud_backup.json` mid-restore!
      cloudBackupRestoreInFlight = true;
      if (cloudBackupDebounceTimer) {
        clearTimeout(cloudBackupDebounceTimer);
        cloudBackupDebounceTimer = null;
      }

      try {
        const now = Date.now();
        const prevSettings = get().settings;
        let podcastsRestored = 0;
        let podcastsSkipped = 0;
        let podcastsDeferred = 0;
        // A skipped show's address, to the moved show's that holds its id.
        const skippedShows = new Map<string, string | undefined>();
        let playlistsRestored = 0;
        let episodeStatesApplied = 0;
        // Their first downloads wait until the restored episode states apply (step 4).
        const newlySubscribedIds = new Set<string>();

        const restoredFlags = {
          settings: false,
          episodes: false,
          podcasts: false,
          playlists: false,
        };

        // 0. Restore the Pine Notes anonymous credit key if present in cloud snapshot
        await restoreNotesCreditKeyFromSnapshot(snap.notesCreditKey);

        // 1. Settings (preserving this device's P2P identity/key; never leak old gPodder password onto a different server/account)
        if (snap.categories.settings?.included && snap.settings) {
          const incomingCb = snap.settings.cloudBackup ?? prevSettings.cloudBackup;
          const incomingGPodder = snap.settings.gpodder;
          const sameGPodderIdentity =
            canonicalizeGPodderServerUrl(incomingGPodder?.serverUrl ?? '') ===
              canonicalizeGPodderServerUrl(prevSettings.gpodder.serverUrl) &&
            (incomingGPodder?.username ?? '').trim() ===
              (prevSettings.gpodder.username ?? '').trim();
          if (!sameGPodderIdentity) {
            await SecureSecrets.setGPodderPassword(undefined);
          }
          await get().updateGlobalSettings({
            ...snap.settings,
            cloudBackup: {
              settings: {
                ...prevSettings.cloudBackup.settings,
                enabled: incomingCb.settings?.enabled ?? true,
                lastRestoredAt: now,
              },
              episodes: {
                ...prevSettings.cloudBackup.episodes,
                enabled: incomingCb.episodes?.enabled ?? true,
              },
              podcasts: {
                ...prevSettings.cloudBackup.podcasts,
                enabled: incomingCb.podcasts?.enabled ?? true,
              },
              playlists: {
                ...prevSettings.cloudBackup.playlists,
                enabled: incomingCb.playlists?.enabled ?? true,
              },
            },
            pearSync: prevSettings.pearSync,
            gpodder: {
              ...prevSettings.gpodder,
              ...(incomingGPodder ?? {}),
              enabled: sameGPodderIdentity
                ? (incomingGPodder?.enabled ?? prevSettings.gpodder.enabled)
                : false,
              hasPassword: sameGPodderIdentity ? prevSettings.gpodder.hasPassword : false,
              lastSyncedAt: sameGPodderIdentity
                ? (incomingGPodder?.lastSyncedAt ?? prevSettings.gpodder.lastSyncedAt)
                : null,
              lastSubscriptionsTimestamp: sameGPodderIdentity
                ? (incomingGPodder?.lastSubscriptionsTimestamp ??
                  prevSettings.gpodder.lastSubscriptionsTimestamp)
                : 0,
              lastActionsTimestamp: sameGPodderIdentity
                ? (incomingGPodder?.lastActionsTimestamp ??
                  prevSettings.gpodder.lastActionsTimestamp)
                : 0,
            },
          });
          restoredFlags.settings = true;
        }

        // 2. Playlists (merge by ID, keeping built-ins intact)
        if (snap.categories.playlists?.included && Array.isArray(snap.playlists)) {
          const existingPlMap = new Map(get().playlists.map((p) => [p.id, p]));
          for (const pl of snap.playlists) {
            existingPlMap.set(pl.id, pl);
            await PineDatabase.upsertPlaylist(pl);
            playlistsRestored++;
          }
          set({
            playlists: Array.from(existingPlMap.values()).sort(
              (a, b) => a.displayOrder - b.displayOrder
            ),
          });
          restoredFlags.playlists = playlistsRestored > 0;
        }

        // 3. Podcasts (restore in parallel batches of 4, falling back to cached metadata if offline)
        if (snap.categories.podcasts?.included && Array.isArray(snap.podcasts)) {
          // Each record with the id it listed: a filled-in one names the show at its address now.
          const targets = snap.podcasts
            .map((pod, index) => ({ pod, listedId: snap.listedPodcastIds?.[index] }))
            .filter(({ pod }) => !pod.isImportedMedia);
          const backupFeedUrls = feedUrlsOfRestoredShows(targets.map(({ pod }) => pod));
          const claimedFallbackIds = new Map<string, string>();
          const claimedFallbackFeeds = new Set<string>();
          for (let i = 0; i < targets.length; i += 4) {
            const batch = targets.slice(i, i + 4);
            await Promise.allSettled(
              batch.map(async ({ pod, listedId }) => {
                const cleanUrl = normalizeFeedUrl(pod.feedUrl);
                if (!cleanUrl) return;
                const existingPod = get().podcasts.find(
                  (p) => normalizeFeedUrl(p.feedUrl) === cleanUrl
                );
                const mergedSettings = restoredPodcastSettings(pod.settings, existingPod?.settings);
                const anchors = restoredShowAnchors(pod);
                try {
                  const subscribed = await get().subscribeToFeed(cleanUrl, undefined, {
                    suppressSyncDelta: true,
                    fallbackArtworkUrl: pod.artworkUrl,
                    skipAutoDownload: true,
                    remoteSubscribedAt: anchors.remoteSubscribedAt,
                    remotePeerSubscribedAt: anchors.remotePeerSubscribedAt,
                    restoredLogin: { username: mergedSettings.username, hasPassword: mergedSettings.hasPassword },
                    deferListing: true,
                  });
                  if (!existingPod || !isSubscribedShow(existingPod)) newlySubscribedIds.add(subscribed.id);
                  await get().updatePodcastSettings(subscribed.id, mergedSettings, undefined, {
                    fromRemote: true,
                    remoteUpdatedAt: anchors.remoteUpdatedAt,
                  });
                  podcastsRestored++;
                } catch (error) {
                  if (isMembershipNotSaved(error)) {
                    // The show is here already; it stays as it was, and is not counted.
                    recordLog('warn', 'CloudBackup', MEMBERSHIP_NOT_RESTORED_LOG);
                    return;
                  }
                  // Its saved record would overwrite the moved show too, so nothing is written.
                  if (isReusedFeedAddressError(error)) {
                    podcastsSkipped++;
                    skippedShows.set(cleanUrl, skippedShowStatesTarget(listedId, error, backupFeedUrls));
                    return;
                  }
                  const fb = await checkOfflineRestoreFallback({
                    pod,
                    cleanUrl,
                    existingPod,
                    mergedSettings,
                    remoteUpdatedAt: anchors.remoteUpdatedAt,
                    claimedFallbackIds,
                    claimedFallbackFeeds,
                  });
                  if (fb.kind === 'updated_existing') { await consumeDeferredSubscription(cleanUrl); podcastsRestored++; return; }
                  if (fb.kind === 'skip_duplicate') {
                    const saved = findPodcastByFeedUrl(cleanUrl);
                    if (saved && !isSubscribedShow(saved)) {
                      deferredSubscriptions.set(cleanUrl, deferSubscription(pod, saved.id, get().episodes,
                        snap.categories.playlists?.included ? snap.playlists ?? [] : []));
                      podcastsDeferred++;
                    }
                    return;
                  }
                  if (fb.kind === 'reused') {
                    podcastsSkipped++;
                    skippedShows.set(cleanUrl, skippedShowStatesTarget(listedId, fb.movedShow, backupFeedUrls));
                    return;
                  }
                  const fallbackPod: Podcast = {
                    ...pod,
                    id: fb.fallbackId,
                    feedUrl: cleanUrl,
                    peerSubscribedAt: anchors.remotePeerSubscribedAt,
                    settings: mergedSettings,
                    awaitingFirstEpisodes: true,
                  };
                  await PineDatabase.upsertPodcast(fallbackPod);
                  await consumeDeferredSubscription(cleanUrl);
                  set((s) => ({
                    podcasts: s.podcasts.some(
                      (p) => p.id === fallbackPod.id || normalizeFeedUrl(p.feedUrl) === cleanUrl
                    )
                      ? s.podcasts
                      : [...s.podcasts, fallbackPod],
                  }));
                  podcastsRestored++;
                }
              })
            );
          }
          if (podcastsDeferred) {
            await PineDatabase.saveDeferredSubscriptions([...deferredSubscriptions.values()]);
          }
          restoredFlags.podcasts = podcastsRestored > 0;
        }

        // 4. Episodes (play progress, played state, stars & bookmarks). States whose
        // episode is not in the library yet wait and apply after the next refresh.
        if (snap.categories.episodes?.included && Array.isArray(snap.episodeStates)) {
          episodeStatesApplied = await applyRestoredEpisodeStates(snap.episodeStates, skippedShows);
          restoredFlags.episodes = episodeStatesApplied > 0;
        }
        commitRefreshedQueue();
        // A played episode is not downloaded, and one in progress counts as listened to.
        // One batch of listing questions before any restored show downloads (ADR-047).
        await waitForFeedListings(get().podcasts.filter((p) => newlySubscribedIds.has(p.id)));
        for (const podcastId of newlySubscribedIds) startInitialSubscribeDownloads(podcastId);

        // Stamp lastRestoredAt on all restored categories
        const latestSettings = get().settings;
        const stampedSettings: GlobalSettings = {
          ...latestSettings,
          cloudBackup: {
            settings: {
              ...latestSettings.cloudBackup.settings,
              lastRestoredAt: restoredFlags.settings
                ? now
                : latestSettings.cloudBackup.settings.lastRestoredAt,
            },
            episodes: {
              ...latestSettings.cloudBackup.episodes,
              lastRestoredAt: restoredFlags.episodes
                ? now
                : latestSettings.cloudBackup.episodes.lastRestoredAt,
            },
            podcasts: {
              ...latestSettings.cloudBackup.podcasts,
              lastRestoredAt: restoredFlags.podcasts
                ? now
                : latestSettings.cloudBackup.podcasts.lastRestoredAt,
            },
            playlists: {
              ...latestSettings.cloudBackup.playlists,
              lastRestoredAt: restoredFlags.playlists
                ? now
                : latestSettings.cloudBackup.playlists.lastRestoredAt,
            },
          },
        };
        set({ settings: stampedSettings });
        await PineDatabase.saveSettings(stampedSettings);

        // Leave the original for retry. Later backups carry the deferred subscription records.
        if (!podcastsDeferred) await persistCloudBackupSnapshotNow({ updateSettingsState: true }).catch(() => {});

        syncAppIconBadge();
        recordLog(
          'info',
          'CloudBackup',
          `Restored cloud backup (${podcastsRestored} shows, ${podcastsSkipped} skipped, ${podcastsDeferred} awaiting retry, ${playlistsRestored} playlists, ${episodeStatesApplied} episodes).`
        );
        return { podcastsRestored, podcastsSkipped, podcastsDeferred, playlistsRestored, episodeStatesApplied };
      } finally {
        cloudBackupRestoreInFlight = false;
      }
    },

    restoreFromOsCloudBackup: async () => {
      return get().restoreFromCloudBackupSnapshot();
    },

    // --- Pear / Holepunch Zero-Server P2P Sync ---
    createPearSyncGroup: async () => {
      const syncKey = generatePearSyncKey();
      const s = get();
      const snap = buildLocalPearSnapshot({
        deviceId: s.settings.pearSync.deviceId,
        podcasts: s.podcasts,
        episodes: episodesWithLivePosition(),
        playlists: s.playlists,
        tombstones: s.tombstones,
      });

      const started = await pearSyncClient.start({
        syncKey,
        deviceId: s.settings.pearSync.deviceId,
        snapshot: snap,
      });
      if (!started) {
        const errMsg =
          pearSyncClient.getState().lastError ||
          'Pear / Holepunch native runtime is not available in this build.';
        throw new Error(errMsg);
      }

      await SecureSecrets.setPearSyncKey(syncKey);
      await get().updateGlobalSettings({
        pearSync: {
          ...get().settings.pearSync,
          enabled: true,
          hasSyncKey: true,
        },
      });

      recordLog('info', 'PearSync', 'Created new Holepunch P2P sync group.');
      return {
        syncKey,
        pairingLink: formatPearPairingLink(syncKey),
      };
    },

    joinPearSyncGroup: async (keyOrLink) => {
      const syncKey = parsePearPairingInput(keyOrLink);
      const s = get();
      const snap = buildLocalPearSnapshot({
        deviceId: s.settings.pearSync.deviceId,
        podcasts: s.podcasts,
        episodes: episodesWithLivePosition(),
        playlists: s.playlists,
        tombstones: s.tombstones,
      });

      const started = await pearSyncClient.start({
        syncKey,
        deviceId: s.settings.pearSync.deviceId,
        snapshot: snap,
      });
      if (!started) {
        const errMsg =
          pearSyncClient.getState().lastError ||
          'Pear / Holepunch native runtime is not available in this build.';
        throw new Error(errMsg);
      }

      await SecureSecrets.setPearSyncKey(syncKey);
      await get().updateGlobalSettings({
        pearSync: {
          ...get().settings.pearSync,
          enabled: true,
          hasSyncKey: true,
        },
      });
      pearSyncClient.requestSync();
      recordLog('info', 'PearSync', 'Joined Holepunch P2P sync group.');
    },

    triggerPearSyncNow: async () => {
      const s = get();
      const key = await SecureSecrets.getPearSyncKey();
      if (!key) {
        throw new Error('No Pear sync key configured. Create or join a sync group first.');
      }
      const snap = buildLocalPearSnapshot({
        deviceId: s.settings.pearSync.deviceId,
        podcasts: s.podcasts,
        episodes: episodesWithLivePosition(),
        playlists: s.playlists,
        tombstones: s.tombstones,
      });
      const st = pearSyncClient.getState().status;
      if (st === 'disconnected' || st === 'unavailable' || !pearSyncClient.isSessionActive()) {
        const started = await pearSyncClient.start({
          syncKey: key,
          deviceId: s.settings.pearSync.deviceId,
          snapshot: snap,
        });
        if (!started) {
          throw new Error(
            pearSyncClient.getState().lastError ||
              'Pear / Holepunch sync runtime could not start.'
          );
        }
      } else {
        if (pearSyncClient.isSuspended()) {
          pearSyncClient.resume();
        }
        pearSyncClient.pushSnapshot(snap);
        pearSyncClient.requestSync();
      }
      pearPushPendingOnResume = false;
    },

    leavePearSyncGroup: async () => {
      if (pearPushDebounceTimer) {
        clearTimeout(pearPushDebounceTimer);
        pearPushDebounceTimer = null;
      }
      pearPushPendingOnResume = false;
      await pearSyncClient.terminate();
      deletePearStorageDirectory();
      await SecureSecrets.setPearSyncKey(undefined);
      await get().updateGlobalSettings({
        pearSync: {
          ...get().settings.pearSync,
          enabled: false,
          hasSyncKey: false,
        },
      });
      recordLog('info', 'PearSync', 'Left Holepunch P2P sync group.');
    },

    getPearSyncKeyForDisplay: async () => {
      return (await SecureSecrets.getPearSyncKey()) ?? null;
    },

    updateGlobalSettings: async (patch) => {
      const prev = get().settings;
      const nextSavedSec =
        patch.smartSpeedSavedSeconds !== undefined
          ? Math.max(0, Math.round(patch.smartSpeedSavedSeconds))
          : get().smartSpeedSavedSeconds;
      const next: GlobalSettings = {
        ...prev,
        ...patch,
        smartSpeedSavedSeconds: nextSavedSec,
        // A cloud restore passes its stored settings through here unchecked.
        smartSpeedLevel: normalizeSmartSpeedLevel(patch.smartSpeedLevel ?? prev.smartSpeedLevel),
        // A restore without sizes (an older backup) keeps them; a broken value snaps to steps.
        textSizes: patchedTextSizes(patch.textSizes, prev.textSizes),
        cloudBackup: patch.cloudBackup
          ? {
              settings: {
                ...prev.cloudBackup.settings,
                ...(patch.cloudBackup.settings ?? {}),
              },
              episodes: {
                ...prev.cloudBackup.episodes,
                ...(patch.cloudBackup.episodes ?? {}),
              },
              podcasts: {
                ...prev.cloudBackup.podcasts,
                ...(patch.cloudBackup.podcasts ?? {}),
              },
              playlists: {
                ...prev.cloudBackup.playlists,
                ...(patch.cloudBackup.playlists ?? {}),
              },
            }
          : prev.cloudBackup,
        pearSync: patch.pearSync
          ? { ...prev.pearSync, ...patch.pearSync }
          : prev.pearSync,
        gpodder: patch.gpodder
          ? { ...prev.gpodder, ...patch.gpodder }
          : prev.gpodder,
      };
      set({
        settings: next,
        ...(patch.smartSpeedSavedSeconds !== undefined
          ? { smartSpeedSavedSeconds: nextSavedSec }
          : {}),
      });
      await PineDatabase.saveSettings(next);
      // Priority Play on or off changes the queue Next plays from: Up Next follows (R5).
      if (patch.priorityPlay !== undefined && patch.priorityPlay !== prev.priorityPlay) {
        commitRefreshedQueue();
      }
      if (patch.smartSpeedSavedSeconds !== undefined) {
        smartSpeedSavedDirty = false;
        lastSmartSpeedDbWriteAt = Date.now();
        await PineDatabase.saveSmartSpeedSavedSeconds(nextSavedSec).catch(() => {});
      }
      if (shouldScheduleCloudBackupForSettingsChange(prev, next, patch)) {
        scheduleCloudBackupSnapshot();
      }

      if (patch.autoRefreshIntervalMinutes !== undefined) {
        syncBackgroundRefreshRegistration(next.autoRefreshIntervalMinutes).catch(
          () => {}
        );
      }

      // Recompute nextRefreshAt immediately when interval or adaptive cadence changes
      if (
        patch.autoRefreshIntervalMinutes !== undefined ||
        patch.adaptiveRefreshEnabled !== undefined
      ) {
        const now = Date.now();
        const epsByPod = new Map<string, Episode[]>();
        for (const ep of get().episodes) {
          const list = epsByPod.get(ep.podcastId);
          if (list) list.push(ep);
          else epsByPod.set(ep.podcastId, [ep]);
        }
        const updatedPods: Podcast[] = [];
        const nextPods = get().podcasts.map((pod) => {
          if (!syncsAsSubscription(pod) || (pod.consecutiveErrors ?? 0) > 0) return pod;
          const schedule = computeNextRefreshAtSuccess({
            podcastEpisodes: epsByPod.get(pod.id) ?? [],
            baseIntervalMinutes: next.autoRefreshIntervalMinutes,
            adaptiveEnabled: next.adaptiveRefreshEnabled,
            nowMs: pod.lastRefreshedAt || now,
          });
          const touched: Podcast = {
            ...pod,
            nextRefreshAt: schedule.nextRefreshAt,
            estimatedCadenceMs: schedule.estimatedCadenceMs,
          };
          updatedPods.push(touched);
          return touched;
        });
        if (updatedPods.length > 0) {
          set({ podcasts: nextPods });
          for (const pod of updatedPods) {
            PineDatabase.upsertPodcast(pod).catch(() => {});
          }
        }
      }

      if (patch.concurrentDownloads !== undefined) {
        setMaxConcurrentDownloads(next.concurrentDownloads);
      }

      if (patch.volumeAdjustment !== undefined) {
        audioController.setVolumeAdjustment(next.volumeAdjustment);
      }

      if (patch.smartSpeed !== undefined) {
        const curEp = findEpisodeById(get().episodes, get().playback.currentEpisodeId);
        const curPod = curEp
          ? findPodcastById(get().podcasts, curEp.podcastId)
          : undefined;
        const effectiveSmartSpeed =
          resolveEffectivePlaybackRules(curPod, next, get().playback.activeMediaType).smartSpeed;
        // Checks only: Android's audio access is asked from the Smart Speed switch alone.
        audioController.setSmartSpeed(effectiveSmartSpeed);
        if (!effectiveSmartSpeed) {
          latestSmartSpeedTrimming = false;
          set((s) => ({ playback: { ...s.playback, smartSpeedTrimming: false } }));
        }
      }

      if (patch.smartSpeedLevel !== undefined) {
        audioController.setSmartSpeedLevel(next.smartSpeedLevel);
      }

      if (patch.voiceBoost !== undefined) {
        const curEp = findEpisodeById(get().episodes, get().playback.currentEpisodeId);
        const curPod = curEp
          ? findPodcastById(get().podcasts, curEp.podcastId)
          : undefined;
        const effectiveVoiceBoost = curPod?.settings.voiceBoost ?? next.voiceBoost;
        audioController.setVoiceBoost(effectiveVoiceBoost);
      }

      if (patch.showTabBadges !== undefined) {
        syncAppIconBadge({
          immediate: true,
          forceClearWhenDisabled: !next.showTabBadges,
        });
      }

      if (patch.wifiOnlyStreaming === true) {
        const streamNet = await canStreamOnCurrentNetwork(true);
        if (!streamNet.allowed) {
          pauseActiveStreamForWifiPolicy(
            streamNet.reason ||
              'Streaming paused because Stream on Wi-Fi Only is enabled.'
          );
        }
      }

      if (patch.wifiOnlyDownloads !== undefined) {
        const net = await canDownloadOnCurrentNetwork(next.wifiOnlyDownloads);
        const block: NetworkBlockKind = net.allowed
          ? 'none'
          : net.offline
            ? 'offline'
            : 'wifi_only';
        if (get().networkBlockKind !== block) {
          set({ networkBlockKind: block });
        }
        if (next.wifiOnlyDownloads && block !== 'none') {
          pauseActiveDownloadsBackToQueue('network', block).catch(() => {});
        }
      }

      // Immediately drain queued downloads when restrictions are lifted or concurrency grows!
      const shouldDrainQueue =
        (patch.wifiOnlyDownloads !== undefined && !next.wifiOnlyDownloads) ||
        (patch.downloadQueuePaused !== undefined && !next.downloadQueuePaused) ||
        (patch.concurrentDownloads !== undefined &&
          next.concurrentDownloads > prev.concurrentDownloads);
      if (shouldDrainQueue) {
        get().drainQueuedDownloads().catch(() => {});
      }

      if (patch.smartSkipMode !== undefined || patch.smartSkip !== undefined) {
        syncSmartSkipPlaybackState();
      }

      if (
        patch.episodesToKeepDefault !== undefined ||
        patch.autoDeletePlayedDefault !== undefined
      ) {
        get().runRetentionCleanupAll().catch(() => {});
      }

      const defaultSpeedChanged =
        patch.defaultPlaybackSpeed !== undefined &&
        next.defaultPlaybackSpeed !== prev.defaultPlaybackSpeed;
      const explicitSpeedNeedsCheck =
        patch.defaultPlaybackSpeed !== undefined &&
        (defaultSpeedChanged ||
          (get().playback.currentEpisodeId !== null &&
            get().playback.playbackSpeed !== next.defaultPlaybackSpeed));
      const lockScreenOptionsChanged =
        (patch.skipForwardSeconds !== undefined &&
          next.skipForwardSeconds !== prev.skipForwardSeconds) ||
        (patch.skipBackwardSeconds !== undefined &&
          next.skipBackwardSeconds !== prev.skipBackwardSeconds) ||
        (patch.lockScreenArtwork !== undefined &&
          next.lockScreenArtwork !== prev.lockScreenArtwork) ||
        (patch.remoteMediaSkip !== undefined &&
          next.remoteMediaSkip !== prev.remoteMediaSkip);

      if (explicitSpeedNeedsCheck || lockScreenOptionsChanged) {
        const curEp = findEpisodeById(get().episodes, get().playback.currentEpisodeId);
        if (curEp) {
          const podcast = findPodcastById(get().podcasts, curEp.podcastId);
          const rules = resolveEffectivePlaybackRules(
            podcast,
            next,
            get().playback.activeMediaType
          );
          if (
            explicitSpeedNeedsCheck &&
            (podcast?.settings.playbackSpeed === null ||
              podcast?.settings.playbackSpeed === undefined) &&
            (defaultSpeedChanged || get().playback.playbackSpeed !== rules.playbackSpeed)
          ) {
            const appliedRate = audioController.applyPlaybackRate(rules.playbackSpeed);
            set((s) => ({ playback: { ...s.playback, playbackSpeed: appliedRate } }));
          }
          if (lockScreenOptionsChanged) {
            audioController.updateLockScreenOptions(
              curEp,
              podcast,
              rules.skipForwardSeconds,
              rules.skipBackwardSeconds,
              {
                showLockScreenArtwork: next.lockScreenArtwork,
                remoteMediaSkip: next.remoteMediaSkip,
              }
            );
          }
        }
      }
    },

    importOpmlXml: async (xml, onProgress) => {
      const entries = parseOpml(xml);
      let imported = 0;
      let skipped = 0;
      let failed = 0;

      const existingUrls = new Set(
        get().podcasts.filter(syncsAsSubscription).map((p) => normalizeFeedUrl(p.feedUrl))
      );

      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const norm = normalizeFeedUrl(entry.xmlUrl);
        if (existingUrls.has(norm)) {
          skipped++;
          onProgress?.(i + 1, entries.length);
          continue;
        }
        try {
          // Pass raw entry.xmlUrl so private-feed credentials embedded in OPML are extracted cleanly!
          // Skip auto-downloading on bulk OPML import so importing dozens of shows never floods storage.
          await get().subscribeToFeed(entry.xmlUrl, undefined, {
            skipAutoDownload: true,
            // Asked once for the whole import (review: Astra F18).
            deferListing: true,
          });
          existingUrls.add(norm);
          imported++;
        } catch {
          failed++;
        }
        onProgress?.(i + 1, entries.length);
      }

      recordLog(
        'info',
        'OPML',
        `OPML import complete: ${imported} added, ${skipped} skipped, ${failed} failed.`
      );
      refreshFeedListings();
      return { imported, skipped, failed };
    },

    exportOpmlXml: () => exportOpml(get().podcasts),

    exportFullBackupJson: () => {
      const { settings, smartSpeedSavedSeconds, podcasts, playlists } = get();
      return serializePineBackup(
        { ...settings, smartSpeedSavedSeconds },
        podcasts,
        episodesWithLivePosition(),
        playlists,
        pendingRestoreStates(pendingEpisodeStates),
        [...deferredSubscriptions.values()]
      );
    },

    importFullBackupJson: async (jsonText) => {
      // Strictly validates the ENTIRE payload up front before touching any state or DB!
      const backup = parsePineBackup(jsonText);

      cloudBackupRestoreInFlight = true;
      if (cloudBackupDebounceTimer) {
        clearTimeout(cloudBackupDebounceTimer);
        cloudBackupDebounceTimer = null;
      }

      try {
        const prevSettings = get().settings;
        const incomingGPodder = backup.settings.gpodder;
        const sameGPodderIdentity =
          canonicalizeGPodderServerUrl(incomingGPodder?.serverUrl ?? '') ===
            canonicalizeGPodderServerUrl(prevSettings.gpodder.serverUrl) &&
          (incomingGPodder?.username ?? '').trim() ===
            (prevSettings.gpodder.username ?? '').trim();

        // Never keep an old password or sync cursors if the backup points to a different server/account!
        if (!sameGPodderIdentity) {
          await SecureSecrets.setGPodderPassword(undefined);
        }

        await get().updateGlobalSettings({
          ...backup.settings,
          pearSync: prevSettings.pearSync, // Preserve device's own P2P identity/key
          gpodder: {
            ...prevSettings.gpodder,
            ...(incomingGPodder ?? {}),
            enabled: sameGPodderIdentity
              ? (incomingGPodder?.enabled ?? prevSettings.gpodder.enabled)
              : false,
            hasPassword: sameGPodderIdentity ? prevSettings.gpodder.hasPassword : false,
            lastSyncedAt: sameGPodderIdentity
              ? (incomingGPodder?.lastSyncedAt ?? prevSettings.gpodder.lastSyncedAt)
              : null,
            lastSubscriptionsTimestamp: sameGPodderIdentity
              ? (incomingGPodder?.lastSubscriptionsTimestamp ??
                prevSettings.gpodder.lastSubscriptionsTimestamp)
              : 0,
            lastActionsTimestamp: sameGPodderIdentity
              ? (incomingGPodder?.lastActionsTimestamp ??
                prevSettings.gpodder.lastActionsTimestamp)
              : 0,
          },
        });

        // Merge playlists by ID (preserves existing user playlists & all built-in playlists!)
        const existingPlMap = new Map(get().playlists.map((p) => [p.id, p]));
        let playlistsRestored = 0;
        for (const pl of backup.playlists) {
          existingPlMap.set(pl.id, pl);
          await PineDatabase.upsertPlaylist(pl);
          playlistsRestored++;
        }
        set({
          playlists: Array.from(existingPlMap.values()).sort(
            (a, b) => a.displayOrder - b.displayOrder
          ),
        });

        let podcastsRestored = 0;
        let podcastsSkipped = 0;
        let podcastsDeferred = 0;
        // A skipped show's address, to the moved show's that holds its id.
        const skippedShows = new Map<string, string | undefined>();
        const backupFeedUrls = feedUrlsOfRestoredShows(backup.podcasts);
        for (const [index, pod] of backup.podcasts.entries()) {
          if (pod.isImportedMedia) continue;
          const cleanUrl = normalizeFeedUrl(pod.feedUrl);
          if (!cleanUrl) continue;
          const existingPod = get().podcasts.find(
            (p) => normalizeFeedUrl(p.feedUrl) === cleanUrl
          );
          // Preserve existing private-feed credentials if this show already exists
          const mergedSettings = restoredPodcastSettings(pod.settings, existingPod?.settings);
          const anchors = restoredShowAnchors(pod);
          try {
            const subscribed = await get().subscribeToFeed(cleanUrl, undefined, {
              fallbackArtworkUrl: pod.artworkUrl,
              skipAutoDownload: true,
              remoteSubscribedAt: anchors.remoteSubscribedAt,
              remotePeerSubscribedAt: anchors.remotePeerSubscribedAt,
              restoredLogin: { username: mergedSettings.username, hasPassword: mergedSettings.hasPassword },
              deferListing: true,
            });
            await get().updatePodcastSettings(subscribed.id, mergedSettings, undefined, {
              fromRemote: true,
              remoteUpdatedAt: anchors.remoteUpdatedAt,
            });
            podcastsRestored++;
          } catch (error) {
            if (isMembershipNotSaved(error)) {
              // The show is here already; it stays as it was, and is not counted.
              recordLog('warn', 'Backup', MEMBERSHIP_NOT_RESTORED_LOG);
              continue;
            }
            // Its saved record would overwrite the moved show too, so nothing is written.
            if (isReusedFeedAddressError(error)) {
              podcastsSkipped++;
              // The id the file listed: a filled-in one names the show at this address now.
              const listedId = backup.listedPodcastIds[index];
              skippedShows.set(cleanUrl, skippedShowStatesTarget(listedId, error, backupFeedUrls));
              continue;
            }
            const fb = await checkOfflineRestoreFallback({
              pod,
              cleanUrl,
              existingPod,
              mergedSettings,
              remoteUpdatedAt: anchors.remoteUpdatedAt,
            });
            if (fb.kind === 'updated_existing') { await consumeDeferredSubscription(cleanUrl); podcastsRestored++; continue; }
            if (fb.kind === 'skip_duplicate') {
              const saved = findPodcastByFeedUrl(cleanUrl);
              if (saved?.notSubscribed) {
                deferredSubscriptions.set(cleanUrl, deferSubscription(pod, saved.id, get().episodes, backup.playlists));
                await PineDatabase.saveDeferredSubscriptions([...deferredSubscriptions.values()]);
                podcastsDeferred++;
              }
              continue;
            }
            if (fb.kind === 'reused') {
              podcastsSkipped++;
              const listedId = backup.listedPodcastIds[index];
              skippedShows.set(cleanUrl, skippedShowStatesTarget(listedId, fb.movedShow, backupFeedUrls));
              continue;
            }
            const fallbackPod: Podcast = {
              ...pod,
              id: fb.fallbackId,
              feedUrl: cleanUrl,
              settings: mergedSettings,
              awaitingFirstEpisodes: true,
            };
            await PineDatabase.upsertPodcast(fallbackPod);
            await consumeDeferredSubscription(cleanUrl);
            set((s) => ({
              podcasts: s.podcasts.some(
                (p) => p.id === fallbackPod.id || normalizeFeedUrl(p.feedUrl) === cleanUrl
              )
                ? s.podcasts
                : [...s.podcasts, fallbackPod],
            }));
            podcastsRestored++;
          }
        }

        // States whose episode is not in the library yet wait and apply after a refresh.
        const episodeStatesApplied = await applyRestoredEpisodeStates(backup.episodeStates, skippedShows);
        commitRefreshedQueue();

        const restoredAt = Date.now();
        const latestSettings = get().settings;
        const nextCloudBackup: CloudBackupConfig = {
          settings: { ...latestSettings.cloudBackup.settings, lastRestoredAt: restoredAt },
          episodes: {
            ...latestSettings.cloudBackup.episodes,
            lastRestoredAt:
              episodeStatesApplied > 0
                ? restoredAt
                : latestSettings.cloudBackup.episodes.lastRestoredAt,
          },
          podcasts: {
            ...latestSettings.cloudBackup.podcasts,
            lastRestoredAt:
              podcastsRestored > 0
                ? restoredAt
                : latestSettings.cloudBackup.podcasts.lastRestoredAt,
          },
          playlists: {
            ...latestSettings.cloudBackup.playlists,
            lastRestoredAt:
              playlistsRestored > 0
                ? restoredAt
                : latestSettings.cloudBackup.playlists.lastRestoredAt,
          },
        };
        const stamped: GlobalSettings = {
          ...latestSettings,
          cloudBackup: nextCloudBackup,
        };
        set({ settings: stamped });
        await PineDatabase.saveSettings(stamped);

        schedulePearSnapshotPush();
        recordLog(
          'info',
          'Backup',
          `Restored ${podcastsRestored} shows (${podcastsSkipped} skipped) and ${playlistsRestored} playlists from backup.`
        );
        // One batch of listing questions for the restored shows, their logins already set (ADR-047).
        refreshFeedListings();
        return { podcastsRestored, podcastsSkipped, podcastsDeferred, playlistsRestored };
      } finally {
        cloudBackupRestoreInFlight = false;
        if (!deferredSubscriptions.size) scheduleCloudBackupSnapshot(true);
      }
    },

    // One sync at a time: a second trigger joins the run in flight.
    syncWithGPodder: (options) =>
      gpodderSyncFlight(() => runGPodderSync(Boolean(options?.allowManual))),
  };

  // Every entry that starts a load marks it pending until it settles, however it ends.
  const { playEpisode, playArchivedEpisode, switchCurrentEpisodeMediaVariant } = store;
  store.playEpisode = (episodeId, options) =>
    trackPendingPlay(episodeId, () => playEpisode(episodeId, options));
  store.playArchivedEpisode = (item) =>
    trackPendingPlay(archivePlaybackEpisodeId(item.episodeKey), () => playArchivedEpisode(item));
  store.switchCurrentEpisodeMediaVariant = (expectedEpisodeId) => {
    const episodeId = get().playback.currentEpisodeId;
    if (!episodeId || (expectedEpisodeId !== undefined && episodeId !== expectedEpisodeId)) {
      return Promise.resolve(null);
    }
    return trackPendingPlay(episodeId, () => switchCurrentEpisodeMediaVariant(expectedEpisodeId));
  };
  return store;
});

export function selectPodcastsById(podcasts: Podcast[]): Record<string, Podcast> {
  return buildPodcastsMap(podcasts);
}

export { stableId };

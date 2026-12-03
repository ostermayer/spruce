/**
 * Central Pine State Store (Zustand).
 * Coordinates:
 *  - Serialized SQLite persistence (zero cascade-delete, narrow updates, schema migrations)
 *  - Unified native Audio + Video playback controller with generation-token race protection
 *  - Pear / Holepunch zero-server P2P device sync (primary) + optional gPodder/Nextcloud sync
 *  - Adaptive per-podcast background & cold-start refresh with ETag/304 & local notifications
 *  - Bounded Wi-Fi-aware download queue, retention cleanup, Downcast smart playlists & bookmarks
 */

import { create } from 'zustand';
import {
  AUDIO_MAX_SPEED,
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
  writeCloudBackupSnapshot,
} from '../engine/storage/cloudBackup';
import {
  isValidUnlockReceipt,
  savePersistedUnlockReceipt,
} from '../engine/unlock/zapstoreUnlock';
import {
  buildCaptureInputFromStoreEpisode,
  computeEpisodeKey,
  loadPersistedCreditKey,
  NotesApiError,
  normalizeCreditKey,
  registerNotesWalletBackupCallback,
  savePersistedCreditKey,
  usePineNotesStore,
} from '../engine/notes/notesService';
import { PodcastIndexCredentials } from '../engine/discovery/podcastIndexClient';
import {
  getEnvPodcastIndexCredentials,
  isPrivateFeedUrl,
  lookupFreshPodcastArtwork,
  lookupPodcastIndexValueBlock,
  upgradeArtworkResolution,
} from '../engine/discovery/directoryService';
import {
  fetchAndParseFeed,
  fetchExternalChapters,
} from '../engine/parser/feedParser';
import {
  createBuiltInPlaylists,
  DEFAULT_SMART_RULES,
  evaluatePlaylist,
  sortByPriorityThenNewest,
} from '../engine/playlists/smartPlaylistEngine';
import {
  clampSpeedForMediaType,
  resolveEffectivePlaybackRules,
  selectEpisodesForAutoDownload,
  selectEpisodesForRetentionCleanup,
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
  localFileExists,
  setMaxConcurrentDownloads,
  subscribeToNetworkState,
} from '../engine/downloads/downloadManager';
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
} from '../engine/playback/audioController';
import {
  findActiveManualAdSegment,
  findContainingAdSegment,
  findSmartSkipTarget,
  resolveEpisodeAdSegments,
  SmartSkipDismissedRange,
  SmartSkipNotice,
  SmartSkipRawSegment,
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
  canonicalizeGPodderServerUrl,
  parsePineBackup,
  performGPodderSync,
  serializePineBackup,
} from '../engine/sync/gpodderSync';
import {
  buildLocalPearSnapshot,
  formatPearPairingLink,
  generatePearSyncKey,
  mergePearSnapshots,
  parsePearPairingInput,
  PearSyncSnapshot,
} from '../engine/sync/pearSyncModel';
import { pearSyncClient, PearSwarmStatus } from '../engine/sync/pearSyncClient';
import { registerHapticsEnabledGetter } from '../engine/utils/haptics';
import {
  extractCredentialsFromUrl,
  generateUid,
  normalizeFeedUrl,
  stableId,
} from '../engine/utils/formatters';

export const IMPORTED_MEDIA_PODCAST_ID = 'pod_imported_local_media';

export interface PlaybackState {
  currentEpisodeId: string | null;
  queueEpisodeIds: string[];
  activePlaylistId: string | null;
  activeMediaType: MediaType;
  usingAlternateMedia: boolean;
  videoReadyGen: number;
  isPlaying: boolean;
  isBuffering: boolean;
  positionMs: number;
  durationMs: number;
  playbackSpeed: number;
  volume: number;
  smartSpeedTrimming: boolean;
  sleepTimer: SleepTimerMode;
  sleepRemainingMs: number | null;
  clipEndMs: number | null;
  activeAdSegment: SmartSkipSegment | null;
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
  stats: Record<string, ListeningStatEntry>;
  syncActions: SyncEpisodeAction[];
  subscriptionDeltas: PendingSubscriptionDelta[];
  tombstones: {
    unsubscribedFeeds: Record<string, number>;
    deletedPlaylists: Record<string, number>;
    deletedBookmarks: Record<string, number>;
  };
  logs: DiagnosticLogEntry[];

  // Dedicated high-frequency progress maps so downloads NEVER clone the episodes array
  downloadProgressById: Record<string, number>;
  downloadMetricsById: Record<string, DownloadTransferMetrics>;
  silentStreamCacheById: Record<string, boolean>;
  networkBlockKind: NetworkBlockKind;

  pearRuntime: PearRuntimeState;
  playback: PlaybackState;

  // Initialization & Logging
  initialize: () => Promise<void>;
  addLog: (level: DiagnosticLogEntry['level'], category: string, message: string) => void;
  clearLogs: () => Promise<void>;

  // Subscriptions & Adaptive Feed Refresh
  subscribeToFeed: (
    feedUrl: string,
    credentials?: { username?: string; password?: string },
    options?: {
      suppressSyncDelta?: boolean;
      fallbackArtworkUrl?: string;
      fallbackValueBlock?: ValueBlock;
      skipAutoDownload?: boolean;
    }
  ) => Promise<Podcast>;
  unsubscribeFromPodcast: (
    podcastId: string,
    options?: { suppressSyncDelta?: boolean }
  ) => Promise<void>;
  refreshPodcast: (podcastId: string, force?: boolean) => Promise<{ newCount: number }>;
  refreshDuePodcasts: () => Promise<{ updatedShows: number; newEpisodes: number }>;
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
  reorderPodcastPriorities: (orderedPodcastIds: string[]) => Promise<void>;
  markAllEpisodesPlayed: (podcastId: string, played: boolean) => Promise<void>;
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
    options?: { preservePositionMs?: boolean; skipNotesCapture?: boolean }
  ) => Promise<void>;
  /**
   * Downcast-style Delete on an episode list (Unplayed, Smart Playlists, Podcast Detail):
   * stops playback if current, deletes any local download file, and marks played without
   * triggering paid Notes transcription so the episode clears cleanly from Unplayed.
   */
  dismissEpisode: (episodeId: string) => Promise<void>;
  toggleEpisodeStarred: (episodeId: string) => Promise<void>;
  addBookmark: (episodeId: string, positionMs: number, note: string) => Promise<void>;
  deleteBookmark: (episodeId: string, bookmarkId: string) => Promise<void>;
  loadExternalChaptersForEpisode: (episodeId: string) => Promise<void>;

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
  runRetentionCleanupForPodcast: (
    podcastId: string,
    shieldEpisodeId?: string | null
  ) => Promise<number>;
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
    }
  ) => Promise<void>;
  playEpisodeClip: (
    episodeId: string,
    startMs: number,
    endMs: number
  ) => Promise<void>;
  setActiveClipEndMs: (endMs: number | null) => void;
  playPlaylist: (playlistId: string, startEpisodeId?: string) => Promise<boolean>;
  playNextInQueue: (episodeId: string) => void;
  addToQueueEnd: (episodeId: string) => void;
  removeFromQueue: (episodeId: string) => void;
  togglePlayPause: () => Promise<void>;
  pausePlayback: () => void;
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
  undoLastSmartSkip: () => Promise<void>;
  dismissSmartSkipNotice: () => void;
  setPlayerVolume: (volume: number) => void;
  toggleContinuousPlayForActiveContext: () => Promise<boolean>;
  setSleepTimer: (mode: SleepTimerMode) => void;
  extendSleepTimer: (minutes: number) => void;
  switchCurrentEpisodeMediaVariant: () => Promise<MediaType | null>;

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
    playlistsRestored: number;
    episodeStatesApplied: number;
  }>;
  restoreFromOsCloudBackup: () => Promise<{
    podcastsRestored: number;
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
  ) => Promise<{ podcastsRestored: number; playlistsRestored: number }>;
  syncWithGPodder: (
    options?: { allowManual?: boolean }
  ) => Promise<{ added: number; removed: number; actionsApplied: number }>;
}

// Module-level coordination state
let initInFlightPromise: Promise<void> | null = null;
const inFlightSubscribeByUrl = new Map<string, Promise<Podcast>>();
const inFlightRefreshByPodcast = new Map<string, Promise<{ newCount: number }>>();
const refreshGenByPodcast = new Map<string, number>();
const activeDownloadTokens = new Map<string, number>();
const pendingDownloadClaims = new Set<string>();
let downloadOpCounter = 1;
let drainingQueueInFlight = false;
let pendingDrainRequested = false;
let playRequestCounter = 0;
let clipOpSeq = 0;
let lastKnownNetworkState: SimpleNetworkState | null = null;
let pearMergeChain: Promise<void> = Promise.resolve();
let accumulatedSmartSpeedMs = 0;
let lastSmartSpeedFlushAt = 0;

let activePlaybackGen = 0;
let lastPersistedPosMs = 0;
let lastPosDbWriteAt = 0;
let lastStatTickAt = 0;
let accumulatedStatMs = 0;
let lastStatDbWriteAt = 0;
let pausedAtMs: number | null = null;
let lastChapterIdxForSleep = -1;
let chapterSleepArmed = false;
let finishingGuardEpisodeId: string | null = null;
const notesNotifiedEpisodeIds = new Set<string>();
const v4vRevalidatedPodcastIds = new Set<string>();
let notesListenEpisodeId: string | null = null;
let notesListenAccumulatedMs = 0;
let notesListenLastTickAt = 0;
let smartSkipEpisodeId: string | null = null;
const dismissedSmartSkipKeys = new Set<string>();
let dismissedSmartSkipRanges: SmartSkipDismissedRange[] = [];
let smartSkipCacheKey = '';
let smartSkipLastExactAdRef: unknown = null;
let smartSkipLastAdCacheRef: unknown = null;
let smartSkipLastNoteAdRef: unknown = null;
let smartSkipCachedSegments: SmartSkipSegment[] = [];
let thresholdFiredForEpisodeId: string | null = null;
let archiveFallbackTriedForGen = 0;
let usingArchivedMediaForGen = 0;
let pearPushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let cloudBackupDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let cloudBackupWriteChain: Promise<unknown> = Promise.resolve();
let cloudBackupRestoreInFlight = false;
let sessionSaveTimer: ReturnType<typeof setTimeout> | null = null;
let wifiUnsubscribe: (() => void) | null = null;

function buildPodcastsMap(podcasts: Podcast[]): Record<string, Podcast> {
  const map: Record<string, Podcast> = {};
  for (const p of podcasts) map[p.id] = p;
  return map;
}

export const usePineStore = create<PineStoreState>((set, get) => {
  registerHapticsEnabledGetter(() => get().settings.hapticFeedback);
  registerNotesWalletBackupCallback(() => {
    scheduleCloudBackupSnapshot(true);
  });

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
      }).catch(() => {});
    }, 300);
  };

  const schedulePearSnapshotPush = () => {
    const state = get();
    if (!state.settings.pearSync.enabled || !state.settings.pearSync.hasSyncKey) return;
    if (pearPushDebounceTimer) clearTimeout(pearPushDebounceTimer);
    pearPushDebounceTimer = setTimeout(() => {
      const s = get();
      if (!s.settings.pearSync.enabled) return;
      const snap = buildLocalPearSnapshot({
        deviceId: s.settings.pearSync.deviceId,
        podcasts: s.podcasts,
        episodes: s.episodes,
        playlists: s.playlists,
        tombstones: s.tombstones,
      });
      pearSyncClient.pushSnapshot(snap);
    }, 900);
  };

  const persistCloudBackupSnapshotNow = async (): Promise<{
    backedUpAt: number;
    sizeBytes: number;
    written: boolean;
  }> => {
    const run = async () => {
      const s = get();
      const result = await writeCloudBackupSnapshot({
        deviceId: s.settings.pearSync.deviceId,
        settings: s.settings,
        podcasts: s.podcasts,
        episodes: s.episodes,
        playlists: s.playlists,
      });

      if (result.written) {
        const cur = get().settings;
        const cb = cur.cloudBackup;
        const nextCloudBackup: CloudBackupConfig = {
          settings: {
            ...cb.settings,
            lastBackedUpAt: cb.settings.enabled
              ? result.backedUpAt
              : cb.settings.lastBackedUpAt,
          },
          episodes: {
            ...cb.episodes,
            lastBackedUpAt: cb.episodes.enabled
              ? result.backedUpAt
              : cb.episodes.lastBackedUpAt,
          },
          podcasts: {
            ...cb.podcasts,
            lastBackedUpAt: cb.podcasts.enabled
              ? result.backedUpAt
              : cb.podcasts.lastBackedUpAt,
          },
          playlists: {
            ...cb.playlists,
            lastBackedUpAt: cb.playlists.enabled
              ? result.backedUpAt
              : cb.playlists.lastBackedUpAt,
          },
        };
        const nextSettings: GlobalSettings = {
          ...cur,
          cloudBackup: nextCloudBackup,
        };
        set({ settings: nextSettings });
        await PineDatabase.saveSettings(nextSettings).catch(() => {});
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
      persistCloudBackupSnapshotNow().catch(() => {});
      return;
    }
    cloudBackupDebounceTimer = setTimeout(() => {
      cloudBackupDebounceTimer = null;
      if (cloudBackupRestoreInFlight) return;
      persistCloudBackupSnapshotNow().catch(() => {});
    }, 1500);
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
        let updatedToPersist: Podcast | null = null;
        const now = Date.now();
        set((s) => {
          const live = s.podcasts.find((p) => p.id === podcastId);
          if (!live || live.artworkUrl?.trim()) return s;
          const patched: Podcast = {
            ...live,
            artworkUrl: freshArt,
            artworkUpdatedAt: now,
          };
          updatedToPersist = patched;
          return {
            podcasts: s.podcasts.map((p) => (p.id === podcastId ? patched : p)),
            artworkCacheEpoch: s.artworkCacheEpoch + 1,
          };
        });
        if (updatedToPersist) {
          await PineDatabase.upsertPodcast(updatedToPersist);
        }
      })
      .catch(() => {});
  };

  const backfillPodcastValueBlockAsync = (
    podcastId: string,
    feedUrl: string,
    settings?: { username?: string; hasPassword?: boolean }
  ) => {
    if (isPrivateFeedUrl(feedUrl, settings)) return;
    get()
      .getPodcastIndexCredentials()
      .then((creds) =>
        lookupPodcastIndexValueBlock(feedUrl, {
          podcastIndexCreds: creds,
          settings,
        })
      )
      .then(async (piValueBlock) => {
        if (!piValueBlock) return;
        let updatedToPersist: Podcast | null = null;
        set((s) => {
          const live = s.podcasts.find((p) => p.id === podcastId);
          if (!live || live.valueBlock) return s;
          const patched: Podcast = {
            ...live,
            valueBlock: piValueBlock,
          };
          updatedToPersist = patched;
          return {
            podcasts: s.podcasts.map((p) => (p.id === podcastId ? patched : p)),
          };
        });
        if (updatedToPersist) {
          await PineDatabase.upsertPodcast(updatedToPersist);
        }
      })
      .catch(() => {});
  };

  const enqueueGPodderAction = (
    podcast: Podcast | undefined,
    episode: Episode,
    action: SyncEpisodeAction['action'],
    startedSec?: number,
    positionSec?: number,
    totalSec?: number
  ) => {
    const { settings } = get();
    if (!settings.gpodder.enabled || !podcast || podcast.isImportedMedia) return;
    // Coalesce repeated play actions for the same episode
    const item: SyncEpisodeAction = {
      id: action === 'play' ? `sync_play_${episode.id}` : generateUid('sync'),
      podcastUrl: podcast.feedUrl,
      episodeUrl: episode.mediaUrl,
      guid: episode.guid,
      action,
      timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, ''),
      started: startedSec,
      position: positionSec,
      total: totalSec,
      synced: false,
    };
    set((s) => ({
      syncActions: [
        ...s.syncActions.filter((existing) => existing.id !== item.id),
        item,
      ],
    }));
    PineDatabase.enqueueSyncAction(item).catch(() => {});
  };

  const flushListeningStats = (podcastId: string, forceDb = false) => {
    const wholeSec = Math.floor(accumulatedStatMs / 1000);
    if (wholeSec <= 0) return;
    accumulatedStatMs -= wholeSec * 1000;
    const now = Date.now();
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
    if (forceDb || now - lastStatDbWriteAt >= 15_000) {
      lastStatDbWriteAt = now;
      PineDatabase.upsertStat(nextStat).catch(() => {});
    }
  };

  const commitCurrentPositionToEpisodesList = (episodeId: string, positionMs: number, durationMs: number) => {
    const ep = get().episodes.find((e) => e.id === episodeId);
    if (!ep) return;
    if (ep.positionMs === positionMs && (durationMs <= 0 || ep.durationMs === durationMs)) {
      return;
    }
    const nextDur = durationMs > 0 ? durationMs : ep.durationMs;
    const updated: Episode = {
      ...ep,
      positionMs,
      durationMs: nextDur,
      updatedAt: Date.now(),
    };
    set((s) => ({
      episodes: s.episodes.map((e) => (e.id === episodeId ? updated : e)),
    }));
    PineDatabase.updateEpisodePlaybackPosition(
      episodeId,
      positionMs,
      nextDur,
      updated.isPlayed,
      updated.playedAt
    ).catch(() => {});
  };

  const syncAppIconBadge = () => {
    const s = get();
    const unplayed = s.settings.showTabBadges
      ? s.episodes.filter((e) => !e.isPlayed && !e.isArchived).length
      : 0;
    setAppBadgeCount(unplayed).catch(() => {});
  };

  const pauseActiveDownloadsBackToQueue = async () => {
    const silentMap = get().silentStreamCacheById;
    const active = get().episodes.filter(
      (e) => e.downloadStatus === 'downloading' && !silentMap[e.id]
    );
    for (const ep of active) {
      activeDownloadTokens.delete(ep.id);
      pendingDownloadClaims.delete(ep.id);
      cancelEpisodeDownload(ep.id);
    }
    if (active.length === 0) return;
    const activeIds = new Set(active.map((e) => e.id));
    set((s) => {
      const nextProg = { ...s.downloadProgressById };
      const nextMetrics = { ...s.downloadMetricsById };
      for (const id of activeIds) {
        delete nextProg[id];
        delete nextMetrics[id];
      }
      return {
        downloadProgressById: nextProg,
        downloadMetricsById: nextMetrics,
        episodes: s.episodes.map((e) =>
          activeIds.has(e.id)
            ? { ...e, downloadStatus: 'queued', downloadProgress: 0 }
            : e
        ),
      };
    });
    for (const ep of active) {
      await PineDatabase.updateEpisodeDownloadState({
        episodeId: ep.id,
        downloadStatus: 'queued',
        downloadProgress: 0,
      }).catch(() => {});
    }
  };

  const applyRemotePearSnapshot = async (remote: PearSyncSnapshot) => {
    const run = async () => {
      const state = get();
      if (!remote || remote.deviceId === state.settings.pearSync.deviceId) return;

      const local = buildLocalPearSnapshot({
        deviceId: state.settings.pearSync.deviceId,
        podcasts: state.podcasts,
        episodes: state.episodes,
        playlists: state.playlists,
        tombstones: state.tombstones,
      });

      const merged = mergePearSnapshots(local, remote);
      if (!merged.changed) return;

      // Always persist merged tombstones (including for already-absent feeds/playlists/bookmarks!)
      const nextTombstones = {
        unsubscribedFeeds: {
          ...get().tombstones.unsubscribedFeeds,
          ...merged.mergedTombstones.unsubscribedFeeds,
        },
        deletedPlaylists: {
          ...get().tombstones.deletedPlaylists,
          ...merged.mergedTombstones.deletedPlaylists,
        },
        deletedBookmarks: {
          ...get().tombstones.deletedBookmarks,
          ...merged.mergedTombstones.deletedBookmarks,
        },
      };
      set({ tombstones: nextTombstones });
      await PineDatabase.saveSyncTombstones(nextTombstones);

      // 1. Apply remote playlist additions/updates & deletions (preserving remote updatedAt!)
      for (const pl of merged.playlistsToUpsert) {
        const curPl = get().playlists.find((p) => p.id === pl.id);
        if (curPl && curPl.updatedAt >= pl.updatedAt) continue;
        await PineDatabase.upsertPlaylist(pl);
      }
      for (const delId of merged.playlistIdsToDelete) {
        const curPl = get().playlists.find((p) => p.id === delId);
        if (curPl?.isBuiltIn) continue;
        await PineDatabase.deletePlaylist(delId);
      }
      if (merged.playlistsToUpsert.length > 0 || merged.playlistIdsToDelete.length > 0) {
        const delSet = new Set(merged.playlistIdsToDelete);
        const upsertMap = new Map(merged.playlistsToUpsert.map((p) => [p.id, p]));
        set((s) => {
          const kept = s.playlists
            .filter((p) => !delSet.has(p.id) || p.isBuiltIn)
            .map((p) => {
              const incoming = upsertMap.get(p.id);
              return incoming && incoming.updatedAt > p.updatedAt ? incoming : p;
            });
          for (const [id, pl] of upsertMap) {
            if (!kept.some((k) => k.id === id)) kept.push(pl);
          }
          return { playlists: kept.sort((a, b) => a.displayOrder - b.displayOrder) };
        });
      }

      // 2. Apply remote subscription additions, removals, and per-show overrides (without echo!)
      for (const sub of merged.feedsToSubscribe) {
        try {
          const pod = await get().subscribeToFeed(sub.feedUrl, undefined, {
            suppressSyncDelta: true,
          });
          if (sub.settings) {
            await get().updatePodcastSettings(pod.id, sub.settings, undefined, {
              fromRemote: true,
              remoteUpdatedAt: sub.updatedAt,
            });
          }
        } catch {
          // Offline or feed unreachable right now
        }
      }
      for (const feedUrl of merged.feedsToUnsubscribe) {
        const pod = get().podcasts.find(
          (p) => normalizeFeedUrl(p.feedUrl) === normalizeFeedUrl(feedUrl)
        );
        if (pod && !pod.isImportedMedia) {
          await get().unsubscribeFromPodcast(pod.id, { suppressSyncDelta: true });
        }
      }
      for (const patch of merged.podcastSettingsToUpdate) {
        const pod = get().podcasts.find(
          (p) => normalizeFeedUrl(p.feedUrl) === normalizeFeedUrl(patch.feedUrl)
        );
        if (pod && (pod.updatedAt ?? 0) < patch.updatedAt) {
          await get().updatePodcastSettings(pod.id, patch.settings, undefined, {
            fromRemote: true,
            remoteUpdatedAt: patch.updatedAt,
          });
        }
      }

      // 3. Apply remote episode play states, stars, and bookmarks (re-checking latest updatedAt!)
      if (merged.episodeStatesToApply.length > 0) {
        const stateByKey = new Map(
          merged.episodeStatesToApply.map((st) => [
            `${normalizeFeedUrl(st.podcastFeedUrl)}::${st.guid}`,
            st,
          ])
        );
        const curId = get().playback.currentEpisodeId;
        const curPlaying = get().playback.isPlaying;
        const feedByPodId = new Map(
          get().podcasts.map((p) => [p.id, normalizeFeedUrl(p.feedUrl)])
        );
        const changedEps: Episode[] = [];
        const nextEpisodes = get().episodes.map((ep) => {
          const feedUrl = feedByPodId.get(ep.podcastId);
          if (!feedUrl) return ep;
          const st = stateByKey.get(`${feedUrl}::${ep.guid}`);
          if (!st) return ep;
          // Re-check latest local revision to prevent clobbering concurrent local edits!
          const localRev = ep.updatedAt ?? 0;
          const acceptMainState = st.updatedAt >= localRev;
          const skipPosition = ep.id === curId && curPlaying;
          const updated: Episode = {
            ...ep,
            positionMs: acceptMainState && !skipPosition ? st.positionMs : ep.positionMs,
            isPlayed: acceptMainState && !skipPosition ? st.isPlayed : ep.isPlayed,
            playedAt: acceptMainState && !skipPosition ? st.playedAt : ep.playedAt,
            isStarred: acceptMainState ? st.isStarred : ep.isStarred,
            bookmarks: st.bookmarks,
            updatedAt: Math.max(localRev, st.updatedAt),
          };
          changedEps.push(updated);
          return updated;
        });
        if (changedEps.length > 0) {
          set({ episodes: nextEpisodes });
          await PineDatabase.upsertEpisodesBatch(changedEps);
        }
      }

      const now = Date.now();
      await get().updateGlobalSettings({
        pearSync: { ...get().settings.pearSync, lastSyncedAt: now },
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
    if (notesNotifiedEpisodeIds.has(episode.id)) return;
    notesNotifiedEpisodeIds.add(episode.id);
    usePineNotesStore
      .getState()
      .onEpisodeListened({
        ...buildCaptureInputFromStoreEpisode(episode, podcast),
        localFilePath:
          episode.downloadStatus === 'downloaded' ? episode.localFileUri : undefined,
      })
      .catch(() => {});
  };

  const flushSmartSpeedSaved = (force = false) => {
    const now = Date.now();
    const minMs = force ? 1000 : 5000;
    if (accumulatedSmartSpeedMs < minMs) return;
    if (!force && now - lastSmartSpeedFlushAt < 15_000) return;
    const wholeSec = Math.floor(accumulatedSmartSpeedMs / 1000);
    if (wholeSec <= 0) return;
    accumulatedSmartSpeedMs -= wholeSec * 1000;
    lastSmartSpeedFlushAt = now;
    const nextSettings: GlobalSettings = {
      ...get().settings,
      smartSpeedSavedSeconds: (get().settings.smartSpeedSavedSeconds || 0) + wholeSec,
    };
    set({ settings: nextSettings });
    PineDatabase.saveSettings(nextSettings).catch(() => {});
  };

  const getSmartSkipSegmentsForEpisode = (
    episode: Episode,
    podcast: Podcast | undefined,
    effectiveDurationMs: number
  ): SmartSkipSegment[] => {
    const notesState = usePineNotesStore.getState();
    const epKey = computeEpisodeKey({
      feedUrl: podcast?.feedUrl,
      guid: episode.guid || episode.id,
      mediaUrl: episode.mediaUrl,
    });
    const resolvedAudioHash =
      notesState.episodeAudioHashById[episode.id] ||
      notesState.episodeAudioHashByKey[epKey];
    const hasExactAudioMatch = Boolean(
      resolvedAudioHash &&
        Object.prototype.hasOwnProperty.call(
          notesState.exactAdSegmentsByAudioHash,
          resolvedAudioHash
        )
    );
    const exactAdSegs = hasExactAudioMatch
      ? notesState.exactAdSegmentsByAudioHash[resolvedAudioHash!]
      : undefined;
    const cachedAdSegs = notesState.adSegmentsByKey[epKey];
    const matchingNote =
      notesState.notesByKey[epKey] ??
      notesState.notes.find((n) => n.episodeId && n.episodeId === episode.id);
    const noteAdSegs = matchingNote?.adSegments;
    const durationSec = Math.round(effectiveDurationMs / 1000);
    const cacheKey = `${episode.id}|${episode.chapters.length}|${durationSec}|${resolvedAudioHash ?? ''}|${hasExactAudioMatch ? 1 : 0}|${exactAdSegs?.length ?? -1}|${cachedAdSegs?.length ?? 0}|${noteAdSegs?.length ?? 0}|${matchingNote?.updatedAt ?? 0}|${matchingNote?.transcript?.length ?? 0}`;
    if (
      cacheKey === smartSkipCacheKey &&
      exactAdSegs === smartSkipLastExactAdRef &&
      cachedAdSegs === smartSkipLastAdCacheRef &&
      noteAdSegs === smartSkipLastNoteAdRef
    ) {
      return smartSkipCachedSegments;
    }

    if (hasExactAudioMatch) {
      // Authoritative exact DAI audio-hash result (even `[]`) suppresses episodeKey & canonical note fallback!
      smartSkipCachedSegments =
        Array.isArray(exactAdSegs) && exactAdSegs.length > 0
          ? resolveEpisodeAdSegments({
              aiSegments: exactAdSegs,
              durationSec: effectiveDurationMs / 1000,
            })
          : [];
    } else {
      const aiSegments: SmartSkipRawSegment[] = [];
      if (Array.isArray(cachedAdSegs) && cachedAdSegs.length > 0) {
        aiSegments.push(...cachedAdSegs);
      }
      if (Array.isArray(noteAdSegs) && noteAdSegs.length > 0) {
        aiSegments.push(...noteAdSegs);
      }

      smartSkipCachedSegments = resolveEpisodeAdSegments({
        aiSegments: aiSegments.length > 0 ? aiSegments : undefined,
        chapters: episode.chapters,
        transcript: matchingNote?.transcript,
        durationSec: effectiveDurationMs / 1000,
      });
    }

    smartSkipCacheKey = cacheKey;
    smartSkipLastExactAdRef = exactAdSegs;
    smartSkipLastAdCacheRef = cachedAdSegs;
    smartSkipLastNoteAdRef = noteAdSegs;
    return smartSkipCachedSegments;
  };

  const restoreNotesCreditKeyFromSnapshot = async (
    rawSnapshotKey: string | undefined
  ): Promise<void> => {
    const restoredCreditKey = rawSnapshotKey ? normalizeCreditKey(rawSnapshotKey) : null;
    if (!restoredCreditKey) return;

    const notesStore = usePineNotesStore.getState();
    // Never overwrite an active wallet that already holds a key with positive credits
    if (notesStore.wallet.creditKey && notesStore.wallet.balanceMicros > 0) {
      return;
    }
    if (notesStore.wallet.creditKey === restoredCreditKey) {
      if (!notesStore.initialized) {
        notesStore.initializeNotes().catch(() => {});
      }
      return;
    }

    try {
      await notesStore.restoreCreditKey(restoredCreditKey);
    } catch (err) {
      if (err instanceof NotesApiError && err.code === 'UNAUTHORIZED') {
        recordLog(
          'warn',
          'CloudBackup',
          'Skipped unrecognized recovery key from device backup.'
        );
        return;
      }
      // Transient offline / network failure: store the key without zeroing cached balance
      await savePersistedCreditKey(restoredCreditKey).catch(() => {});
      usePineNotesStore.setState((ns) => ({
        wallet: {
          ...ns.wallet,
          creditKey: restoredCreditKey,
        },
      }));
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
    if (rules.smartSkipMode !== 'manual') {
      set((s) => ({
        playback: {
          ...s.playback,
          activeAdSegment: null,
          ...(rules.smartSkipMode === 'off' ? { lastSmartSkipNotice: null } : {}),
        },
      }));
    } else if (st.playback.clipEndMs === null) {
      const effectiveDur = st.playback.durationMs || curEp.durationMs;
      const segments = getSmartSkipSegmentsForEpisode(curEp, curPod, effectiveDur);
      const active = findActiveManualAdSegment(st.playback.positionMs / 1000, segments);
      set((s) => ({ playback: { ...s.playback, activeAdSegment: active } }));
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
        .catch(() => {});
    }
  };

  const pauseActiveStreamForWifiPolicy = (reason?: string) => {
    const st = get();
    if (!st.playback.isPlaying || !st.playback.currentEpisodeId) return;
    if (usingArchivedMediaForGen === activePlaybackGen) return;
    const curEp = st.episodes.find((e) => e.id === st.playback.currentEpisodeId);
    if (!curEp) return;
    const isLocal =
      curEp.downloadStatus === 'downloaded' && localFileExists(curEp.localFileUri);
    if (isLocal) return;
    audioController.pause();
    set((s) => ({
      playback: {
        ...s.playback,
        isPlaying: false,
        playbackError: reason || 'Streaming paused because Stream on Wi-Fi Only is enabled.',
      },
    }));
    recordLog('info', 'Playback', 'Paused cellular stream (Stream on Wi-Fi Only enabled).');
  };

  const resolveNextEpisodeSelection = (
    currentEpisodeId: string,
    curState: PineStoreState,
    options: { allowLoop: boolean; queueIds?: string[] }
  ): { nextId: string | null; queueIds: string[]; looped: boolean } => {
    const queueIds = options.queueIds ?? curState.playback.queueEpisodeIds;
    const activePlaylist = curState.playback.activePlaylistId
      ? curState.playlists.find((pl) => pl.id === curState.playback.activePlaylistId)
      : undefined;
    const epById = new Map<string, Episode>();
    for (const ep of curState.episodes) epById.set(ep.id, ep);
    const podMap = buildPodcastsMap(curState.podcasts);

    let nextId: string | null = null;
    let effectiveQueueIds = queueIds;

    if (curState.settings.priorityPlay) {
      if (activePlaylist) {
        const refreshedList = evaluatePlaylist(activePlaylist, curState.episodes, podMap);
        if (refreshedList.length > 0) {
          effectiveQueueIds = refreshedList.map((e) => e.id);
        }
        const prioritizedUnplayed = sortByPriorityThenNewest(
          refreshedList.filter((e) => e.id !== currentEpisodeId && !e.isPlayed),
          podMap
        );
        if (prioritizedUnplayed.length > 0) {
          nextId = prioritizedUnplayed[0].id;
        }
      } else {
        const queuedUnplayed = queueIds
          .map((id) => epById.get(id))
          .filter(
            (e): e is Episode =>
              e !== undefined && e.id !== currentEpisodeId && !e.isPlayed
          );
        const distinctShows = new Set(queuedUnplayed.map((e) => e.podcastId));
        if (distinctShows.size > 1) {
          const prioritized = sortByPriorityThenNewest(queuedUnplayed, podMap);
          if (prioritized.length > 0) {
            nextId = prioritized[0].id;
          }
        }
      }
    }

    if (!nextId) {
      const idx = effectiveQueueIds.indexOf(currentEpisodeId);
      if (idx >= 0 && idx + 1 < effectiveQueueIds.length) {
        for (let i = idx + 1; i < effectiveQueueIds.length; i++) {
          if (epById.has(effectiveQueueIds[i])) {
            nextId = effectiveQueueIds[i];
            break;
          }
        }
      }
    }

    let looped = false;
    if (!nextId && options.allowLoop && curState.settings.loopLists && effectiveQueueIds.length > 0) {
      const firstValid = effectiveQueueIds.find((id) => epById.has(id)) ?? null;
      if (firstValid) {
        nextId = firstValid;
        looped = true;
      }
    }

    return { nextId, queueIds: effectiveQueueIds, looped };
  };

  const handleEpisodeCompleted = async (episodeId: string) => {
    if (finishingGuardEpisodeId === episodeId) return;
    finishingGuardEpisodeId = episodeId;
    const completedGen = activePlaybackGen;
    try {
      const state = get();
      const episode = state.episodes.find((e) => e.id === episodeId);
      if (!episode) return;
      const podcast = state.podcasts.find((p) => p.id === episode.podcastId);

      flushListeningStats(episode.podcastId, true);
      flushSmartSpeedSaved(true);

      await get().setEpisodePlayed(episodeId, true);
      triggerPineNotesCapture(episode, podcast);

      // Increment completed episode counter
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

      // Guard against interrupting a newly selected episode if the user switched tracks during awaits!
      if (
        activePlaybackGen !== completedGen ||
        get().playback.currentEpisodeId !== episodeId
      ) {
        if (podcast) {
          await get().runRetentionCleanupForPodcast(
            podcast.id,
            get().playback.currentEpisodeId
          );
        }
        return;
      }

      // Sleep timer: consume BOTH end_of_episode AND end_of_chapter on episode boundary!
      const latestBeforeSleep = get();
      const sleepType = latestBeforeSleep.playback.sleepTimer.type;
      if (sleepType === 'end_of_episode' || sleepType === 'end_of_chapter') {
        audioController.pause();
        chapterSleepArmed = false;
        set((s) => ({
          playback: {
            ...s.playback,
            isPlaying: false,
            sleepTimer: { type: 'off' },
            sleepRemainingMs: null,
          },
        }));
        if (podcast) {
          await get().runRetentionCleanupForPodcast(podcast.id, null);
        }
        recordLog('info', 'Playback', `Sleep timer paused at end of episode (${sleepType}).`);
        return;
      }

      // Re-read LATEST store state after async awaits so settings / queue / playlist toggles take effect
      const latestState = get();
      const activePlaylist = latestState.playback.activePlaylistId
        ? latestState.playlists.find((pl) => pl.id === latestState.playback.activePlaylistId)
        : undefined;
      const shouldContinue = activePlaylist
        ? activePlaylist.continuousPlay
        : latestState.settings.continuousPlayback;

      const {
        nextId: chosenNextId,
        queueIds: chosenQueueIds,
        looped: loopedToStart,
      } = shouldContinue
        ? resolveNextEpisodeSelection(episodeId, latestState, {
            allowLoop: latestState.settings.loopLists,
          })
        : { nextId: null, queueIds: latestState.playback.queueEpisodeIds, looped: false };

      if (shouldContinue && chosenNextId) {
        try {
          await get().playEpisode(chosenNextId, {
            playlistId: latestState.playback.activePlaylistId,
            queueIds: chosenQueueIds,
            startPositionMs: loopedToStart ? 0 : undefined,
          });
          if (podcast) {
            await get().runRetentionCleanupForPodcast(podcast.id, chosenNextId);
          }
        } catch (err) {
          audioController.pause();
          const msg = err instanceof Error ? err.message : 'Unable to advance to next episode.';
          set((s) => ({
            playback: { ...s.playback, isPlaying: false, playbackError: msg },
          }));
          recordLog('warn', 'Playback', `Auto-advance paused: ${msg}`);
          if (podcast) {
            await get().runRetentionCleanupForPodcast(podcast.id, null);
          }
        }
      } else {
        audioController.pause();
        set((s) => ({ playback: { ...s.playback, isPlaying: false } }));
        if (podcast) {
          await get().runRetentionCleanupForPodcast(podcast.id, null);
        }
      }
    } finally {
      setTimeout(() => {
        if (finishingGuardEpisodeId === episodeId) {
          finishingGuardEpisodeId = null;
        }
      }, 1500);
    }
  };

  // Wire real-time Overcast Smart Speed dead-air trimming indicator & cumulative time-saved counter
  audioController.setSmartSpeedListener((savedDeltaMs, isTrimming) => {
    const cur = get().playback.smartSpeedTrimming;
    if (cur !== isTrimming) {
      set((s) => ({ playback: { ...s.playback, smartSpeedTrimming: isTrimming } }));
    }
    if (savedDeltaMs > 0) {
      accumulatedSmartSpeedMs += savedDeltaMs;
      flushSmartSpeedSaved(false);
    }
  });

  // Wire unified native audio + video playback status updates
  audioController.setStatusListener((status) => {
    const state = get();
    // Strictly reject stale events from outgoing tracks!
    if (
      status.generation !== activePlaybackGen ||
      !state.playback.currentEpisodeId ||
      status.episodeId !== state.playback.currentEpisodeId
    ) {
      return;
    }

    const ep = state.episodes.find((e) => e.id === status.episodeId);
    if (!ep) return;
    const podcast = state.podcasts.find((p) => p.id === ep.podcastId);
    const effectiveDuration =
      status.durationMs > 0 ? status.durationMs : ep.durationMs;

    const now = Date.now();

    // 1. Sleep timer enforced directly inside native playback callbacks (survives Android/iOS background timer throttling!)
    const sleep = state.playback.sleepTimer;
    if (sleep.type === 'duration') {
      const remaining = sleep.endsAtMs - now;
      if (remaining <= 0) {
        audioController.pause();
        audioController.restoreBaseVolume();
        commitCurrentPositionToEpisodesList(ep.id, status.positionMs, effectiveDuration);
        set((s) => ({
          playback: {
            ...s.playback,
            isPlaying: false,
            sleepTimer: { type: 'off' },
            sleepRemainingMs: null,
          },
        }));
        recordLog('info', 'Playback', 'Sleep timer expired — playback paused.');
        return;
      }
      if (remaining <= 10_000 && status.isPlaying) {
        audioController.setVolume(
          Math.max(0.05, audioController.getBaseVolume() * (remaining / 10_000))
        );
      }
      if (
        state.playback.sleepRemainingMs === null ||
        Math.abs(state.playback.sleepRemainingMs - remaining) >= 900
      ) {
        set((s) => ({ playback: { ...s.playback, sleepRemainingMs: remaining } }));
      }
    } else if (sleep.type === 'end_of_chapter' && ep.chapters.length > 0 && status.isPlaying) {
      const chIdx = getActiveChapterIndex(ep.chapters, status.positionMs);
      if (chapterSleepArmed && chIdx > lastChapterIdxForSleep) {
        audioController.pause();
        chapterSleepArmed = false;
        commitCurrentPositionToEpisodesList(ep.id, status.positionMs, effectiveDuration);
        set((s) => ({
          playback: {
            ...s.playback,
            isPlaying: false,
            sleepTimer: { type: 'off' },
            sleepRemainingMs: null,
          },
        }));
        recordLog('info', 'Playback', 'Sleep timer paused at end of chapter.');
        return;
      }
      if (!chapterSleepArmed) {
        lastChapterIdxForSleep = chIdx;
        chapterSleepArmed = true;
      }
    }

    // 2. Accurate millisecond listening-time accumulation (never rounds 250ms ticks to 0!)
    if (status.isPlaying) {
      if (lastStatTickAt > 0) {
        const deltaMs = now - lastStatTickAt;
        if (deltaMs > 0 && deltaMs < 5000) {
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

    // 3. Update live playback slice only (zero episodes[] cloning!)
    set((s) => ({
      playback: {
        ...s.playback,
        positionMs: status.positionMs,
        durationMs: effectiveDuration,
        isPlaying: status.isPlaying,
        isBuffering: status.isBuffering,
        playbackError: status.error,
      },
    }));

    // 3a. If streaming a public episode hits a playback error (e.g., dead CDN 404/410),
    // automatically fall back once per generation to the user's Archived MP3 if available!
    if (
      status.error &&
      archiveFallbackTriedForGen !== status.generation &&
      usingArchivedMediaForGen !== status.generation &&
      !localFileExists(ep.localFileUri) &&
      podcast &&
      !podcast.isImportedMedia
    ) {
      archiveFallbackTriedForGen = status.generation;
      const fallbackGen = status.generation;
      const epKey = computeEpisodeKey({
        feedUrl: podcast.feedUrl,
        guid: ep.guid || ep.id,
        mediaUrl: ep.mediaUrl,
      });
      usePineNotesStore
        .getState()
        .getArchivedMediaUrl(epKey)
        .then(async (archivedUrl) => {
          if (!archivedUrl || activePlaybackGen !== fallbackGen) return;
          const liveState = get();
          if (liveState.playback.currentEpisodeId !== ep.id) return;
          const liveRules = resolveEffectivePlaybackRules(
            podcast,
            liveState.settings,
            liveState.playback.activeMediaType
          );
          const feedPassword = podcast.settings.hasPassword
            ? await SecureSecrets.getPodcastPassword(podcast.id)
            : undefined;
          const res = await audioController.loadAndPlay({
            episode: ep,
            podcast,
            feedPassword,
            startPositionMs: liveState.playback.positionMs || ep.positionMs,
            playbackRate: liveRules.playbackSpeed,
            skipForwardSeconds: liveRules.skipForwardSeconds,
            skipBackwardSeconds: liveRules.skipBackwardSeconds,
            autoPlay: true,
            showLockScreenArtwork: liveState.settings.lockScreenArtwork,
            remoteMediaSkip: liveState.settings.remoteMediaSkip,
            volumeAdjustment: liveState.settings.volumeAdjustment,
            smartSpeed: liveState.settings.smartSpeed,
            smartSpeedLevel: liveState.settings.smartSpeedLevel ?? 'gentle',
            voiceBoost: liveRules.voiceBoost,
            overrideMediaUrl: archivedUrl,
          });
          if (!res.superseded) {
            activePlaybackGen = res.generation;
            archiveFallbackTriedForGen = res.generation;
            usingArchivedMediaForGen = res.generation;
            set((s) => ({
              playback: { ...s.playback, isPlaying: true, playbackError: null },
            }));
          }
        })
        .catch(() => {});
      return;
    }

    // 3b. Active AI Audio Clip boundary auto-pause
    if (
      status.isPlaying &&
      state.playback.clipEndMs !== null &&
      status.positionMs >= state.playback.clipEndMs
    ) {
      audioController.pause();
      commitCurrentPositionToEpisodesList(ep.id, state.playback.clipEndMs, effectiveDuration);
      set((s) => ({
        playback: {
          ...s.playback,
          isPlaying: false,
          positionMs: s.playback.clipEndMs ?? status.positionMs,
          clipEndMs: null,
        },
      }));
      return;
    }

    // 3c. Auto-capture listened episode into Pine Notes after >= 2 minutes of REAL playback
    // (ignores seeks/clip jumps to late timestamps; zero-server at $0 balance)
    if (notesListenEpisodeId !== ep.id) {
      notesListenEpisodeId = ep.id;
      notesListenAccumulatedMs = 0;
      notesListenLastTickAt = 0;
    }
    if (status.isPlaying && !status.isBuffering) {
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
    }

    const posSec = status.positionMs / 1000;
    if (effectiveRules.smartSkipMode === 'auto') {
      if (state.playback.activeAdSegment !== null) {
        set((s) => ({ playback: { ...s.playback, activeAdSegment: null } }));
      }
      if (
        status.isPlaying &&
        !status.isBuffering &&
        state.playback.clipEndMs === null
      ) {
        const segments = getSmartSkipSegmentsForEpisode(ep, podcast, effectiveDuration);
        const target = findSmartSkipTarget(
          posSec,
          segments,
          dismissedSmartSkipKeys,
          dismissedSmartSkipRanges
        );
        if (target) {
          dismissedSmartSkipKeys.add(target.key);
          dismissedSmartSkipRanges.push({
            startSec: target.startSec,
            endSec: target.endSec,
          });
          const rawTargetMs = Math.round(target.endSec * 1000);
          const targetMs =
            effectiveDuration > 0 ? Math.min(effectiveDuration, rawTargetMs) : rawTargetMs;
          lastPersistedPosMs = targetMs;
          audioController.seekToMs(targetMs).catch(() => {});
          set((s) => ({
            playback: {
              ...s.playback,
              positionMs: targetMs,
              activeAdSegment: null,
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
    } else if (
      effectiveRules.smartSkipMode === 'manual' &&
      state.playback.clipEndMs === null
    ) {
      const segments = getSmartSkipSegmentsForEpisode(ep, podcast, effectiveDuration);
      const manualActive = findActiveManualAdSegment(posSec, segments);
      if ((state.playback.activeAdSegment?.key ?? null) !== (manualActive?.key ?? null)) {
        set((s) => ({ playback: { ...s.playback, activeAdSegment: manualActive } }));
      }
    } else if (state.playback.activeAdSegment !== null) {
      set((s) => ({ playback: { ...s.playback, activeAdSegment: null } }));
    }

    if (
      status.isLoaded &&
      !status.isBuffering &&
      status.isPlaying &&
      state.playback.clipEndMs === null &&
      effectiveRules.skipOutroSeconds > 0 &&
      effectiveDuration > effectiveRules.skipOutroSeconds * 1000 + 5000 &&
      status.positionMs >= effectiveDuration - effectiveRules.skipOutroSeconds * 1000
    ) {
      audioController.pause();
      handleEpisodeCompleted(ep.id).catch(() => {});
      return;
    }

    // Check mark-played threshold once per episode independently of the 3.5s DB write throttle
    const pct =
      effectiveDuration > 0 ? (status.positionMs / effectiveDuration) * 100 : 0;
    if (
      status.isLoaded &&
      !ep.isPlayed &&
      effectiveDuration > 15_000 &&
      pct >= state.settings.markPlayedThresholdPercent &&
      thresholdFiredForEpisodeId !== ep.id
    ) {
      thresholdFiredForEpisodeId = ep.id;
      get()
        .setEpisodePlayed(ep.id, true, { preservePositionMs: true })
        .catch(() => {});
    }

    // 5. Narrow SQLite position persistence every ~4s (without re-rendering library screens!)
    if (
      status.isLoaded &&
      Math.abs(status.positionMs - lastPersistedPosMs) >= 3500 &&
      now - lastPosDbWriteAt >= 3500
    ) {
      lastPersistedPosMs = status.positionMs;
      lastPosDbWriteAt = now;
      PineDatabase.updateEpisodePlaybackPosition(
        ep.id,
        status.positionMs,
        effectiveDuration,
        ep.isPlayed,
        ep.playedAt
      ).catch(() => {});
    }

    if (status.didJustFinish) {
      handleEpisodeCompleted(ep.id).catch(() => {});
    }
  });

  return {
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
    stats: {},
    syncActions: [],
    subscriptionDeltas: [],
    tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {}, deletedBookmarks: {} },
    logs: [],
    downloadProgressById: {},
    downloadMetricsById: {},
    silentStreamCacheById: {},
    networkBlockKind: 'none',
    pearRuntime: { status: 'disconnected', peerCount: 0, lastError: null },

    playback: {
      currentEpisodeId: null,
      queueEpisodeIds: [],
      activePlaylistId: null,
      activeMediaType: 'audio',
      usingAlternateMedia: false,
      videoReadyGen: 0,
      isPlaying: false,
      isBuffering: false,
      positionMs: 0,
      durationMs: 0,
      playbackSpeed: DEFAULT_GLOBAL_SETTINGS.defaultPlaybackSpeed,
      volume: 1.0,
      smartSpeedTrimming: false,
      sleepTimer: { type: 'off' },
      sleepRemainingMs: null,
      clipEndMs: null,
      activeAdSegment: null,
      lastSmartSkipNotice: null,
      playbackError: null,
    },

    initialize: async () => {
      if (get().initialized) return;
      if (initInFlightPromise) return initInFlightPromise;

      initInFlightPromise = (async () => {
        try {
          const data = await PineDatabase.loadAll();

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
          audioController.setSmartSpeed(data.settings.smartSpeed);
          audioController.setSmartSpeedLevel(data.settings.smartSpeedLevel ?? 'gentle');
          audioController.setVoiceBoost(effectiveRules.voiceBoost);

          // Recover any interrupted in-flight downloads from a prior app kill -> re-queue cleanly
          const interruptedIds: string[] = [];
          const normalizedEpisodes = data.episodes.map((ep) => {
            if (ep.downloadStatus === 'downloading') {
              interruptedIds.push(ep.id);
              return { ...ep, downloadStatus: 'queued' as const, downloadProgress: 0 };
            }
            return ep;
          });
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
          const validPlaylistId =
            data.lastPlaylistId && data.playlists.some((p) => p.id === data.lastPlaylistId)
              ? data.lastPlaylistId
              : null;

          // Hydrate Podcast Index configuration state from Keychain or build env
          const storedPiCreds = await SecureSecrets.getPodcastIndexCredentials();
          const podcastIndexConfigured = Boolean(
            storedPiCreds ?? getEnvPodcastIndexCredentials()
          );

          set({
            initialized: true,
            podcastIndexConfigured,
            podcasts: data.podcasts,
            episodes: normalizedEpisodes,
            playlists: data.playlists,
            settings: data.settings,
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
              videoReadyGen: 0,
              positionMs: lastEpisode?.positionMs ?? 0,
              durationMs: lastEpisode?.durationMs ?? 0,
              playbackSpeed: effectiveRules.playbackSpeed,
              volume: audioController.getBaseVolume(),
            },
          });

          syncAppIconBadge();

          recordLog(
            'info',
            'System',
            `Pine initialized: ${data.podcasts.length} shows, ${data.episodes.length} episodes, ${data.playlists.length} playlists.`
          );

          // Register native OS background refresh executor & schedule
          setBackgroundRefreshExecutor(async () => {
            await get().initialize();
            await get().refreshDuePodcasts();
            await get().drainQueuedDownloads();
          });
          syncBackgroundRefreshRegistration(
            data.settings.autoRefreshIntervalMinutes
          ).catch(() => {});

          // Subscribe to ALL network transitions: keep UI labels reactive, drain on reconnect,
          // and pause active cellular transfers if Wi-Fi Only is enabled!
          if (!wifiUnsubscribe) {
            wifiUnsubscribe = subscribeToNetworkState((netState) => {
              lastKnownNetworkState = netState;
              const block = getNetworkDownloadBlockKind(
                netState,
                get().settings.wifiOnlyDownloads
              );
              if (get().networkBlockKind !== block) {
                set({ networkBlockKind: block });
              }
              if (block === 'none') {
                get().drainQueuedDownloads().catch(() => {});
              } else if (block === 'wifi_only' || block === 'offline') {
                pauseActiveDownloadsBackToQueue().catch(() => {});
              }
              if (get().settings.wifiOnlyStreaming && isNetworkDefinitelyCellular(netState)) {
                pauseActiveStreamForWifiPolicy(
                  'Streaming paused — switched to cellular with Stream on Wi-Fi Only enabled.'
                );
              }
            });
          }

          // Defer non-blocking startup maintenance after first paint!
          setTimeout(() => {
            // Reconcile missing local files & persist corrections to SQLite
            const missingIds: string[] = [];
            for (const ep of get().episodes) {
              if (
                ep.downloadStatus === 'downloaded' &&
                !localFileExists(ep.localFileUri)
              ) {
                missingIds.push(ep.id);
              }
            }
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
              PineDatabase.clearDownloadsBatch(missingIds).catch(() => {});
            }

            // Auto-restore from OS-restored iCloud / Google Cloud Backup snapshot on replacement phone!
            readCloudBackupSnapshot()
              .then(async (snap) => {
                const cur = get();
                const localPodcastCount = cur.podcasts.filter(
                  (p) => !p.isImportedMedia
                ).length;
                const localCustomPlaylistCount = cur.playlists.filter(
                  (pl) => !pl.isBuiltIn
                ).length;
                if (
                  shouldAutoRestoreCloudBackup({
                    snapshot: snap,
                    localDeviceId: cur.settings.pearSync.deviceId,
                    localPodcastCount,
                    localCustomPlaylistCount,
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
                    isAnyCloudBackupEnabled(cur.settings.cloudBackup) &&
                    (localPodcastCount > 0 || localCustomPlaylistCount > 0)
                  ) {
                    scheduleCloudBackupSnapshot(false);
                  }
                }
              })
              .catch(() => {});

            // Startup retention cleanup + queued download drain + cold-launch due refresh
            get().runRetentionCleanupAll().catch(() => {});
            get().drainQueuedDownloads().catch(() => {});
            if (get().settings.autoRefreshIntervalMinutes > 0) {
              get().refreshDuePodcasts().catch(() => {});
            }

            // Auto-start Pear / Holepunch P2P sync if enabled
            if (get().settings.pearSync.enabled && get().settings.pearSync.hasSyncKey) {
              SecureSecrets.getPearSyncKey()
                .then((key) => {
                  if (!key) return;
                  const s = get();
                  const snap = buildLocalPearSnapshot({
                    deviceId: s.settings.pearSync.deviceId,
                    podcasts: s.podcasts,
                    episodes: s.episodes,
                    playlists: s.playlists,
                    tombstones: s.tombstones,
                  });
                  pearSyncClient
                    .start({
                      syncKey: key,
                      deviceId: s.settings.pearSync.deviceId,
                      snapshot: snap,
                    })
                    .catch(() => {});
                })
                .catch(() => {});
            }
          }, 250);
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
      if (existing) {
        if (username !== undefined || password !== undefined) {
          await get().updatePodcastSettings(
            existing.id,
            username !== undefined ? { username } : {},
            password
          );
        }
        if (!existing.artworkUrl && options?.fallbackArtworkUrl?.trim()) {
          const fallbackArt = upgradeArtworkResolution(options.fallbackArtworkUrl);
          if (fallbackArt) {
            const patched: Podcast = {
              ...existing,
              artworkUrl: fallbackArt,
              artworkUpdatedAt: Date.now(),
            };
            await PineDatabase.upsertPodcast(patched);
            set((s) => ({
              podcasts: s.podcasts.map((p) => (p.id === existing.id ? patched : p)),
              artworkCacheEpoch: s.artworkCacheEpoch + 1,
            }));
          }
        }
        await get().refreshPodcast(existing.id, true);
        return get().podcasts.find((p) => p.id === existing.id) ?? existing;
      }

      const inFlight = inFlightSubscribeByUrl.get(cleanUrl);
      if (inFlight) return inFlight;

      const work = (async () => {
        const result = await fetchAndParseFeed(cleanUrl, { username, password });
        if (!result.parsed) {
          throw new Error('Could not parse podcast feed.');
        }

        const { podcast, episodes } = result.parsed;
        if (!podcast.valueBlock && options?.fallbackValueBlock) {
          podcast.valueBlock = options.fallbackValueBlock;
        }
        v4vRevalidatedPodcastIds.add(podcast.id);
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
        podcast.settings = {
          ...podcast.settings,
          priority: (get().podcasts.length + 1) * 10,
          username,
          hasPassword: Boolean(password),
        };

        if (password) {
          await SecureSecrets.setPodcastPassword(podcast.id, password);
        }

        await PineDatabase.upsertPodcast(podcast);
        await PineDatabase.upsertEpisodesBatch(episodes);

        let delta: PendingSubscriptionDelta | null = null;
        if (!options?.suppressSyncDelta) {
          delta = {
            feedUrl: podcast.feedUrl,
            op: 'add',
            timestamp: Date.now(),
          };
          await PineDatabase.recordSubscriptionDelta(delta);
        }

        // Clear any prior unsubscribe tombstone for this URL
        const nextTombstones = {
          ...get().tombstones,
          unsubscribedFeeds: { ...get().tombstones.unsubscribedFeeds },
        };
        delete nextTombstones.unsubscribedFeeds[cleanUrl];
        await PineDatabase.saveSyncTombstones(nextTombstones);

        set((s) => ({
          podcasts: s.podcasts.some((p) => p.id === podcast.id)
            ? s.podcasts
            : [podcast, ...s.podcasts],
          episodes: [...episodes, ...s.episodes.filter((e) => e.podcastId !== podcast.id)],
          subscriptionDeltas: delta
            ? [
                ...s.subscriptionDeltas.filter((d) => d.feedUrl !== podcast.feedUrl),
                delta,
              ]
            : s.subscriptionDeltas,
          tombstones: nextTombstones,
        }));

        syncAppIconBadge();
        recordLog(
          'info',
          'Subscriptions',
          `Subscribed to "${podcast.title}" (${episodes.length} episodes).`
        );

        if (!options?.skipAutoDownload) {
          const autoIds = selectEpisodesForAutoDownload(
            podcast,
            episodes,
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
      }
    },

    unsubscribeFromPodcast: async (podcastId, options) => {
      const state = get();
      const podcast = state.podcasts.find((p) => p.id === podcastId);
      if (!podcast) return;

      // Invalidate any in-flight feed refresh for this podcast BEFORE deleting from SQLite/memory
      refreshGenByPodcast.set(podcastId, (refreshGenByPodcast.get(podcastId) ?? 0) + 1);
      inFlightRefreshByPodcast.delete(podcastId);

      const podcastEpisodes = state.episodes.filter((e) => e.podcastId === podcastId);
      const removedEpIds = new Set(podcastEpisodes.map((e) => e.id));
      for (const ep of podcastEpisodes) {
        pendingDownloadClaims.delete(ep.id);
        activeDownloadTokens.delete(ep.id);
        cancelEpisodeDownload(ep.id);
        deleteLocalMediaFile(ep.localFileUri);
      }
      if (removedEpIds.size > 0) {
        set((s) => {
          const nextSilent = { ...s.silentStreamCacheById };
          let changed = false;
          for (const id of removedEpIds) {
            if (nextSilent[id]) {
              delete nextSilent[id];
              changed = true;
            }
          }
          return changed ? { silentStreamCacheById: nextSilent } : s;
        });
      }

      if (
        state.playback.currentEpisodeId &&
        podcastEpisodes.some((e) => e.id === state.playback.currentEpisodeId)
      ) {
        clipOpSeq++;
        audioController.stopAndClear();
        set((s) => ({
          playback: {
            ...s.playback,
            currentEpisodeId: null,
            activeMediaType: 'audio',
            usingAlternateMedia: false,
            isPlaying: false,
            positionMs: 0,
            durationMs: 0,
          },
        }));
      }

      await SecureSecrets.deletePodcastPassword(podcastId);
      await PineDatabase.deletePodcast(podcastId);

      const updatedPlaylists = state.playlists.map((pl) => {
        if (!pl.isSmart && pl.manualEpisodeIds.some((id) => removedEpIds.has(id))) {
          const next = {
            ...pl,
            manualEpisodeIds: pl.manualEpisodeIds.filter((id) => !removedEpIds.has(id)),
            updatedAt: Date.now(),
          };
          PineDatabase.upsertPlaylist(next).catch(() => {});
          return next;
        }
        return pl;
      });

      const now = Date.now();
      const nextTombstones = {
        ...state.tombstones,
        unsubscribedFeeds: podcast.isImportedMedia
          ? state.tombstones.unsubscribedFeeds
          : {
              ...state.tombstones.unsubscribedFeeds,
              [normalizeFeedUrl(podcast.feedUrl)]: now,
            },
      };
      await PineDatabase.saveSyncTombstones(nextTombstones);

      let nextDeltas = state.subscriptionDeltas;
      if (!podcast.isImportedMedia && !options?.suppressSyncDelta) {
        const delta: PendingSubscriptionDelta = {
          feedUrl: podcast.feedUrl,
          op: 'remove',
          timestamp: now,
        };
        await PineDatabase.recordSubscriptionDelta(delta);
        nextDeltas = [
          ...state.subscriptionDeltas.filter((d) => d.feedUrl !== podcast.feedUrl),
          delta,
        ];
      }

      set((s) => ({
        podcasts: s.podcasts.filter((p) => p.id !== podcastId),
        episodes: s.episodes.filter((e) => e.podcastId !== podcastId),
        playlists: updatedPlaylists,
        subscriptionDeltas: nextDeltas,
        tombstones: nextTombstones,
        playback: {
          ...s.playback,
          queueEpisodeIds: s.playback.queueEpisodeIds.filter((id) => !removedEpIds.has(id)),
        },
      }));

      syncAppIconBadge();
      scheduleSessionSave();
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot(true);
      recordLog('info', 'Subscriptions', `Unsubscribed from "${podcast.title}".`);
    },

    refreshPodcast: async (podcastId, force = false) => {
      const existingJob = inFlightRefreshByPodcast.get(podcastId);
      if (existingJob) return existingJob;

      const podcastAtStart = get().podcasts.find((p) => p.id === podcastId);
      if (!podcastAtStart || podcastAtStart.isImportedMedia) return { newCount: 0 };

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

          // Bypass stale pre-v4 HTTP 304 ETag cache once per session when a show has no valueBlock yet
          const needsV4vRevalidate =
            !podcastAtStart.valueBlock && !v4vRevalidatedPodcastIds.has(podcastId);
          const bypassConditionalCache = force || needsV4vRevalidate;

          const res = await fetchAndParseFeed(podcastAtStart.feedUrl, {
            username: podcastAtStart.settings.username,
            password,
            etag: bypassConditionalCache ? undefined : podcastAtStart.etag,
            lastModified: bypassConditionalCache ? undefined : podcastAtStart.lastModified,
            existingPodcastId: podcastId,
          });
          v4vRevalidatedPodcastIds.add(podcastId);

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
              await PineDatabase.deletePodcast(podcastId).catch(() => {});
              return { newCount: 0 };
            }
            set((s) => {
              if (isStaleOrRemoved() || !s.podcasts.some((p) => p.id === podcastId)) {
                return s;
              }
              return {
                podcasts: s.podcasts.map((p) => (p.id === podcastId ? touched : p)),
                artworkCacheEpoch: force ? s.artworkCacheEpoch + 1 : s.artworkCacheEpoch,
              };
            });
            if (!touched.artworkUrl?.trim()) {
              backfillPodcastArtworkAsync(
                touched.id,
                touched.feedUrl,
                touched.title,
                touched.settings
              );
            }
            if (!touched.valueBlock) {
              backfillPodcastValueBlockAsync(
                touched.id,
                touched.feedUrl,
                touched.settings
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

          const newEpisodeIds = new Set<string>();
          const newEpisodeTitles: string[] = [];
          const upserts: Episode[] = [];

          for (const incoming of res.parsed.episodes) {
            const existing = latestById.get(incoming.id);
            if (existing) {
              const sourceChanged =
                existing.mediaUrl !== incoming.mediaUrl ||
                existing.mediaType !== incoming.mediaType;
              if (sourceChanged && existing.downloadStatus === 'downloaded') {
                deleteLocalMediaFile(existing.localFileUri);
              }
              const merged: Episode = {
                ...incoming,
                pubDate: incoming.pubDate > 0 ? incoming.pubDate : existing.pubDate,
                positionMs: existing.positionMs,
                durationMs:
                  sourceChanged
                    ? incoming.durationMs
                    : existing.durationMs > 0
                      ? existing.durationMs
                      : incoming.durationMs,
                alternateMediaUrl:
                  incoming.alternateMediaUrl ??
                  (sourceChanged ? undefined : existing.alternateMediaUrl),
                alternateMediaType:
                  incoming.alternateMediaType ??
                  (sourceChanged ? undefined : existing.alternateMediaType),
                alternateMimeType:
                  incoming.alternateMimeType ??
                  (sourceChanged ? undefined : existing.alternateMimeType),
                artworkUrl: incoming.artworkUrl || existing.artworkUrl,
                isPlayed: existing.isPlayed,
                playedAt: existing.playedAt,
                isStarred: existing.isStarred,
                downloadStatus: sourceChanged ? 'not_downloaded' : existing.downloadStatus,
                downloadProgress: sourceChanged ? 0 : existing.downloadProgress,
                downloadedAutomatically: sourceChanged
                  ? false
                  : existing.downloadedAutomatically,
                localFileUri: sourceChanged ? undefined : existing.localFileUri,
                downloadedAt: sourceChanged ? undefined : existing.downloadedAt,
                chapters:
                  incoming.chapters.length > 0 ? incoming.chapters : existing.chapters,
                bookmarks: existing.bookmarks,
                isArchived: existing.isArchived,
                updatedAt: existing.updatedAt,
                addedAt: existing.addedAt,
              };
              upserts.push(merged);
              latestById.set(existing.id, merged);
            } else {
              newEpisodeIds.add(incoming.id);
              newEpisodeTitles.push(incoming.title);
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
          let resolvedValueBlock = res.parsed.podcast.valueBlock;
          if (
            !resolvedValueBlock &&
            !isPrivateFeedUrl(latestPodcast.feedUrl, latestPodcast.settings)
          ) {
            try {
              const creds = await get().getPodcastIndexCredentials();
              resolvedValueBlock = await lookupPodcastIndexValueBlock(
                latestPodcast.feedUrl,
                {
                  podcastIndexCreds: creds,
                  settings: latestPodcast.settings,
                }
              );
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
            subscribedAt: commitPodcast.subscribedAt,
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
            await PineDatabase.deletePodcast(podcastId).catch(() => {});
            return { newCount: 0 };
          }
          // Feed-metadata-only SQLite upsert preserves concurrent user state (position, played, starred, downloads, bookmarks)
          await PineDatabase.upsertRefreshedEpisodesBatch(upserts);
          if (isStaleOrRemoved()) {
            await PineDatabase.deletePodcast(podcastId).catch(() => {});
            return { newCount: 0 };
          }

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
              const sourceChanged =
                live.mediaUrl !== ep.mediaUrl || live.mediaType !== ep.mediaType;
              const isCurrent = s.playback.currentEpisodeId === ep.id;
              return {
                ...ep,
                positionMs: isCurrent
                  ? Math.max(live.positionMs, s.playback.positionMs)
                  : live.positionMs,
                durationMs:
                  live.durationMs > 0 && !sourceChanged ? live.durationMs : ep.durationMs,
                isPlayed: live.isPlayed,
                playedAt: live.playedAt,
                isStarred: live.isStarred,
                bookmarks: live.bookmarks,
                downloadStatus: sourceChanged ? ep.downloadStatus : live.downloadStatus,
                downloadProgress: sourceChanged ? ep.downloadProgress : live.downloadProgress,
                downloadedAutomatically: sourceChanged
                  ? ep.downloadedAutomatically
                  : live.downloadedAutomatically,
                localFileUri: sourceChanged ? ep.localFileUri : live.localFileUri,
                downloadedAt: sourceChanged ? ep.downloadedAt : live.downloadedAt,
                downloadError: sourceChanged ? ep.downloadError : live.downloadError,
                isArchived: live.isArchived,
                updatedAt: Math.max(live.updatedAt ?? 0, ep.updatedAt ?? 0),
              };
            });
            return {
              podcasts: s.podcasts.map((p) => (p.id === podcastId ? mergedPodcast : p)),
              episodes: [
                ...s.episodes.filter((e) => e.podcastId !== podcastId),
                ...mergedShowEps,
              ],
              artworkCacheEpoch:
                force || artworkChanged
                  ? s.artworkCacheEpoch + 1
                  : s.artworkCacheEpoch,
            };
          });

          if (newEpisodeIds.size > 0) {
            syncAppIconBadge();
            recordLog(
              'info',
              'Refresh',
              `"${mergedPodcast.title}": ${newEpisodeIds.size} new episode(s).`
            );

            if (mergedPodcast.settings.notificationsEnabled) {
              notifyNewEpisodes(mergedPodcast.title, newEpisodeTitles).catch(() => {});
            }

            // Combine per-podcast Auto-Download + Smart Playlist `autoDownloadMatching` rules!
            const perShowAuto = selectEpisodesForAutoDownload(
              mergedPodcast,
              allShowEps,
              get().settings,
              newEpisodeIds
            );
            const smartAuto = selectSmartPlaylistAutoDownloadIds(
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

            const newArchivable = allShowEps.filter((e) => newEpisodeIds.has(e.id));
            for (const newEp of newArchivable) {
              usePineNotesStore
                .getState()
                .maybeAutoArchiveEpisode(
                  buildCaptureInputFromStoreEpisode(newEp, mergedPodcast)
                )
                .catch(() => {});
            }
          }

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
    refreshDuePodcasts: async () => {
      const { podcasts, settings, isRefreshingAll } = get();
      if (isRefreshingAll) return { updatedShows: 0, newEpisodes: 0 };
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
      const due = selectDuePodcasts(podcasts, settings.autoRefreshIntervalMinutes);
      if (due.length === 0) return { updatedShows: 0, newEpisodes: 0 };

      set({ isRefreshingAll: true });
      let updatedShows = 0;
      let newEpisodes = 0;
      try {
        for (let i = 0; i < due.length; i += 6) {
          const batch = due.slice(i, i + 6);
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

      try {
        const targets = podcasts.filter((p) => !p.isImportedMedia);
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
      if (!startPod || startPod.isImportedMedia) {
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
      const updatedPod: Podcast = {
        ...latest,
        artworkUrl: finalArt,
        artworkUpdatedAt: now,
      };
      await PineDatabase.upsertPodcast(updatedPod);
      set((s) => ({
        podcasts: s.podcasts.map((p) => (p.id === podcastId ? updatedPod : p)),
        artworkCacheEpoch: s.artworkCacheEpoch + 1,
      }));
      recordLog('info', 'Artwork', `Refreshed artwork for "${updatedPod.title}".`);
      return { updated: Boolean(finalArt && finalArt !== prevArt), artworkUrl: finalArt };
    },

    refreshAllArtwork: async () => {
      if (get().isRefreshingArtwork) return { refreshed: 0, updated: 0 };
      set({ isRefreshingArtwork: true });
      let refreshed = 0;
      let updated = 0;

      try {
        const targets = get().podcasts.filter((p) => !p.isImportedMedia);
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
              const patched: Podcast = {
                ...latestNow,
                artworkUrl: finalArt,
                artworkUpdatedAt: now,
              };
              await PineDatabase.upsertPodcast(patched);
              set((s) => ({
                podcasts: s.podcasts.map((p) => (p.id === pod.id ? patched : p)),
              }));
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
      const podcast = get().podcasts.find((p) => p.id === podcastId);
      if (!podcast) return;

      let hasPassword = podcast.settings.hasPassword;
      if (newPassword !== undefined) {
        if (newPassword === null || newPassword === '') {
          await SecureSecrets.deletePodcastPassword(podcastId);
          hasPassword = false;
        } else {
          await SecureSecrets.setPodcastPassword(podcastId, newPassword);
          hasPassword = true;
        }
      }

      const updated: Podcast = {
        ...podcast,
        updatedAt: options?.remoteUpdatedAt ?? Date.now(),
        settings: {
          ...podcast.settings,
          ...patch,
          hasPassword,
        },
      };
      await PineDatabase.upsertPodcast(updated);
      set((s) => ({
        podcasts: s.podcasts.map((p) => (p.id === podcastId ? updated : p)),
      }));

      const currentEp = get().episodes.find(
        (e) => e.id === get().playback.currentEpisodeId
      );
      if (currentEp && currentEp.podcastId === podcastId) {
        const rules = resolveEffectivePlaybackRules(
          updated,
          get().settings,
          get().playback.activeMediaType
        );
        const appliedRate = audioController.applyPlaybackRate(rules.playbackSpeed);
        audioController.setVoiceBoost(rules.voiceBoost);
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
        set((s) => ({
          playback: { ...s.playback, playbackSpeed: appliedRate },
        }));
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
        scheduleCloudBackupSnapshot();
      }
    },

    reorderPodcastPriorities: async (orderedPodcastIds) => {
      const podcasts = get().podcasts;
      const priorityMap = new Map<string, number>();
      orderedPodcastIds.forEach((id, idx) => priorityMap.set(id, (idx + 1) * 10));
      const now = Date.now();

      const updated = podcasts.map((p) => {
        const priority = priorityMap.get(p.id);
        if (priority === undefined) return p;
        return { ...p, updatedAt: now, settings: { ...p.settings, priority } };
      });

      set({ podcasts: updated });
      for (const p of updated) {
        await PineDatabase.upsertPodcast(p);
      }
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    markAllEpisodesPlayed: async (podcastId, played) => {
      const now = Date.now();
      const changed: Episode[] = [];
      const nextEpisodes = get().episodes.map((ep) => {
        if (ep.podcastId !== podcastId || ep.isPlayed === played) return ep;
        const updated: Episode = {
          ...ep,
          isPlayed: played,
          playedAt: played ? now : undefined,
          positionMs: played ? ep.durationMs || ep.positionMs : 0,
          updatedAt: now,
        };
        changed.push(updated);
        return updated;
      });
      if (changed.length === 0) return;

      const curEpId = get().playback.currentEpisodeId;
      if (!played && curEpId && changed.some((e) => e.id === curEpId)) {
        thresholdFiredForEpisodeId = null;
        lastPersistedPosMs = 0;
        await audioController.seekToMs(0);
        set((s) => ({ playback: { ...s.playback, positionMs: 0 } }));
      }

      set({ episodes: nextEpisodes });
      syncAppIconBadge();
      await PineDatabase.upsertEpisodesBatch(changed);
      if (played) {
        await get().runRetentionCleanupForPodcast(podcastId);
      }
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    batchMarkEpisodesPlayed: async (episodeIds, played) => {
      if (episodeIds.length === 0) return;
      const targetSet = new Set(episodeIds);
      const now = Date.now();
      const changed: Episode[] = [];
      const affectedPodcastIds = new Set<string>();

      const nextEpisodes = get().episodes.map((ep) => {
        if (!targetSet.has(ep.id) || ep.isPlayed === played) return ep;
        affectedPodcastIds.add(ep.podcastId);
        const updated: Episode = {
          ...ep,
          isPlayed: played,
          playedAt: played ? now : undefined,
          positionMs: played ? ep.durationMs || ep.positionMs : 0,
          updatedAt: now,
        };
        changed.push(updated);
        return updated;
      });

      if (changed.length === 0) return;

      if (!played && get().playback.currentEpisodeId && targetSet.has(get().playback.currentEpisodeId!)) {
        thresholdFiredForEpisodeId = null;
        lastPersistedPosMs = 0;
        await audioController.seekToMs(0);
        set((s) => ({ playback: { ...s.playback, positionMs: 0 } }));
      }

      set({ episodes: nextEpisodes });
      syncAppIconBadge();
      await PineDatabase.upsertEpisodesBatch(changed);
      if (played) {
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
      await PineDatabase.upsertEpisodesBatch(changed);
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
      await get().setEpisodePlayed(episodeId, !ep.isPlayed);
    },

    setEpisodePlayed: async (episodeId, played, options) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep) return;
      const podcast = get().podcasts.find((p) => p.id === ep.podcastId);
      const now = Date.now();
      const livePos =
        get().playback.currentEpisodeId === episodeId
          ? get().playback.positionMs
          : ep.positionMs;
      const nextPosition = played
        ? options?.preservePositionMs
          ? Math.max(ep.positionMs, livePos)
          : ep.durationMs || ep.positionMs
        : 0;

      // If manually marking the currently loaded episode UNPLAYED, reset player to 0 so
      // the next status tick won't immediately re-mark it played!
      if (!played && get().playback.currentEpisodeId === episodeId) {
        thresholdFiredForEpisodeId = null;
        lastPersistedPosMs = 0;
        await audioController.seekToMs(0);
        set((s) => ({ playback: { ...s.playback, positionMs: 0 } }));
      } else if (
        played &&
        options?.preservePositionMs &&
        get().playback.currentEpisodeId === episodeId
      ) {
        thresholdFiredForEpisodeId = episodeId;
      }

      const updated: Episode = {
        ...ep,
        isPlayed: played,
        playedAt: played ? now : undefined,
        positionMs: nextPosition,
        updatedAt: now,
      };
      set((s) => ({
        episodes: s.episodes.map((e) => (e.id === episodeId ? updated : e)),
      }));
      syncAppIconBadge();
      await PineDatabase.updateEpisodePlaybackPosition(
        episodeId,
        updated.positionMs,
        updated.durationMs,
        updated.isPlayed,
        updated.playedAt
      );

      if (played && !options?.skipNotesCapture) {
        triggerPineNotesCapture(updated, podcast);
      }

      const totalSec = Math.round((updated.durationMs || 0) / 1000);
      const reportPosSec = played
        ? options?.preservePositionMs
          ? Math.round(nextPosition / 1000)
          : totalSec
        : 0;
      enqueueGPodderAction(
        podcast,
        updated,
        played ? 'play' : 'new',
        0,
        reportPosSec,
        totalSec
      );

      if (played) {
        await get().runRetentionCleanupForPodcast(ep.podcastId);
      }
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    dismissEpisode: async (episodeId) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep) return;
      if (get().playback.currentEpisodeId === episodeId) {
        clipOpSeq++;
        audioController.stopAndClear();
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
          },
        }));
      }
      if (ep.podcastId !== IMPORTED_MEDIA_PODCAST_ID) {
        if (ep.downloadStatus === 'downloading' || ep.downloadStatus === 'queued') {
          get().cancelDownload(episodeId);
        }
        const liveEp = get().episodes.find((e) => e.id === episodeId);
        if (liveEp && (liveEp.downloadStatus === 'downloaded' || Boolean(liveEp.localFileUri))) {
          await get().deleteDownload(episodeId);
        }
      }
      await get().setEpisodePlayed(episodeId, true, { skipNotesCapture: true });
    },

    toggleEpisodeStarred: async (episodeId) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep) return;
      const nextStarred = !ep.isStarred;
      set((s) => ({
        episodes: s.episodes.map((e) =>
          e.id === episodeId
            ? { ...e, isStarred: nextStarred, updatedAt: Date.now() }
            : e
        ),
      }));
      await PineDatabase.updateEpisodeStarred(episodeId, nextStarred);
      if (nextStarred) {
        const smartIds = selectSmartPlaylistAutoDownloadIds(
          get().playlists,
          get().episodes,
          buildPodcastsMap(get().podcasts)
        );
        if (smartIds.includes(episodeId)) {
          get().downloadEpisode(episodeId, { automatic: true }).catch(() => {});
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
      const nextTombstones = {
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
      await PineDatabase.saveSyncTombstones(nextTombstones);
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    loadExternalChaptersForEpisode: async (episodeId) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep || !ep.chaptersUrl) return;
      const fetched = await fetchExternalChapters(ep.chaptersUrl);
      if (fetched.length === 0) return;

      // Merge ONLY chapters into LATEST state (never clobber stars/bookmarks/progress!)
      set((s) => ({
        episodes: s.episodes.map((e) =>
          e.id === episodeId ? { ...e, chapters: fetched } : e
        ),
      }));
      if (get().playback.currentEpisodeId === episodeId) {
        lastChapterIdxForSleep = getActiveChapterIndex(
          fetched,
          get().playback.positionMs
        );
      }
      await PineDatabase.updateEpisodeChapters(episodeId, fetched);
    },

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
      if (epAtStart.podcastId === IMPORTED_MEDIA_PODCAST_ID) return;

      // Claim synchronously BEFORE any await (including network preflight) so cancelDownload() can abort cleanly!
      pendingDownloadClaims.add(episodeId);
      const token = downloadOpCounter++;
      activeDownloadTokens.set(episodeId, token);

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
          ...(silentStreamCache
            ? {
                silentStreamCacheById: {
                  ...s.silentStreamCacheById,
                  [episodeId]: true,
                },
              }
            : {}),
        }));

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
          outcome = await downloadEpisodeMedia(ep, podcast, password, {
            onProgress: (ratio, bytesWritten, totalBytes) => {
              if (activeDownloadTokens.get(episodeId) !== token) return;
              const now = Date.now();
              if (now - lastProgressPush < 180 && ratio < 1) return;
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
          });
        } catch (err) {
          if (activeDownloadTokens.get(episodeId) !== token) return;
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

        // Unexpected OS-level cancellation while token is still current: re-queue cleanly (or revert if silent cache)
        if (outcome.cancelled) {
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
      setTimeout(() => {
        get().drainQueuedDownloads().catch(() => {});
      }, 50);
    },

    deleteImportedEpisode: async (episodeId) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep || ep.podcastId !== IMPORTED_MEDIA_PODCAST_ID) return;
      if (get().playback.currentEpisodeId === episodeId) {
        clipOpSeq++;
        audioController.stopAndClear();
        set((s) => ({
          playback: {
            ...s.playback,
            currentEpisodeId: null,
            activeMediaType: 'audio',
            usingAlternateMedia: false,
            isPlaying: false,
            positionMs: 0,
            durationMs: 0,
          },
        }));
      }
      deleteLocalMediaFile(ep.localFileUri);
      await PineDatabase.deleteEpisode(episodeId);
      set((s) => ({
        episodes: s.episodes.filter((e) => e.id !== episodeId),
        playback: {
          ...s.playback,
          queueEpisodeIds: s.playback.queueEpisodeIds.filter((id) => id !== episodeId),
        },
      }));
      scheduleSessionSave();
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
      setTimeout(() => {
        get().drainQueuedDownloads().catch(() => {});
      }, 50);
      return { deletedCount: targets.length, skippedCurrent };
    },

    runRetentionCleanupForPodcast: async (podcastId, shieldEpisodeId) => {
      const state = get();
      const podcast = state.podcasts.find((p) => p.id === podcastId);
      if (!podcast || podcast.isImportedMedia) return 0;
      const podcastEps = state.episodes.filter((e) => e.podcastId === podcastId);
      const shielded =
        shieldEpisodeId !== undefined
          ? shieldEpisodeId
          : state.playback.currentEpisodeId;
      const idsToDelete = selectEpisodesForRetentionCleanup(
        podcast,
        podcastEps,
        state.settings,
        shielded
      );
      if (idsToDelete.length === 0) return 0;

      const idSet = new Set(idsToDelete);
      for (const ep of podcastEps) {
        if (idSet.has(ep.id)) {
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
      recordLog(
        'info',
        'Retention',
        `Cleaned up ${idsToDelete.length} downloaded episode(s) for "${podcast.title}".`
      );
      return idsToDelete.length;
    },

    runRetentionCleanupAll: async () => {
      let total = 0;
      for (const pod of get().podcasts) {
        if (pod.isImportedMedia) continue;
        total += await get().runRetentionCleanupForPodcast(pod.id);
      }
      return total;
    },

    importLocalMediaFile: async ({ uri, name, mimeType, size }) => {
      const now = Date.now();
      let container = get().podcasts.find((p) => p.id === IMPORTED_MEDIA_PODCAST_ID);
      if (!container) {
        container = {
          id: IMPORTED_MEDIA_PODCAST_ID,
          feedUrl: 'pine://imported-media',
          title: 'Imported Media',
          author: 'Local Audio & Video Files',
          description:
            'Standalone audio and video files imported into Pine (Downcast Imported Media).',
          artworkUrl: '',
          categories: ['Imported'],
          explicit: false,
          isImportedMedia: true,
          lastRefreshedAt: now,
          subscribedAt: now,
          settings: { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'off', priority: 999 },
        };
        await PineDatabase.upsertPodcast(container);
        set((s) => ({ podcasts: [...s.podcasts, container!] }));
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

      await PineDatabase.upsertEpisode(episode);
      set((s) => ({ episodes: [episode, ...s.episodes] }));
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
          feedUrl: 'pine://imported-media',
          title: 'Imported Media',
          author: 'Local & Direct URL Media',
          description:
            'Standalone audio and video files imported into Pine from local storage or direct URLs.',
          artworkUrl: '',
          categories: ['Imported'],
          explicit: false,
          isImportedMedia: true,
          lastRefreshedAt: now,
          subscribedAt: now,
          settings: { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'off', priority: 999 },
        };
        await PineDatabase.upsertPodcast(container);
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

      await PineDatabase.upsertEpisode(episode);
      set((s) => ({ episodes: [episode, ...s.episodes] }));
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
      const existing = get().playlists.find((p) => p.id === playlistId);
      if (!existing) return;
      const updated: Playlist = {
        ...existing,
        ...patch,
        updatedAt: Date.now(),
      };
      await PineDatabase.upsertPlaylist(updated);
      set((s) => ({
        playlists: s.playlists.map((p) => (p.id === playlistId ? updated : p)),
      }));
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
      await PineDatabase.saveSyncTombstones(nextTombstones);
      set((s) => ({
        playlists: s.playlists.filter((p) => p.id !== playlistId),
        tombstones: nextTombstones,
      }));
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot(true);
    },

    reorderPlaylists: async (orderedIds) => {
      const byId = new Map(get().playlists.map((p) => [p.id, p]));
      const reordered: Playlist[] = [];
      orderedIds.forEach((id, idx) => {
        const pl = byId.get(id);
        if (pl) reordered.push({ ...pl, displayOrder: idx, updatedAt: Date.now() });
      });
      set({ playlists: reordered });
      for (const pl of reordered) {
        await PineDatabase.upsertPlaylist(pl);
      }
      schedulePearSnapshotPush();
      scheduleCloudBackupSnapshot();
    },

    addEpisodeToManualPlaylist: async (playlistId, episodeId) => {
      const pl = get().playlists.find((p) => p.id === playlistId);
      if (!pl || pl.isSmart) return;
      if (pl.manualEpisodeIds.includes(episodeId)) return;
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
      const toIndex = fromIndex + direction;
      if (fromIndex < 0 || toIndex < 0 || toIndex >= next.length) return;
      const [item] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, item);
      await get().updatePlaylist(playlistId, {
        manualEpisodeIds: next,
        sortOrder: 'manual',
      });
    },

    playEpisode: async (episodeId, options) => {
      const reqId = ++playRequestCounter;
      clipOpSeq++;
      const state = get();
      const episode = state.episodes.find((e) => e.id === episodeId);
      if (!episode) return;
      const podcast = state.podcasts.find((p) => p.id === episode.podcastId);

      // Flush outgoing episode progress, listening stats & Smart Speed time saved before switching!
      flushSmartSpeedSaved(true);
      if (state.playback.currentEpisodeId && state.playback.currentEpisodeId !== episodeId) {
        const outgoingId = state.playback.currentEpisodeId;
        // Cancel unfinished silent stream-cache download if user switches away early
        if (state.silentStreamCacheById[outgoingId]) {
          get().cancelDownload(outgoingId);
        }
        const outgoing = state.episodes.find((e) => e.id === outgoingId);
        if (outgoing) {
          flushListeningStats(outgoing.podcastId, true);
          commitCurrentPositionToEpisodesList(
            outgoing.id,
            state.playback.positionMs,
            state.playback.durationMs
          );
          const outPod = state.podcasts.find((p) => p.id === outgoing.podcastId);
          enqueueGPodderAction(
            outPod,
            outgoing,
            'play',
            0,
            Math.round(state.playback.positionMs / 1000),
            Math.round((state.playback.durationMs || outgoing.durationMs) / 1000)
          );
        }
      }

      const isLocal =
        episode.downloadStatus === 'downloaded' && localFileExists(episode.localFileUri);
      if (!isLocal) {
        if (
          (episode.downloadStatus === 'queued' ||
            episode.downloadStatus === 'downloading') &&
          !state.settings.playableDownloads
        ) {
          throw new Error(
            'Playable Downloads is turned off in Settings. Wait for this download to complete or enable Playable Downloads to stream while downloading.'
          );
        }
        const net = await canStreamOnCurrentNetwork(state.settings.wifiOnlyStreaming);
        if (reqId !== playRequestCounter) return;
        if (!net.allowed) {
          throw new Error(net.reason || 'Streaming blocked by network settings.');
        }
      }

      const rules = resolveEffectivePlaybackRules(
        podcast,
        state.settings,
        episode.mediaType
      );

      let startPos =
        options?.startPositionMs !== undefined
          ? options.startPositionMs
          : episode.isPlayed
            ? 0
            : episode.positionMs;

      if (
        options?.startPositionMs === undefined &&
        startPos === 0 &&
        rules.skipIntroSeconds > 0
      ) {
        const skipIntroMs = rules.skipIntroSeconds * 1000;
        if (episode.durationMs <= 0 || skipIntroMs < episode.durationMs - 5000) {
          startPos = skipIntroMs;
        }
      }

      // Build playback queue from full sorted podcast list if no explicit queue passed
      let queueIds = options?.queueIds;
      if (!queueIds) {
        const sortOrder = podcast?.isImportedMedia
          ? state.settings.localEpisodesSort === 'date_asc'
            ? 'oldest_first'
            : 'newest_first'
          : podcast?.settings.episodeSortOrder ?? 'newest_first';
        const sameShow = state.episodes
          .filter((e) => e.podcastId === episode.podcastId && !e.isArchived)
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
        // Preserve full unplayed show list (plus current episode) so Loop Lists never loops 1 track!
        queueIds = sameShow
          .filter((e) => e.id === episodeId || !e.isPlayed)
          .map((e) => e.id);
      }

      // Default ad-hoc playback clears stale activePlaylistId unless explicitly provided
      const activePlaylistId =
        options?.playlistId !== undefined ? options.playlistId : null;

      const feedPassword = podcast?.settings.hasPassword
        ? await SecureSecrets.getPodcastPassword(podcast.id)
        : undefined;
      if (reqId !== playRequestCounter) return;

      // Load native controller FIRST to get the authoritative generation token!
      let loadRes: Awaited<ReturnType<typeof audioController.loadAndPlay>> | null = null;
      let usedArchivedFallback = false;
      const playParams = {
        episode,
        podcast,
        feedPassword,
        startPositionMs: startPos,
        playbackRate: rules.playbackSpeed,
        skipForwardSeconds: rules.skipForwardSeconds,
        skipBackwardSeconds: rules.skipBackwardSeconds,
        autoPlay: true,
        showLockScreenArtwork: state.settings.lockScreenArtwork,
        remoteMediaSkip: state.settings.remoteMediaSkip,
        volumeAdjustment: state.settings.volumeAdjustment,
        smartSpeed: state.settings.smartSpeed,
        smartSpeedLevel: state.settings.smartSpeedLevel ?? 'gentle',
        voiceBoost: rules.voiceBoost,
      };
      try {
        loadRes = await audioController.loadAndPlay(playParams);
      } catch (err) {
        if (reqId !== playRequestCounter) return;
        if (!isLocal && !podcast?.isImportedMedia) {
          try {
            const epKey = computeEpisodeKey({
              feedUrl: podcast?.feedUrl,
              guid: episode.guid || episode.id,
              mediaUrl: episode.mediaUrl,
            });
            const archivedUrl = await usePineNotesStore
              .getState()
              .getArchivedMediaUrl(epKey);
            if (reqId !== playRequestCounter) return;
            if (archivedUrl) {
              loadRes = await audioController.loadAndPlay({
                ...playParams,
                overrideMediaUrl: archivedUrl,
              });
              usedArchivedFallback = true;
            }
          } catch {
            // Preserve original load failure below
          }
        }
        if (!loadRes) {
          const msg = err instanceof Error ? err.message : 'Unable to start playback.';
          set((s) => ({
            playback: {
              ...s.playback,
              isPlaying: false,
              isBuffering: false,
              playbackError: msg,
            },
          }));
          throw err;
        }
      }

      if (reqId !== playRequestCounter || loadRes.superseded) {
        if (!loadRes.superseded) {
          audioController.pause();
        }
        return;
      }
      const { generation, effectiveRate } = loadRes;

      activePlaybackGen = generation;
      archiveFallbackTriedForGen = usedArchivedFallback ? generation : 0;
      usingArchivedMediaForGen = usedArchivedFallback ? generation : 0;
      lastPersistedPosMs = startPos;
      lastPosDbWriteAt = Date.now();
      pausedAtMs = null;
      thresholdFiredForEpisodeId = episode.isPlayed ? episode.id : null;
      smartSkipEpisodeId = episode.id;
      dismissedSmartSkipKeys.clear();
      dismissedSmartSkipRanges = [];
      smartSkipCacheKey = '';
      smartSkipLastExactAdRef = null;
      smartSkipLastAdCacheRef = null;
      smartSkipLastNoteAdRef = null;
      smartSkipCachedSegments = [];
      lastChapterIdxForSleep = getActiveChapterIndex(episode.chapters, startPos);
      chapterSleepArmed = get().playback.sleepTimer.type === 'end_of_chapter';

      set((s) => ({
        playback: {
          ...s.playback,
          currentEpisodeId: episodeId,
          queueEpisodeIds: queueIds!,
          activePlaylistId,
          activeMediaType: episode.mediaType,
          usingAlternateMedia: false,
          videoReadyGen:
            episode.mediaType === 'video'
              ? s.playback.videoReadyGen + 1
              : s.playback.videoReadyGen,
          positionMs: startPos,
          durationMs: episode.durationMs,
          playbackSpeed: effectiveRate,
          volume: audioController.getBaseVolume(),
          smartSpeedTrimming: false,
          isPlaying: true,
          isBuffering: !isLocal,
          clipEndMs:
            typeof options?.clipEndMs === 'number' && options.clipEndMs > startPos
              ? options.clipEndMs
              : null,
          activeAdSegment: null,
          lastSmartSkipNotice: null,
          playbackError: null,
        },
      }));

      scheduleSessionSave();

      if (episode.chaptersUrl && episode.chapters.length === 0) {
        get().loadExternalChaptersForEpisode(episodeId).catch(() => {});
      }

      // Seamlessly cache remote non-HLS episodes quietly in the background while streaming
      // (respecting Wi-Fi Only Downloads and skipping when already playing from Archive)
      if (
        !usedArchivedFallback &&
        !isLocal &&
        episode.podcastId !== IMPORTED_MEDIA_PODCAST_ID &&
        !isHlsStreamUrl(episode.mediaUrl, episode.mimeType)
      ) {
        const netDl = await canDownloadOnCurrentNetwork(
          get().settings.wifiOnlyDownloads
        );
        if (netDl.allowed) {
          const freshEp = get().episodes.find((e) => e.id === episodeId);
          if (
            freshEp &&
            freshEp.downloadStatus !== 'downloaded' &&
            freshEp.downloadStatus !== 'downloading'
          ) {
            const alreadyQueued = freshEp.downloadStatus === 'queued';
            get()
              .downloadEpisode(episodeId, {
                automatic: true,
                bypassWifiCheck: false,
                bypassQueueLimit: true,
                silentStreamCache: !alreadyQueued,
              })
              .catch(() => {});
          }
        }
      }

      // Non-blocking lookup/pre-warm of hashed ad timestamps only when Smart Skip is active (Auto or Manual)
      if (rules.smartSkipMode !== 'off') {
        usePineNotesStore
          .getState()
          .ensureAdTimestampsForEpisode({
            ...buildCaptureInputFromStoreEpisode(episode, podcast),
            localFilePath: isLocal ? episode.localFileUri : undefined,
          })
          .catch(() => {});
      }

      usePineNotesStore
        .getState()
        .maybeAutoArchiveEpisode({
          ...buildCaptureInputFromStoreEpisode(episode, podcast),
          localFilePath: isLocal ? episode.localFileUri : undefined,
        })
        .catch(() => {});

      recordLog('info', 'Playback', `Playing "${episode.title}" at ${effectiveRate}x.`);
    },

    playEpisodeClip: async (episodeId, startMs, endMs) => {
      const safeStart = Math.max(0, Math.round(startMs));
      const safeEnd = Math.max(safeStart + 1000, Math.round(endMs));
      const state = get();
      if (state.playback.currentEpisodeId === episodeId && activePlaybackGen > 0) {
        const myClipSeq = ++clipOpSeq;
        const myGen = activePlaybackGen;
        set((s) => ({ playback: { ...s.playback, clipEndMs: safeEnd } }));
        await audioController.seekToMs(safeStart);
        if (
          clipOpSeq !== myClipSeq ||
          activePlaybackGen !== myGen ||
          get().playback.currentEpisodeId !== episodeId
        ) {
          return;
        }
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

    setActiveClipEndMs: (endMs) => {
      clipOpSeq++;
      set((s) => ({
        playback: {
          ...s.playback,
          clipEndMs:
            typeof endMs === 'number' && Number.isFinite(endMs) && endMs > 0
              ? Math.round(endMs)
              : null,
        },
      }));
    },

    playPlaylist: async (playlistId, startEpisodeId) => {
      const state = get();
      const playlist = state.playlists.find((p) => p.id === playlistId);
      if (!playlist) return false;

      const podMap = buildPodcastsMap(state.podcasts);
      const list = evaluatePlaylist(playlist, state.episodes, podMap);
      if (list.length === 0) return false;

      let target = list[0];
      if (startEpisodeId) {
        const match = list.find((e) => e.id === startEpisodeId);
        if (match) target = match;
      } else if (state.settings.priorityPlay) {
        const unplayed = list.filter((e) => !e.isPlayed);
        const prioritized = sortByPriorityThenNewest(
          unplayed.length > 0 ? unplayed : list,
          podMap
        );
        if (prioritized.length > 0) target = prioritized[0];
      }

      const queueIds = list.map((e) => e.id);

      await get().playEpisode(target.id, {
        playlistId,
        queueIds,
      });
      return true;
    },

    playNextInQueue: (episodeId) => {
      set((s) => {
        const current = s.playback.currentEpisodeId;
        const filtered = s.playback.queueEpisodeIds.filter((id) => id !== episodeId);
        if (!current) {
          return {
            playback: { ...s.playback, queueEpisodeIds: [episodeId, ...filtered] },
          };
        }
        const curIdx = filtered.indexOf(current);
        const insertAt = curIdx >= 0 ? curIdx + 1 : 0;
        filtered.splice(insertAt, 0, episodeId);
        return {
          playback: { ...s.playback, queueEpisodeIds: filtered },
        };
      });
      scheduleSessionSave();
    },

    addToQueueEnd: (episodeId) => {
      set((s) => {
        if (s.playback.queueEpisodeIds.includes(episodeId)) return s;
        return {
          playback: {
            ...s.playback,
            queueEpisodeIds: [...s.playback.queueEpisodeIds, episodeId],
          },
        };
      });
      scheduleSessionSave();
    },

    removeFromQueue: (episodeId) => {
      set((s) => ({
        playback: {
          ...s.playback,
          queueEpisodeIds: s.playback.queueEpisodeIds.filter((id) => id !== episodeId),
        },
      }));
      scheduleSessionSave();
    },

    togglePlayPause: async () => {
      const state = get();
      const epId = state.playback.currentEpisodeId;
      if (!epId) return;

      const ep = state.episodes.find((e) => e.id === epId);
      if (!ep) return;

      if (state.playback.isPlaying) {
        playRequestCounter++;
        clipOpSeq++;
        audioController.pause();
        pausedAtMs = Date.now();
        flushListeningStats(ep.podcastId, true);
        flushSmartSpeedSaved(true);
        commitCurrentPositionToEpisodesList(
          ep.id,
          state.playback.positionMs,
          state.playback.durationMs
        );
        const podcast = state.podcasts.find((p) => p.id === ep.podcastId);
        enqueueGPodderAction(
          podcast,
          ep,
          'play',
          0,
          Math.round(state.playback.positionMs / 1000),
          Math.round((state.playback.durationMs || ep.durationMs) / 1000)
        );
        schedulePearSnapshotPush();
        scheduleCloudBackupSnapshot();
        set((s) => ({ playback: { ...s.playback, isPlaying: false } }));
        return;
      }

      // If cold-restored session (never loaded into controller yet), load now
      if (activePlaybackGen === 0) {
        await get().playEpisode(epId, {
          playlistId: state.playback.activePlaylistId,
          queueIds: state.playback.queueEpisodeIds,
          startPositionMs: ep.isPlayed ? 0 : ep.positionMs,
        });
        return;
      }

      const resumeReqId = ++playRequestCounter;
      const resumeGen = activePlaybackGen;

      const isLocal =
        !state.playback.usingAlternateMedia &&
        ep.downloadStatus === 'downloaded' &&
        localFileExists(ep.localFileUri);
      if (!isLocal) {
        const net = await canStreamOnCurrentNetwork(state.settings.wifiOnlyStreaming);
        if (resumeReqId !== playRequestCounter || activePlaybackGen !== resumeGen) return;
        if (!net.allowed) {
          throw new Error(net.reason || 'Streaming blocked by network settings.');
        }
      }

      // Smart Resume-Back after pause (> 5s)
      if (pausedAtMs !== null && Date.now() - pausedAtMs > 5000) {
        const rewindMs = state.settings.resumeBackSeconds * 1000;
        if (rewindMs > 0) {
          const nextPos = Math.max(0, state.playback.positionMs - rewindMs);
          await audioController.seekToMs(nextPos);
          if (resumeReqId !== playRequestCounter || activePlaybackGen !== resumeGen) return;
          set((s) => ({ playback: { ...s.playback, positionMs: nextPos } }));
        }
      }
      if (resumeReqId !== playRequestCounter || activePlaybackGen !== resumeGen) return;
      pausedAtMs = null;
      audioController.play();
      set((s) => ({
        playback: { ...s.playback, isPlaying: true, clipEndMs: null },
      }));
    },

    pausePlayback: () => {
      playRequestCounter++;
      clipOpSeq++;
      const state = get();
      audioController.pause();
      pausedAtMs = Date.now();
      flushSmartSpeedSaved(true);
      if (state.playback.currentEpisodeId) {
        const ep = state.episodes.find((e) => e.id === state.playback.currentEpisodeId);
        if (ep) {
          flushListeningStats(ep.podcastId, true);
          commitCurrentPositionToEpisodesList(
            ep.id,
            state.playback.positionMs,
            state.playback.durationMs
          );
          schedulePearSnapshotPush();
          scheduleCloudBackupSnapshot();
        }
      }
      set((s) => ({
        playback: { ...s.playback, isPlaying: false, clipEndMs: null },
      }));
    },

    seekToMs: async (positionMs) => {
      clipOpSeq++;
      const { playback, episodes, podcasts, settings } = get();
      if (!playback.currentEpisodeId) return;
      const prevPosMs = playback.positionMs;
      const maxMs = playback.durationMs > 0 ? playback.durationMs : Number.MAX_SAFE_INTEGER;
      const clamped = Math.max(0, Math.min(maxMs, Math.round(positionMs)));
      lastPersistedPosMs = clamped;

      let nextActiveAdSegment: SmartSkipSegment | null = null;
      if (playback.currentEpisodeId) {
        const curEp = episodes.find((e) => e.id === playback.currentEpisodeId);
        if (curEp) {
          const curPod = podcasts.find((p) => p.id === curEp.podcastId);
          const effectiveDur = playback.durationMs || curEp.durationMs;
          const segments = getSmartSkipSegmentsForEpisode(curEp, curPod, effectiveDur);
          if (clamped < prevPosMs) {
            const containing = findContainingAdSegment(clamped / 1000, segments);
            if (containing) {
              dismissedSmartSkipKeys.add(containing.key);
              dismissedSmartSkipRanges.push({
                startSec: containing.startSec,
                endSec: containing.endSec,
              });
            }
          }
          const rules = resolveEffectivePlaybackRules(
            curPod,
            settings,
            playback.activeMediaType
          );
          if (rules.smartSkipMode === 'manual') {
            nextActiveAdSegment = findActiveManualAdSegment(clamped / 1000, segments);
          }
        }
      }

      set((s) => ({
        playback: {
          ...s.playback,
          positionMs: clamped,
          clipEndMs: null,
          activeAdSegment: nextActiveAdSegment,
          ...(clamped < prevPosMs ? { lastSmartSkipNotice: null } : {}),
        },
      }));
      await audioController.seekToMs(clamped);

      if (playback.currentEpisodeId) {
        const curEp = episodes.find((e) => e.id === playback.currentEpisodeId);
        if (curEp && curEp.chapters.length > 0) {
          lastChapterIdxForSleep = getActiveChapterIndex(curEp.chapters, clamped);
        }
        commitCurrentPositionToEpisodesList(
          playback.currentEpisodeId,
          clamped,
          playback.durationMs
        );
      }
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
      await get().seekToMs(state.playback.positionMs + rules.skipForwardSeconds * 1000);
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
      await get().seekToMs(state.playback.positionMs - rules.skipBackwardSeconds * 1000);
    },

    skipToNextChapter: async () => {
      const state = get();
      const ep = state.episodes.find((e) => e.id === state.playback.currentEpisodeId);
      if (!ep || ep.chapters.length === 0) {
        await get().playNextEpisode();
        return;
      }
      const next = getNextChapter(ep.chapters, state.playback.positionMs);
      if (next) {
        await get().seekToMs(next.startMs);
      } else {
        await get().playNextEpisode();
      }
    },

    skipToPreviousChapter: async () => {
      const state = get();
      const ep = state.episodes.find((e) => e.id === state.playback.currentEpisodeId);
      if (!ep || ep.chapters.length === 0) {
        if (state.playback.positionMs > 5000) {
          await get().seekToMs(0);
        } else {
          await get().playPreviousEpisode();
        }
        return;
      }
      const prev = getPreviousChapter(ep.chapters, state.playback.positionMs);
      if (prev) {
        await get().seekToMs(prev.startMs);
      } else {
        await get().playPreviousEpisode();
      }
    },

    playNextEpisode: async () => {
      const state = get();
      if (!state.playback.currentEpisodeId) {
        if (state.playback.queueEpisodeIds.length === 0) {
          audioController.pause();
          set((s) => ({ playback: { ...s.playback, isPlaying: false } }));
          return;
        }
        await get().playEpisode(state.playback.queueEpisodeIds[0], {
          playlistId: state.playback.activePlaylistId,
          queueIds: state.playback.queueEpisodeIds,
        });
        return;
      }
      const { nextId, queueIds, looped } = resolveNextEpisodeSelection(
        state.playback.currentEpisodeId,
        state,
        { allowLoop: true }
      );
      if (!nextId) {
        audioController.pause();
        set((s) => ({ playback: { ...s.playback, isPlaying: false } }));
        return;
      }
      await get().playEpisode(nextId, {
        playlistId: state.playback.activePlaylistId,
        queueIds,
        startPositionMs: looped ? 0 : undefined,
      });
    },

    playPreviousEpisode: async () => {
      const { playback } = get();
      if (playback.positionMs > 5000) {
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
        });
      } else {
        await get().seekToMs(0);
      }
    },

    setPlaybackSpeed: async (rate, saveToCurrentPodcast = false) => {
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
      const effectiveDur = state.playback.durationMs || ep.durationMs;
      const posSec = state.playback.positionMs / 1000;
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
      const rawTargetMs = Math.round(target.endSec * 1000);
      const targetMs =
        effectiveDur > 0 ? Math.min(effectiveDur, rawTargetMs) : rawTargetMs;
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
      await get().seekToMs(targetMs);
      recordLog(
        'info',
        'SmartSkip',
        `Manually skipped ${target.sponsor ? `${target.sponsor} ` : ''}ad (${Math.round(target.startSec)}s → ${Math.round(target.endSec)}s).`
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
      await get().seekToMs(Math.round(notice.startSec * 1000));
    },

    dismissSmartSkipNotice: () => {
      set((s) => ({
        playback: {
          ...s.playback,
          lastSmartSkipNotice: null,
        },
      }));
    },

    setPlayerVolume: (volume) => {
      const clamped = Math.max(0, Math.min(1, volume));
      audioController.setUserVolume(clamped);
      set((s) => ({
        playback: { ...s.playback, volume: clamped },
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
      audioController.restoreBaseVolume();
      chapterSleepArmed = false;

      if (mode.type === 'off') {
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
        lastChapterIdxForSleep = ep
          ? getActiveChapterIndex(ep.chapters, get().playback.positionMs)
          : -1;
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

    switchCurrentEpisodeMediaVariant: async () => {
      const state = get();
      const epId = state.playback.currentEpisodeId;
      if (!epId) return null;
      const episode = state.episodes.find((e) => e.id === epId);
      if (!episode || !episode.alternateMediaUrl || !episode.alternateMediaType) {
        return null;
      }

      const podcast = state.podcasts.find((p) => p.id === episode.podcastId);
      const nextUsingAlternate = !state.playback.usingAlternateMedia;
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

      const reqId = ++playRequestCounter;
      clipOpSeq++;
      if (!willUseLocal) {
        const net = await canStreamOnCurrentNetwork(state.settings.wifiOnlyStreaming);
        if (reqId !== playRequestCounter) return null;
        if (!net.allowed) {
          throw new Error(net.reason || 'Streaming blocked by network settings.');
        }
      }

      const startPosMs = state.playback.positionMs;
      const wasPlaying = state.playback.isPlaying;
      const rules = resolveEffectivePlaybackRules(podcast, state.settings, nextMediaType);
      const feedPassword = podcast?.settings.hasPassword
        ? await SecureSecrets.getPodcastPassword(podcast.id)
        : undefined;
      if (reqId !== playRequestCounter) return null;

      const loadRes = await audioController.loadAndPlay({
        episode,
        podcast,
        feedPassword,
        startPositionMs: startPosMs,
        playbackRate: rules.playbackSpeed,
        skipForwardSeconds: rules.skipForwardSeconds,
        skipBackwardSeconds: rules.skipBackwardSeconds,
        autoPlay: wasPlaying,
        showLockScreenArtwork: state.settings.lockScreenArtwork,
        remoteMediaSkip: state.settings.remoteMediaSkip,
        volumeAdjustment: state.settings.volumeAdjustment,
        smartSpeed: state.settings.smartSpeed,
        smartSpeedLevel: state.settings.smartSpeedLevel ?? 'gentle',
        voiceBoost: rules.voiceBoost,
        overrideMediaUrl,
        overrideMediaType: nextMediaType,
      });

      if (reqId !== playRequestCounter || loadRes.superseded) {
        if (!loadRes.superseded) {
          audioController.pause();
        }
        return null;
      }

      activePlaybackGen = loadRes.generation;
      set((s) => ({
        playback: {
          ...s.playback,
          activeMediaType: nextMediaType,
          usingAlternateMedia: nextUsingAlternate,
          videoReadyGen:
            nextMediaType === 'video'
              ? s.playback.videoReadyGen + 1
              : s.playback.videoReadyGen,
          playbackSpeed: loadRes.effectiveRate,
          smartSpeedTrimming: false,
          isPlaying: wasPlaying,
          isBuffering: wasPlaying && !willUseLocal,
          playbackError: null,
        },
      }));

      recordLog(
        'info',
        'Playback',
        `Switched "${episode.title}" stream to ${nextMediaType.toUpperCase()} at ${Math.round(startPosMs / 1000)}s.`
      );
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
      await persistCloudBackupSnapshotNow();
    },

    runCloudBackupNow: async () => {
      const res = await persistCloudBackupSnapshotNow();
      recordLog(
        'info',
        'CloudBackup',
        res.written
          ? `Updated OS cloud recovery snapshot (${Math.max(1, Math.round(res.sizeBytes / 1024))} KB).`
          : 'All cloud backup categories are disabled.'
      );
      return res;
    },

    restoreFromCloudBackupSnapshot: async () => {
      const snap = await readCloudBackupSnapshot();
      if (!snap) {
        return { podcastsRestored: 0, playlistsRestored: 0, episodeStatesApplied: 0 };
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
        let playlistsRestored = 0;
        let episodeStatesApplied = 0;
        let anyPodcastFailedOffline = false;

        const restoredFlags = {
          settings: false,
          episodes: false,
          podcasts: false,
          playlists: false,
        };

        // 0. Restore Zapstore receipt and Pine Notes anonymous credit key if present in cloud snapshot
        if (snap.unlockReceipt && isValidUnlockReceipt(snap.unlockReceipt)) {
          await savePersistedUnlockReceipt(snap.unlockReceipt).catch(() => {});
        }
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
          const targets = snap.podcasts.filter((p) => !p.isImportedMedia);
          for (let i = 0; i < targets.length; i += 4) {
            const batch = targets.slice(i, i + 4);
            await Promise.allSettled(
              batch.map(async (pod) => {
                const cleanUrl = normalizeFeedUrl(pod.feedUrl);
                const existingPod = get().podcasts.find(
                  (p) => normalizeFeedUrl(p.feedUrl) === cleanUrl
                );
                const mergedSettings: PodcastOverrideSettings = {
                  ...DEFAULT_PODCAST_SETTINGS,
                  ...pod.settings,
                  hasPassword: existingPod?.settings.hasPassword ?? false,
                };
                try {
                  const subscribed = await get().subscribeToFeed(cleanUrl, undefined, {
                    suppressSyncDelta: true,
                    fallbackArtworkUrl: pod.artworkUrl,
                  });
                  await get().updatePodcastSettings(subscribed.id, mergedSettings, undefined, {
                    fromRemote: true,
                    remoteUpdatedAt: pod.updatedAt,
                  });
                  podcastsRestored++;
                } catch {
                  anyPodcastFailedOffline = true;
                  const fallbackPod: Podcast = {
                    ...pod,
                    feedUrl: cleanUrl,
                    settings: mergedSettings,
                  };
                  await PineDatabase.upsertPodcast(fallbackPod);
                  set((s) => ({
                    podcasts: s.podcasts.some((p) => p.id === fallbackPod.id)
                      ? s.podcasts
                      : [...s.podcasts, fallbackPod],
                  }));
                  podcastsRestored++;
                }
              })
            );
          }
          restoredFlags.podcasts = podcastsRestored > 0;
        }

        // 4. Episodes (play progress, played state, stars & bookmarks)
        const totalExpectedStates =
          snap.categories.episodes?.included && Array.isArray(snap.episodeStates)
            ? snap.episodeStates.length
            : 0;
        if (totalExpectedStates > 0 && Array.isArray(snap.episodeStates)) {
          const stateByKey = new Map(
            snap.episodeStates.map((st) => [
              `${normalizeFeedUrl(st.podcastFeedUrl)}::${st.guid}`,
              st,
            ])
          );
          const feedUrlByPodId = new Map(
            get().podcasts.map((p) => [p.id, normalizeFeedUrl(p.feedUrl)])
          );
          const updatedEps: Episode[] = [];
          const nextEpisodes = get().episodes.map((ep) => {
            const feedUrl = feedUrlByPodId.get(ep.podcastId);
            if (!feedUrl) return ep;
            const st = stateByKey.get(`${feedUrl}::${ep.guid}`);
            if (!st) return ep;
            const merged: Episode = {
              ...ep,
              positionMs: st.positionMs,
              isPlayed: st.isPlayed,
              playedAt: st.playedAt,
              isStarred: st.isStarred,
              bookmarks: Array.isArray(st.bookmarks) ? st.bookmarks : ep.bookmarks,
              updatedAt: Math.max(ep.updatedAt ?? 0, st.updatedAt ?? now),
            };
            updatedEps.push(merged);
            episodeStatesApplied++;
            return merged;
          });
          if (updatedEps.length > 0) {
            set({ episodes: nextEpisodes });
            await PineDatabase.upsertEpisodesBatch(updatedEps);
            restoredFlags.episodes = true;
          }
        }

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

        // Preserve original pine_cloud_backup.json if any feeds failed offline and episodeStates went unapplied!
        const hasUnappliedOfflineEpisodeStates =
          anyPodcastFailedOffline &&
          totalExpectedStates > 0 &&
          episodeStatesApplied < totalExpectedStates;
        if (!hasUnappliedOfflineEpisodeStates) {
          await persistCloudBackupSnapshotNow().catch(() => {});
        } else {
          recordLog(
            'warn',
            'CloudBackup',
            `Preserved original cloud snapshot because ${totalExpectedStates - episodeStatesApplied} episode state(s) could not be applied while offline.`
          );
        }

        syncAppIconBadge();
        recordLog(
          'info',
          'CloudBackup',
          `Restored cloud backup (${podcastsRestored} shows, ${playlistsRestored} playlists, ${episodeStatesApplied} episodes).`
        );
        return { podcastsRestored, playlistsRestored, episodeStatesApplied };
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
        episodes: s.episodes,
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
        episodes: s.episodes,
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
        episodes: s.episodes,
        playlists: s.playlists,
        tombstones: s.tombstones,
      });
      const st = pearSyncClient.getState().status;
      if (st === 'disconnected' || st === 'unavailable') {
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
        pearSyncClient.pushSnapshot(snap);
        pearSyncClient.requestSync();
      }
    },

    leavePearSyncGroup: async () => {
      pearSyncClient.stop();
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
      const next: GlobalSettings = {
        ...prev,
        ...patch,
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
      set({ settings: next });
      await PineDatabase.saveSettings(next);
      if (!patch.cloudBackup) {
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
          if (pod.isImportedMedia || (pod.consecutiveErrors ?? 0) > 0) return pod;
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
        set((s) => ({
          playback: { ...s.playback, volume: audioController.getBaseVolume() },
        }));
      }

      if (patch.smartSpeed !== undefined) {
        audioController.setSmartSpeed(next.smartSpeed);
        if (!next.smartSpeed) {
          set((s) => ({ playback: { ...s.playback, smartSpeedTrimming: false } }));
        }
      }

      if (patch.smartSpeedLevel !== undefined) {
        audioController.setSmartSpeedLevel(next.smartSpeedLevel);
      }

      if (patch.voiceBoost !== undefined) {
        const curEp = get().episodes.find((e) => e.id === get().playback.currentEpisodeId);
        const curPod = curEp
          ? get().podcasts.find((p) => p.id === curEp.podcastId)
          : undefined;
        const effectiveVoiceBoost = curPod?.settings.voiceBoost ?? next.voiceBoost;
        audioController.setVoiceBoost(effectiveVoiceBoost);
      }

      if (patch.showTabBadges !== undefined) {
        syncAppIconBadge();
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
          pauseActiveDownloadsBackToQueue().catch(() => {});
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

      const curEp = get().episodes.find((e) => e.id === get().playback.currentEpisodeId);
      if (curEp) {
        const podcast = get().podcasts.find((p) => p.id === curEp.podcastId);
        const rules = resolveEffectivePlaybackRules(
          podcast,
          next,
          get().playback.activeMediaType
        );
        if (
          patch.defaultPlaybackSpeed !== undefined &&
          (podcast?.settings.playbackSpeed === null ||
            podcast?.settings.playbackSpeed === undefined)
        ) {
          const appliedRate = audioController.applyPlaybackRate(rules.playbackSpeed);
          set((s) => ({ playback: { ...s.playback, playbackSpeed: appliedRate } }));
        }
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
    },

    importOpmlXml: async (xml, onProgress) => {
      const entries = parseOpml(xml);
      let imported = 0;
      let skipped = 0;
      let failed = 0;

      const existingUrls = new Set(
        get().podcasts.map((p) => normalizeFeedUrl(p.feedUrl))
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
      return { imported, skipped, failed };
    },

    exportOpmlXml: () => exportOpml(get().podcasts),

    exportFullBackupJson: () => {
      const { settings, podcasts, episodes, playlists } = get();
      return serializePineBackup(settings, podcasts, episodes, playlists);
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
        for (const pod of backup.podcasts) {
          if (pod.isImportedMedia) continue;
          const cleanUrl = normalizeFeedUrl(pod.feedUrl);
          const existingPod = get().podcasts.find(
            (p) => normalizeFeedUrl(p.feedUrl) === cleanUrl
          );
          // Preserve existing private-feed credentials if this show already exists
          const mergedSettings: PodcastOverrideSettings = {
            ...DEFAULT_PODCAST_SETTINGS,
            ...pod.settings,
            hasPassword: existingPod?.settings.hasPassword ?? false,
          };
          try {
            const subscribed = await get().subscribeToFeed(cleanUrl, undefined, {
              fallbackArtworkUrl: pod.artworkUrl,
              skipAutoDownload: true,
            });
            await get().updatePodcastSettings(subscribed.id, mergedSettings, undefined, {
              fromRemote: true,
            });
            podcastsRestored++;
          } catch {
            const fallbackPod: Podcast = {
              ...pod,
              feedUrl: cleanUrl,
              settings: mergedSettings,
            };
            await PineDatabase.upsertPodcast(fallbackPod);
            set((s) => ({
              podcasts: s.podcasts.some((p) => p.id === fallbackPod.id)
                ? s.podcasts
                : [...s.podcasts, fallbackPod],
            }));
            podcastsRestored++;
          }
        }

        const stateByKey = new Map(
          backup.episodeStates.map((st) => [
            `${normalizeFeedUrl(st.podcastFeedUrl)}::${st.guid}`,
            st,
          ])
        );
        const feedUrlByPodId = new Map(
          get().podcasts.map((p) => [p.id, normalizeFeedUrl(p.feedUrl)])
        );
        const updatedEps: Episode[] = [];
        const nextEpisodes = get().episodes.map((ep) => {
          const feedUrl = feedUrlByPodId.get(ep.podcastId);
          if (!feedUrl) return ep;
          const st = stateByKey.get(`${feedUrl}::${ep.guid}`);
          if (!st) return ep;
          const merged: Episode = {
            ...ep,
            positionMs: st.positionMs,
            isPlayed: st.isPlayed,
            playedAt: st.playedAt,
            isStarred: st.isStarred,
            bookmarks: Array.isArray(st.bookmarks) ? st.bookmarks : ep.bookmarks,
            updatedAt: Date.now(),
          };
          updatedEps.push(merged);
          return merged;
        });
        set({ episodes: nextEpisodes });
        syncAppIconBadge();
        await PineDatabase.upsertEpisodesBatch(updatedEps);

        const restoredAt = Date.now();
        const latestSettings = get().settings;
        const nextCloudBackup: CloudBackupConfig = {
          settings: { ...latestSettings.cloudBackup.settings, lastRestoredAt: restoredAt },
          episodes: {
            ...latestSettings.cloudBackup.episodes,
            lastRestoredAt:
              updatedEps.length > 0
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
          `Restored ${podcastsRestored} shows and ${playlistsRestored} playlists from backup.`
        );
        return { podcastsRestored, playlistsRestored };
      } finally {
        cloudBackupRestoreInFlight = false;
        scheduleCloudBackupSnapshot(true);
      }
    },

    syncWithGPodder: async (options) => {
      const state = get();
      if (state.isSyncingGPodder) return { added: 0, removed: 0, actionsApplied: 0 };

      const password = await SecureSecrets.getGPodderPassword();
      if (!password) {
        throw new Error('gPodder / Nextcloud password is not saved. Enter it in Sync settings.');
      }

      set({ isSyncingGPodder: true });
      try {
        const pendingActions = state.syncActions.filter((a) => !a.synced);
        const deltasSnapshot = [...state.subscriptionDeltas];
        const localAdds = deltasSnapshot
          .filter((d) => d.op === 'add')
          .map((d) => d.feedUrl);
        const localRemoves = deltasSnapshot
          .filter((d) => d.op === 'remove')
          .map((d) => d.feedUrl);

        const res = await performGPodderSync(
          state.settings.gpodder,
          password,
          localAdds,
          localRemoves,
          pendingActions,
          { allowWhenDisabled: Boolean(options?.allowManual) }
        );

        let added = 0;
        for (const url of res.addedFeedUrls) {
          const norm = normalizeFeedUrl(url);
          if (!get().podcasts.some((p) => normalizeFeedUrl(p.feedUrl) === norm)) {
            try {
              await get().subscribeToFeed(norm, undefined, { suppressSyncDelta: true });
              added++;
            } catch {
              // Skip unreachable feed
            }
          }
        }

        let removed = 0;
        for (const url of res.removedFeedUrls) {
          const norm = normalizeFeedUrl(url);
          const target = get().podcasts.find(
            (p) => normalizeFeedUrl(p.feedUrl) === norm && !p.isImportedMedia
          );
          if (target) {
            await get().unsubscribeFromPodcast(target.id, { suppressSyncDelta: true });
            removed++;
          }
        }

        // Index remote actions by (normalizedPodcastUrl, guid/episodeUrl) keeping ONLY the latest timestamp!
        const latestActionByGuidKey = new Map<string, (typeof res.remoteActions)[number]>();
        const latestActionByUrlKey = new Map<string, (typeof res.remoteActions)[number]>();

        for (const act of res.remoteActions) {
          if (!act.podcast) continue;
          const normPod = normalizeFeedUrl(act.podcast);
          const ts = Date.parse(act.timestamp) || 0;
          if (act.guid) {
            const k = `${normPod}::${act.guid}`;
            const prev = latestActionByGuidKey.get(k);
            if (!prev || ts >= (Date.parse(prev.timestamp) || 0)) {
              latestActionByGuidKey.set(k, act);
            }
          }
          if (act.episode) {
            const k = `${normPod}::${normalizeFeedUrl(act.episode)}`;
            const prev = latestActionByUrlKey.get(k);
            if (!prev || ts >= (Date.parse(prev.timestamp) || 0)) {
              latestActionByUrlKey.set(k, act);
            }
          }
        }

        let actionsApplied = 0;
        const changedEps: Episode[] = [];
        const feedByPodId = new Map(
          get().podcasts.map((p) => [p.id, normalizeFeedUrl(p.feedUrl)])
        );
        const curEpId = get().playback.currentEpisodeId;
        const curPlaying = get().playback.isPlaying;

        const nextEpisodes = get().episodes.map((ep) => {
          if (ep.id === curEpId && curPlaying) return ep;
          const normPod = feedByPodId.get(ep.podcastId);
          if (!normPod) return ep;

          const match =
            latestActionByGuidKey.get(`${normPod}::${ep.guid}`) ??
            latestActionByUrlKey.get(`${normPod}::${normalizeFeedUrl(ep.mediaUrl)}`);
          if (!match) return ep;

          const remoteTs = Date.parse(match.timestamp) || 0;
          const localTs = ep.updatedAt || ep.playedAt || 0;
          if (remoteTs > 0 && localTs > remoteTs) return ep;

          if (match.action === 'new') {
            const updated: Episode = {
              ...ep,
              isPlayed: false,
              playedAt: undefined,
              positionMs: 0,
              updatedAt: remoteTs || Date.now(),
            };
            changedEps.push(updated);
            actionsApplied++;
            return updated;
          }

          if (match.action === 'play' && typeof match.position === 'number') {
            const posMs = match.position * 1000;
            const totalMs = match.total ? match.total * 1000 : ep.durationMs;
            const isPlayed =
              totalMs > 0 &&
              posMs / totalMs >= get().settings.markPlayedThresholdPercent / 100;
            const updated: Episode = {
              ...ep,
              positionMs: posMs,
              isPlayed,
              playedAt: isPlayed ? remoteTs || Date.now() : ep.playedAt,
              updatedAt: remoteTs || Date.now(),
            };
            changedEps.push(updated);
            actionsApplied++;
            return updated;
          }

          return ep;
        });

        if (changedEps.length > 0) {
          set({ episodes: nextEpisodes });
          syncAppIconBadge();
          await PineDatabase.upsertEpisodesBatch(changedEps);
        }

        // Only clear explicitly acknowledged uploaded IDs (preserve items created during sync!)
        if (res.actionsUploadedIds.length > 0) {
          const uploadedSet = new Set(res.actionsUploadedIds);
          await PineDatabase.markSyncActionsSynced(res.actionsUploadedIds);
          set((s) => ({
            syncActions: s.syncActions.filter((a) => !uploadedSet.has(a.id)),
          }));
        }

        if (res.subscriptionsPushed && deltasSnapshot.length > 0) {
          const pushedMap = new Map(
            deltasSnapshot.map((d) => [`${d.feedUrl}::${d.op}`, d.timestamp])
          );
          await PineDatabase.clearSubscriptionDeltas(deltasSnapshot);
          set((s) => ({
            subscriptionDeltas: s.subscriptionDeltas.filter((d) => {
              const pushedTs = pushedMap.get(`${d.feedUrl}::${d.op}`);
              return pushedTs === undefined || d.timestamp > pushedTs;
            }),
          }));
        }

        await get().updateGlobalSettings({
          gpodder: {
            ...get().settings.gpodder,
            lastSyncedAt: Date.now(),
            lastSubscriptionsTimestamp: res.subscriptionsTimestamp,
            lastActionsTimestamp: res.actionsTimestamp,
          },
        });

        recordLog(
          'info',
          'Sync',
          `gPodder sync complete: +${added} shows, -${removed} shows, ${actionsApplied} states.`
        );
        return { added, removed, actionsApplied };
      } finally {
        set({ isSyncingGPodder: false });
      }
    },
  };
});

export function selectPodcastsById(podcasts: Podcast[]): Record<string, Podcast> {
  return buildPodcastsMap(podcasts);
}

export { stableId };

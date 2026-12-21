/**
 * Pure Cloud Backup Snapshot Model (iOS iCloud Backup & Android Google Auto Backup).
 *
 * Strictly for automatic lost-phone Backup & Restore (NOT live multi-device sync —
 * Pear / Holepunch P2P Sync handles live sync across devices).
 *
 * Zero native/Expo imports so this module compiles and tests cleanly in Node.
 */

import {
  CloudBackupCategory,
  CloudBackupConfig,
  DEFAULT_GLOBAL_SETTINGS,
  Episode,
  GlobalSettings,
  Playlist,
  Podcast,
} from '../../models/types';
import { backupPodcastRecord, listedPodcastId, normalizeBackupPodcast } from '../sync/backupValidation';
import { hasUserEpisodeState } from '../sync/pearSyncModel';
import { isImportedMediaFeedUrl, normalizeFeedUrl } from '../utils/formatters';

export const CLOUD_BACKUP_FILENAME = 'pine_cloud_backup.json';
/**
 * Read order after an interrupted write: the main file, then the previous snapshot kept
 * while the new one is moved in, then a fully written temp file that was never moved.
 */
export const CLOUD_BACKUP_READ_ORDER = [
  CLOUD_BACKUP_FILENAME,
  `${CLOUD_BACKUP_FILENAME}.bak`,
  `${CLOUD_BACKUP_FILENAME}.tmp`,
] as const;

export interface CloudBackupEpisodeState {
  podcastFeedUrl: string;
  guid: string;
  title?: string;
  positionMs: number;
  durationMs?: number;
  isPlayed: boolean;
  playedAt?: number;
  isStarred: boolean;
  bookmarks: Episode['bookmarks'];
  updatedAt?: number;
}

export interface CloudBackupSnapshot {
  schemaVersion: 1;
  app: 'Spruce' | 'Pine Podcast Player';
  updatedAt: number;
  deviceId: string;
  categories: Record<
    CloudBackupCategory,
    { included: boolean; backedUpAt: number | null }
  >;
  settings?: GlobalSettings;
  podcasts?: Podcast[];
  playlists?: Playlist[];
  episodeStates?: CloudBackupEpisodeState[];
  /**
   * Read only, never written: each kept podcast's id as its record listed it (trimmed, else
   * undefined), aligned with `podcasts`. Parsing fills a missing id from the feed, which names
   * the show at that address now, not the backed-up show: only a listed id may say a record
   * is a library show (`skippedShowStatesTarget`).
   */
  listedPodcastIds?: (string | undefined)[];
  notesCreditKey?: string;
}

const VALID_NOTES_CREDIT_KEY_RE = /^pine_[A-Za-z0-9_-]{16,128}$/;

function sanitizeNotesCreditKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return VALID_NOTES_CREDIT_KEY_RE.test(trimmed) ? trimmed : undefined;
}

export function isAnyCloudBackupEnabled(config: CloudBackupConfig): boolean {
  return (
    config.settings.enabled ||
    config.episodes.enabled ||
    config.podcasts.enabled ||
    config.playlists.enabled
  );
}

/**
 * Builds a compact, secret-free JSON snapshot filtered by the 4 Cloud Backup toggles
 * (`Settings`, `Episodes`, `Podcasts`, `Playlists`).
 */
export function buildCloudBackupSnapshot(params: {
  deviceId: string;
  settings: GlobalSettings;
  podcasts: Podcast[];
  episodes: Episode[];
  playlists: Playlist[];
  /** Restored states whose episode is not in the library yet; kept so a rewrite never drops them. */
  pendingEpisodeStates?: CloudBackupEpisodeState[];
  notesCreditKey?: string | null;
  nowMs?: number;
}): CloudBackupSnapshot {
  const now = params.nowMs ?? Date.now();
  const cfg = params.settings.cloudBackup ?? DEFAULT_GLOBAL_SETTINGS.cloudBackup;

  // Imported files are local to this device: no backup carries their states.
  const feedUrlByPodcastId = new Map<string, string>();
  for (const p of params.podcasts) {
    if (p.isImportedMedia || isImportedMediaFeedUrl(p.feedUrl)) continue;
    feedUrlByPodcastId.set(p.id, normalizeFeedUrl(p.feedUrl));
  }

  const sanitizedSettings: GlobalSettings | undefined = cfg.settings.enabled
    ? {
        ...params.settings,
        cloudBackup: {
          settings: {
            ...cfg.settings,
            lastBackedUpAt: now,
          },
          episodes: {
            ...cfg.episodes,
            lastBackedUpAt: cfg.episodes.enabled ? now : cfg.episodes.lastBackedUpAt,
          },
          podcasts: {
            ...cfg.podcasts,
            lastBackedUpAt: cfg.podcasts.enabled ? now : cfg.podcasts.lastBackedUpAt,
          },
          playlists: {
            ...cfg.playlists,
            lastBackedUpAt: cfg.playlists.enabled ? now : cfg.playlists.lastBackedUpAt,
          },
        },
        pearSync: {
          ...params.settings.pearSync,
          enabled: false,
          hasSyncKey: false,
        },
        gpodder: {
          ...params.settings.gpodder,
          hasPassword: false,
        },
      }
    : undefined;

  const sanitizedPodcasts: Podcast[] | undefined = cfg.podcasts.enabled
    ? params.podcasts.filter((p) => !p.isImportedMedia).map(backupPodcastRecord)
    : undefined;

  const liveEpisodeStates: CloudBackupEpisodeState[] | undefined = cfg.episodes.enabled
    ? params.episodes
        .filter((ep) => feedUrlByPodcastId.has(ep.podcastId) && hasUserEpisodeState(ep))
        .map((ep) => ({
          podcastFeedUrl: feedUrlByPodcastId.get(ep.podcastId)!,
          guid: ep.guid,
          title: ep.title,
          positionMs: ep.positionMs,
          durationMs: ep.durationMs,
          isPlayed: ep.isPlayed,
          playedAt: ep.playedAt,
          isStarred: ep.isStarred,
          bookmarks: ep.bookmarks,
          updatedAt: ep.updatedAt,
        }))
    : undefined;
  const episodeStates = liveEpisodeStates
    ? withPendingStates(liveEpisodeStates, params.pendingEpisodeStates ?? [])
    : undefined;

  const playlists: Playlist[] | undefined = cfg.playlists.enabled
    ? params.playlists
    : undefined;

  return {
    schemaVersion: 1,
    app: 'Spruce',
    updatedAt: now,
    deviceId: params.deviceId,
    categories: {
      settings: {
        included: cfg.settings.enabled,
        backedUpAt: cfg.settings.enabled ? now : cfg.settings.lastBackedUpAt,
      },
      episodes: {
        included: cfg.episodes.enabled,
        backedUpAt: cfg.episodes.enabled ? now : cfg.episodes.lastBackedUpAt,
      },
      podcasts: {
        included: cfg.podcasts.enabled,
        backedUpAt: cfg.podcasts.enabled ? now : cfg.podcasts.lastBackedUpAt,
      },
      playlists: {
        included: cfg.playlists.enabled,
        backedUpAt: cfg.playlists.enabled ? now : cfg.playlists.lastBackedUpAt,
      },
    },
    settings: sanitizedSettings,
    podcasts: sanitizedPodcasts,
    playlists,
    episodeStates,
    notesCreditKey: sanitizeNotesCreditKey(params.notesCreditKey),
  };
}

/**
 * Waiting states stay in the snapshot even for shows not subscribed yet (an episodes-only
 * restore, a show that failed to subscribe). Unsubscribing removes them explicitly.
 */
function withPendingStates(
  live: CloudBackupEpisodeState[],
  pending: CloudBackupEpisodeState[]
): CloudBackupEpisodeState[] {
  const liveKeys = new Set(live.map((st) => `${st.podcastFeedUrl}::${st.guid}`));
  const extra = pending
    .map((st) => ({ ...st, podcastFeedUrl: normalizeFeedUrl(st.podcastFeedUrl) }))
    .filter((st) => !isImportedMediaFeedUrl(st.podcastFeedUrl))
    .filter((st) => !liveKeys.has(`${st.podcastFeedUrl}::${st.guid}`));
  return [...live, ...extra];
}

/** First candidate text that parses as a snapshot, in `CLOUD_BACKUP_READ_ORDER`. */
export function pickFirstValidSnapshot(
  candidates: (string | null | undefined)[]
): CloudBackupSnapshot | null {
  for (const text of candidates) {
    if (!text?.trim()) continue;
    try {
      return parseCloudBackupSnapshot(text);
    } catch {
      // A truncated or foreign file: try the next candidate.
    }
  }
  return null;
}

/**
 * A restored credit key replaces the local one only when the local key is missing or its
 * live balance was checked and is zero. An unverified cached zero never counts as empty.
 */
export function shouldAdoptRestoredCreditKey(params: {
  restoredKey: string;
  localKey: string | null | undefined;
  localLiveBalanceMicros: number | null;
}): boolean {
  if (!params.localKey) return true;
  if (params.localKey === params.restoredKey) return false;
  return params.localLiveBalanceMicros === 0;
}

export function serializeCloudBackupSnapshot(snapshot: CloudBackupSnapshot): string {
  return JSON.stringify(snapshot);
}

export function parseCloudBackupSnapshot(jsonText: string): CloudBackupSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    throw new Error('Cloud backup file is not valid JSON.');
  }

  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid cloud backup payload.');
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.schemaVersion !== 1 ||
    (obj.app !== 'Spruce' && obj.app !== 'Pine Podcast Player')
  ) {
    throw new Error('Unsupported Spruce cloud backup schema.');
  }
  if (!obj.categories || typeof obj.categories !== 'object') {
    throw new Error('Cloud backup is missing category metadata.');
  }
  if (obj.podcasts !== undefined && !Array.isArray(obj.podcasts)) {
    throw new Error('Cloud backup podcasts field must be an array.');
  }
  if (obj.playlists !== undefined && !Array.isArray(obj.playlists)) {
    throw new Error('Cloud backup playlists field must be an array.');
  }
  if (obj.episodeStates !== undefined && !Array.isArray(obj.episodeStates)) {
    throw new Error('Cloud backup episodeStates field must be an array.');
  }

  const parsed = obj as unknown as CloudBackupSnapshot;
  // Never taken from the file: only parsing says which ids the records listed.
  delete parsed.listedPodcastIds;
  if (Array.isArray(obj.podcasts)) {
    const normalizedPodcasts: Podcast[] = [];
    const listedPodcastIds: (string | undefined)[] = [];
    for (const entry of obj.podcasts) {
      const normalized = normalizeBackupPodcast(entry);
      if (!normalized) continue;
      normalizedPodcasts.push(normalized);
      listedPodcastIds.push(listedPodcastId(entry));
    }
    parsed.podcasts = normalizedPodcasts;
    parsed.listedPodcastIds = listedPodcastIds;
  }
  parsed.notesCreditKey = sanitizeNotesCreditKey(parsed.notesCreditKey);
  return parsed;
}

/**
 * Determines whether a cold-start app launch should automatically restore from an
 * OS-restored `pine_cloud_backup.json` snapshot (e.g., replacement phone restore where
 * SQLite started fresh while Documents/pine_cloud_backup.json came back from iCloud/Google Backup).
 */
export function shouldAutoRestoreCloudBackup(params: {
  snapshot: CloudBackupSnapshot | null;
  localDeviceId: string;
  localPodcastCount: number;
  localCustomPlaylistCount: number;
}): boolean {
  const { snapshot, localDeviceId, localPodcastCount, localCustomPlaylistCount } = params;
  if (!snapshot) return false;
  // Never re-import a snapshot created by this exact local installation
  if (snapshot.deviceId && snapshot.deviceId === localDeviceId) return false;
  // Only auto-hydrate when local SQLite has no shows & no custom playlists yet
  if (localPodcastCount > 0 || localCustomPlaylistCount > 0) return false;

  const hasPodcasts = Boolean(
    snapshot.categories.podcasts?.included &&
      Array.isArray(snapshot.podcasts) &&
      snapshot.podcasts.length > 0
  );
  const hasCustomPlaylists = Boolean(
    snapshot.categories.playlists?.included &&
      Array.isArray(snapshot.playlists) &&
      snapshot.playlists.some((pl) => !pl.isBuiltIn)
  );
  const hasSettings = Boolean(snapshot.categories.settings?.included && snapshot.settings);
  const hasEpisodes = Boolean(
    snapshot.categories.episodes?.included &&
      Array.isArray(snapshot.episodeStates) &&
      snapshot.episodeStates.length > 0
  );
  const hasNotesCreditKey = Boolean(sanitizeNotesCreditKey(snapshot.notesCreditKey));

  return hasPodcasts || hasCustomPlaylists || hasSettings || hasEpisodes || hasNotesCreditKey;
}

/**
 * Fast-path helper for populated-library cold start: checks whether a backup file carries a
 * `notesCreditKey` without `JSON.parse`-ing tens of thousands of episode states when absent.
 * Returns `{ valid: false }` for truncated/corrupt files so callers fall through to `.bak`/`.tmp`.
 */
export function extractNotesCreditKeyFromBackupText(raw: string): {
  valid: boolean;
  creditKey: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return { valid: false, creditKey: null };
  }
  if (!trimmed.includes('"notesCreditKey"')) {
    return { valid: true, creditKey: null };
  }
  try {
    const parsed = parseCloudBackupSnapshot(trimmed);
    return { valid: true, creditKey: parsed.notesCreditKey ?? null };
  } catch {
    return { valid: false, creditKey: null };
  }
}

/**
 * Determines whether a `GlobalSettings` patch actually changes user settings that belong in
 * Cloud Backup, skipping pure sync timestamps/cursors (gPodder/Pear `lastSyncedAt` & cursors,
 * secret flags stripped by `buildCloudBackupSnapshot`, and no-op writes).
 */
export function shouldScheduleCloudBackupForSettingsChange(
  prev: GlobalSettings,
  next: GlobalSettings,
  patch: Partial<GlobalSettings>
): boolean {
  if (patch.cloudBackup !== undefined) return false;

  const keys = Object.keys(patch) as (keyof GlobalSettings)[];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (patch[key] === undefined || key === 'cloudBackup') continue;

    if (key === 'pearSync') {
      if (
        prev.pearSync.deviceId !== next.pearSync.deviceId ||
        prev.pearSync.deviceName !== next.pearSync.deviceName
      ) {
        return true;
      }
      continue;
    }

    if (key === 'gpodder') {
      if (
        prev.gpodder.enabled !== next.gpodder.enabled ||
        prev.gpodder.serverType !== next.gpodder.serverType ||
        prev.gpodder.serverUrl !== next.gpodder.serverUrl ||
        prev.gpodder.username !== next.gpodder.username ||
        prev.gpodder.deviceId !== next.gpodder.deviceId
      ) {
        return true;
      }
      continue;
    }

    if (key === 'textSizes') {
      if (
        prev.textSizes.menus !== next.textSizes.menus ||
        prev.textSizes.chapters !== next.textSizes.chapters ||
        prev.textSizes.notes !== next.textSizes.notes ||
        prev.textSizes.transcripts !== next.textSizes.transcripts
      ) {
        return true;
      }
      continue;
    }

    if (key === 'defaultOpenScreen') {
      const a = prev.defaultOpenScreen;
      const b = next.defaultOpenScreen;
      if (
        a.type !== b.type ||
        (a.type === 'playlist' && b.type === 'playlist' && a.playlistId !== b.playlistId)
      ) {
        return true;
      }
      continue;
    }

    if (key === 'speedCyclePresets') {
      if (
        prev.speedCyclePresets.length !== next.speedCyclePresets.length ||
        prev.speedCyclePresets.some((v, idx) => v !== next.speedCyclePresets[idx])
      ) {
        return true;
      }
      continue;
    }

    if (!Object.is(prev[key], next[key])) {
      return true;
    }
  }

  return false;
}

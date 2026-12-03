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
import { normalizeFeedUrl } from '../utils/formatters';
import {
  isValidUnlockReceipt,
  UnlockReceipt,
} from '../unlock/zapstoreUnlockModel';

export const CLOUD_BACKUP_FILENAME = 'pine_cloud_backup.json';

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
  unlockReceipt?: UnlockReceipt;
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
  unlockReceipt?: UnlockReceipt | null;
  notesCreditKey?: string | null;
  nowMs?: number;
}): CloudBackupSnapshot {
  const now = params.nowMs ?? Date.now();
  const cfg = params.settings.cloudBackup ?? DEFAULT_GLOBAL_SETTINGS.cloudBackup;

  const feedUrlByPodcastId = new Map<string, string>();
  for (const p of params.podcasts) {
    if (!p.isImportedMedia) {
      feedUrlByPodcastId.set(p.id, normalizeFeedUrl(p.feedUrl));
    }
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
    ? params.podcasts
        .filter((p) => !p.isImportedMedia)
        .map((p) => ({
          ...p,
          feedUrl: normalizeFeedUrl(p.feedUrl),
          settings: {
            ...p.settings,
            hasPassword: false,
          },
        }))
    : undefined;

  const episodeStates: CloudBackupEpisodeState[] | undefined = cfg.episodes.enabled
    ? params.episodes
        .filter(
          (ep) =>
            feedUrlByPodcastId.has(ep.podcastId) &&
            (ep.positionMs > 0 ||
              ep.isPlayed ||
              ep.isStarred ||
              ep.bookmarks.length > 0)
        )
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
    unlockReceipt: isValidUnlockReceipt(params.unlockReceipt)
      ? params.unlockReceipt
      : undefined,
    notesCreditKey: sanitizeNotesCreditKey(params.notesCreditKey),
  };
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
  if (parsed.unlockReceipt !== undefined && !isValidUnlockReceipt(parsed.unlockReceipt)) {
    parsed.unlockReceipt = undefined;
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
  const hasUnlockReceipt = isValidUnlockReceipt(snapshot.unlockReceipt);
  const hasNotesCreditKey = Boolean(sanitizeNotesCreditKey(snapshot.notesCreditKey));

  return (
    hasPodcasts ||
    hasCustomPlaylists ||
    hasSettings ||
    hasEpisodes ||
    hasUnlockReceipt ||
    hasNotesCreditKey
  );
}

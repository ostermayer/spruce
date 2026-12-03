/**
 * Pure, deterministic Last-Write-Wins (LWW) CRDT Sync Model for Pear / Holepunch P2P Sync.
 * Enables zero-server phone-to-phone sync across iOS and Android of:
 *  - Podcast subscriptions & per-podcast overrides (speed, skip intro/outro, retention, priority)
 *  - Episode playback positions, played/unplayed resets, stars/unstars, and timestamped bookmarks
 *  - Downcast Smart Playlists & Manual Playlists (with deletion tombstones)
 * Never includes private-feed passwords or sync keys in any payload.
 */

import {
  Episode,
  EpisodeBookmark,
  Playlist,
  Podcast,
  PodcastOverrideSettings,
} from '../../models/types';
import { normalizeFeedUrl } from '../utils/formatters';

export interface PearSubscriptionRecord {
  feedUrl: string;
  subscribed: boolean;
  title?: string;
  updatedAt: number;
  settings?: Omit<PodcastOverrideSettings, 'hasPassword'>;
}

export interface PearEpisodeStateRecord {
  podcastFeedUrl: string;
  guid: string;
  positionMs: number;
  durationMs: number;
  isPlayed: boolean;
  playedAt?: number;
  isStarred: boolean;
  bookmarks: EpisodeBookmark[];
  updatedAt: number;
}

export interface PearPlaylistRecord {
  id: string;
  deleted: boolean;
  updatedAt: number;
  playlist?: Playlist;
}

export interface PearSyncTombstones {
  unsubscribedFeeds: Record<string, number>;
  deletedPlaylists: Record<string, number>;
  deletedBookmarks?: Record<string, number>;
}

export interface PearSyncSnapshot {
  version: 1;
  deviceId: string;
  generatedAt: number;
  subscriptions: Record<string, PearSubscriptionRecord>; // keyed by normalized feedUrl
  episodes: Record<string, PearEpisodeStateRecord>; // keyed by `${feedUrl}::${guid}`
  playlists: Record<string, PearPlaylistRecord>; // keyed by playlist.id
  deletedBookmarks?: Record<string, number>; // keyed by bookmark.id -> deletedAt ms
}

export interface PearMergeResult {
  merged: PearSyncSnapshot;
  feedsToSubscribe: Array<{
    feedUrl: string;
    settings?: PodcastOverrideSettings;
    updatedAt: number;
  }>;
  feedsToUnsubscribe: string[];
  podcastSettingsToUpdate: Array<{
    feedUrl: string;
    settings: PodcastOverrideSettings;
    updatedAt: number;
  }>;
  episodeStatesToApply: PearEpisodeStateRecord[];
  playlistsToUpsert: Playlist[];
  playlistIdsToDelete: string[];
  mergedTombstones: {
    unsubscribedFeeds: Record<string, number>;
    deletedPlaylists: Record<string, number>;
    deletedBookmarks: Record<string, number>;
  };
  changed: boolean;
}

const MAX_SYNCED_EPISODE_RECORDS = 2500;

/**
 * Generates a high-entropy 256-bit hex pairing key (64 hex chars) using a CSPRNG.
 * Refuses to downgrade to non-cryptographic Math.random().
 */
export function generatePearSyncKey(): string {
  const bytes = new Uint8Array(32);
  const cryptoObj = (
    globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }
  ).crypto;
  if (!cryptoObj?.getRandomValues) {
    throw new Error(
      'Cryptographic random number generator unavailable on this runtime.'
    );
  }
  cryptoObj.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function parsePearPairingInput(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Enter a Pear sync key or pairing link.');
  }

  let candidate = trimmed;
  if (
    trimmed.startsWith('spruce://') ||
    trimmed.startsWith('spruce-sync://') ||
    trimmed.startsWith('pine://') ||
    trimmed.startsWith('pine-sync://')
  ) {
    try {
      const parsed = new URL(trimmed);
      candidate =
        parsed.searchParams.get('key') ||
        parsed.hostname ||
        parsed.pathname.replace(/^\/+/, '');
    } catch {
      // fall through to raw check
    }
  }

  const normalized = candidate.replace(/[\s-]+/g, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(
      'Invalid sync key format (expected 64 hex characters or a spruce://pair link).'
    );
  }
  return normalized;
}

export function formatPearPairingLink(syncKey: string): string {
  return `spruce://pair?key=${syncKey}`;
}

export function formatPearKeyDisplay(syncKey: string): string {
  if (syncKey.length < 16) return syncKey;
  return `${syncKey.slice(0, 8)}-${syncKey.slice(8, 16)}…${syncKey.slice(-8)}`;
}

export function buildLocalPearSnapshot(params: {
  deviceId: string;
  podcasts: Podcast[];
  episodes: Episode[];
  playlists: Playlist[];
  tombstones: PearSyncTombstones;
}): PearSyncSnapshot {
  const now = Date.now();
  const subscriptions: Record<string, PearSubscriptionRecord> = {};
  const feedUrlByPodcastId = new Map<string, string>();

  // Record deletion tombstones first
  for (const [rawUrl, deletedAt] of Object.entries(params.tombstones.unsubscribedFeeds)) {
    const clean = normalizeFeedUrl(rawUrl);
    subscriptions[clean] = {
      feedUrl: clean,
      subscribed: false,
      updatedAt: deletedAt,
    };
  }

  // Active subscriptions override older tombstones
  for (const pod of params.podcasts) {
    if (pod.isImportedMedia || !/^https?:\/\//i.test(pod.feedUrl)) continue;
    const clean = normalizeFeedUrl(pod.feedUrl);
    feedUrlByPodcastId.set(pod.id, clean);
    const { hasPassword: _omit, ...safeSettings } = pod.settings;
    const updatedAt = pod.updatedAt || pod.subscribedAt || now;
    const existing = subscriptions[clean];
    if (!existing || updatedAt >= existing.updatedAt) {
      subscriptions[clean] = {
        feedUrl: clean,
        subscribed: true,
        title: pod.title,
        updatedAt,
        settings: safeSettings,
      };
    }
  }

  // Include both stateful episodes AND explicitly modified episodes (updatedAt > 0),
  // so marking unplayed / unstarring propagates cleanly via LWW instead of resurrecting!
  const candidateEpisodes: Array<{ key: string; rec: PearEpisodeStateRecord }> = [];
  for (const ep of params.episodes) {
    const feedUrl = feedUrlByPodcastId.get(ep.podcastId);
    if (!feedUrl) continue;
    const hasMeaningfulOrModifiedState =
      ep.positionMs > 0 ||
      ep.isPlayed ||
      ep.isStarred ||
      ep.bookmarks.length > 0 ||
      Boolean(ep.updatedAt && ep.updatedAt > 0);
    if (!hasMeaningfulOrModifiedState) continue;

    const key = `${feedUrl}::${ep.guid}`;
    candidateEpisodes.push({
      key,
      rec: {
        podcastFeedUrl: feedUrl,
        guid: ep.guid,
        positionMs: ep.positionMs,
        durationMs: ep.durationMs,
        isPlayed: ep.isPlayed,
        playedAt: ep.playedAt,
        isStarred: ep.isStarred,
        bookmarks: ep.bookmarks,
        updatedAt: ep.updatedAt || ep.playedAt || ep.addedAt || now,
      },
    });
  }

  candidateEpisodes.sort((a, b) => b.rec.updatedAt - a.rec.updatedAt);
  const episodes: Record<string, PearEpisodeStateRecord> = {};
  for (const item of candidateEpisodes.slice(0, MAX_SYNCED_EPISODE_RECORDS)) {
    episodes[item.key] = item.rec;
  }

  const playlists: Record<string, PearPlaylistRecord> = {};
  for (const [plId, deletedAt] of Object.entries(params.tombstones.deletedPlaylists)) {
    playlists[plId] = {
      id: plId,
      deleted: true,
      updatedAt: deletedAt,
    };
  }
  for (const pl of params.playlists) {
    const existing = playlists[pl.id];
    const updatedAt = pl.updatedAt || pl.createdAt || now;
    if (!existing || updatedAt >= existing.updatedAt) {
      playlists[pl.id] = {
        id: pl.id,
        deleted: false,
        updatedAt,
        playlist: pl,
      };
    }
  }

  return {
    version: 1,
    deviceId: params.deviceId,
    generatedAt: now,
    subscriptions,
    episodes,
    playlists,
    deletedBookmarks: { ...(params.tombstones.deletedBookmarks ?? {}) },
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function remoteWinsLww<T extends { updatedAt: number }>(
  loc: T | undefined,
  rem: T,
  canonProjector: (rec: T) => unknown
): boolean {
  if (!loc) return true;
  if (rem.updatedAt !== loc.updatedAt) {
    return rem.updatedAt > loc.updatedAt;
  }
  return canonicalJson(canonProjector(rem)) > canonicalJson(canonProjector(loc));
}

function mergeBookmarks(
  a: EpisodeBookmark[],
  b: EpisodeBookmark[],
  deletedBookmarks: Record<string, number>
): EpisodeBookmark[] {
  const map = new Map<string, EpisodeBookmark>();
  for (const item of a) {
    const delAt = deletedBookmarks[item.id];
    if (!delAt || item.createdAt > delAt) {
      map.set(item.id, item);
    }
  }
  for (const item of b) {
    const delAt = deletedBookmarks[item.id];
    if (!delAt || item.createdAt > delAt) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values()).sort((x, y) => x.positionMs - y.positionMs);
}

function bookmarksEqual(a: EpisodeBookmark[], b: EpisodeBookmark[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].positionMs !== b[i].positionMs || a[i].note !== b[i].note) {
      return false;
    }
  }
  return true;
}

/**
 * Deterministic LWW merge between local and remote Pear snapshots.
 */
export function mergePearSnapshots(
  local: PearSyncSnapshot,
  remote: PearSyncSnapshot
): PearMergeResult {
  const mergedDeletedBookmarks: Record<string, number> = {
    ...(local.deletedBookmarks ?? {}),
  };
  let tombstonesChanged = false;
  for (const [bmId, delAt] of Object.entries(remote.deletedBookmarks ?? {})) {
    if (typeof delAt === 'number' && delAt > (mergedDeletedBookmarks[bmId] ?? 0)) {
      mergedDeletedBookmarks[bmId] = delAt;
      tombstonesChanged = true;
    }
  }

  const mergedSubscriptions: Record<string, PearSubscriptionRecord> = {
    ...local.subscriptions,
  };
  const feedsToSubscribe: Array<{
    feedUrl: string;
    settings?: PodcastOverrideSettings;
    updatedAt: number;
  }> = [];
  const feedsToUnsubscribe: string[] = [];
  const podcastSettingsToUpdate: Array<{
    feedUrl: string;
    settings: PodcastOverrideSettings;
    updatedAt: number;
  }> = [];
  const mergedUnsubTombstones: Record<string, number> = {};
  for (const [k, rec] of Object.entries(local.subscriptions ?? {})) {
    if (!rec.subscribed) mergedUnsubTombstones[normalizeFeedUrl(rec.feedUrl || k)] = rec.updatedAt;
  }

  let changed = tombstonesChanged;

  for (const [key, rem] of Object.entries(remote.subscriptions ?? {})) {
    if (!rem || typeof rem.feedUrl !== 'string') continue;
    const norm = normalizeFeedUrl(rem.feedUrl);
    const loc = mergedSubscriptions[norm] ?? mergedSubscriptions[key];

    const subCanon = (r: PearSubscriptionRecord) => ({
      feedUrl: normalizeFeedUrl(r.feedUrl),
      subscribed: Boolean(r.subscribed),
      settings: r.settings ?? null,
    });
    if (remoteWinsLww(loc, rem, subCanon)) {
      mergedSubscriptions[norm] = { ...rem, feedUrl: norm };
      if (rem.subscribed) {
        delete mergedUnsubTombstones[norm];
        if (!loc || !loc.subscribed) {
          feedsToSubscribe.push({
            feedUrl: norm,
            settings: rem.settings as PodcastOverrideSettings | undefined,
            updatedAt: rem.updatedAt,
          });
          changed = true;
        } else if (
          rem.settings &&
          JSON.stringify(rem.settings) !== JSON.stringify(loc.settings)
        ) {
          podcastSettingsToUpdate.push({
            feedUrl: norm,
            settings: rem.settings as PodcastOverrideSettings,
            updatedAt: rem.updatedAt,
          });
          changed = true;
        }
      } else {
        // Persist deletion tombstone even when already absent locally so a 3rd peer can't resurrect it!
        if ((mergedUnsubTombstones[norm] ?? 0) < rem.updatedAt) {
          mergedUnsubTombstones[norm] = rem.updatedAt;
          changed = true;
        }
        if (loc?.subscribed) {
          feedsToUnsubscribe.push(norm);
          changed = true;
        }
      }
    }
  }

  const mergedEpisodes: Record<string, PearEpisodeStateRecord> = {
    ...local.episodes,
  };
  const episodeStatesToApply: PearEpisodeStateRecord[] = [];

  for (const [key, rem] of Object.entries(remote.episodes ?? {})) {
    if (!rem || !rem.podcastFeedUrl || !rem.guid) continue;
    const normKey = `${normalizeFeedUrl(rem.podcastFeedUrl)}::${rem.guid}`;
    const loc = mergedEpisodes[normKey] ?? mergedEpisodes[key];

    const epCanon = (r: PearEpisodeStateRecord) => ({
      podcastFeedUrl: normalizeFeedUrl(r.podcastFeedUrl),
      guid: r.guid,
      positionMs: r.positionMs,
      durationMs: r.durationMs,
      isPlayed: Boolean(r.isPlayed),
      playedAt: r.playedAt ?? null,
      isStarred: Boolean(r.isStarred),
    });
    if (remoteWinsLww(loc, rem, epCanon)) {
      const combined: PearEpisodeStateRecord = {
        ...rem,
        podcastFeedUrl: normalizeFeedUrl(rem.podcastFeedUrl),
        bookmarks: mergeBookmarks(
          loc?.bookmarks ?? [],
          rem.bookmarks ?? [],
          mergedDeletedBookmarks
        ),
      };
      mergedEpisodes[normKey] = combined;
      episodeStatesToApply.push(combined);
      changed = true;
    } else if (loc) {
      // Union surviving bookmarks & prune deleted ones even if local playback timestamp is newer
      const combinedBookmarks = mergeBookmarks(
        loc.bookmarks ?? [],
        rem.bookmarks ?? [],
        mergedDeletedBookmarks
      );
      if (!bookmarksEqual(loc.bookmarks ?? [], combinedBookmarks)) {
        const updatedLoc = { ...loc, bookmarks: combinedBookmarks };
        mergedEpisodes[normKey] = updatedLoc;
        episodeStatesToApply.push(updatedLoc);
        changed = true;
      }
    }
  }

  // Also prune any locally held bookmarks that were deleted by the remote device
  if (tombstonesChanged) {
    for (const [normKey, loc] of Object.entries(mergedEpisodes)) {
      if (episodeStatesToApply.some((e) => `${e.podcastFeedUrl}::${e.guid}` === normKey)) {
        continue;
      }
      const filtered = mergeBookmarks(loc.bookmarks ?? [], [], mergedDeletedBookmarks);
      if (!bookmarksEqual(loc.bookmarks ?? [], filtered)) {
        const updatedLoc = { ...loc, bookmarks: filtered };
        mergedEpisodes[normKey] = updatedLoc;
        episodeStatesToApply.push(updatedLoc);
        changed = true;
      }
    }
  }

  const mergedPlaylists: Record<string, PearPlaylistRecord> = {
    ...local.playlists,
  };
  const mergedDelPlaylists: Record<string, number> = {};
  for (const [id, rec] of Object.entries(local.playlists ?? {})) {
    if (rec.deleted) mergedDelPlaylists[id] = rec.updatedAt;
  }
  const playlistsToUpsert: Playlist[] = [];
  const playlistIdsToDelete: string[] = [];

  for (const [id, rem] of Object.entries(remote.playlists ?? {})) {
    if (!rem || typeof rem.id !== 'string') continue;
    const loc = mergedPlaylists[id];
    const plCanon = (r: PearPlaylistRecord) => ({
      id: r.id,
      deleted: Boolean(r.deleted),
      playlist: r.playlist ?? null,
    });
    if (remoteWinsLww(loc, rem, plCanon)) {
      mergedPlaylists[id] = rem;
      if (rem.deleted) {
        if ((mergedDelPlaylists[id] ?? 0) < rem.updatedAt) {
          mergedDelPlaylists[id] = rem.updatedAt;
          changed = true;
        }
        if (loc && !loc.deleted && !loc.playlist?.isBuiltIn) {
          playlistIdsToDelete.push(id);
          changed = true;
        }
      } else if (rem.playlist) {
        delete mergedDelPlaylists[id];
        playlistsToUpsert.push({
          ...rem.playlist,
          updatedAt: rem.updatedAt,
        });
        changed = true;
      }
    }
  }

  return {
    merged: {
      version: 1,
      deviceId: local.deviceId,
      generatedAt: Date.now(),
      subscriptions: mergedSubscriptions,
      episodes: mergedEpisodes,
      playlists: mergedPlaylists,
      deletedBookmarks: mergedDeletedBookmarks,
    },
    feedsToSubscribe,
    feedsToUnsubscribe,
    podcastSettingsToUpdate,
    episodeStatesToApply,
    playlistsToUpsert,
    playlistIdsToDelete,
    mergedTombstones: {
      unsubscribedFeeds: mergedUnsubTombstones,
      deletedPlaylists: mergedDelPlaylists,
      deletedBookmarks: mergedDeletedBookmarks,
    },
    changed,
  };
}

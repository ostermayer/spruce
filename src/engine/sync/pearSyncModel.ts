/**
 * Pure, deterministic Last-Write-Wins (LWW) CRDT Sync Model for Pear / Holepunch P2P Sync.
 * Enables zero-server phone-to-phone sync across iOS and Android of:
 *  - Podcast subscriptions & per-podcast overrides (speed, skip intro/outro, retention, priority)
 *  - Episode playback positions, played/unplayed resets, stars/unstars, and timestamped bookmarks
 *  - Downcast Smart Playlists & Manual Playlists (with deletion tombstones)
 * Never includes private-feed passwords or sync keys in any payload.
 */

import { shareablePlaylists, syncsAsSubscription } from '../library/hiddenShows';
import {
  Episode,
  EpisodeBookmark,
  normalizeNullableBoolean,
  Playlist,
  Podcast,
  PodcastOverrideSettings,
} from '../../models/types';
import { normalizeFeedUrl } from '../utils/formatters';

export interface PearSubscriptionRecord {
  feedUrl: string;
  subscribed: boolean;
  title?: string;
  /** Membership revision: when the show was last subscribed, edited, or (as a tombstone) removed. */
  updatedAt: number;
  /** Revision of the per-show settings; 0 until the user edits them. Missing on older peers. */
  settingsUpdatedAt?: number;
  /** When the user last subscribed on any device. Missing on older peers. */
  subscribedAt?: number;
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
    /** Settings revision to store with the subscription. */
    updatedAt: number;
    /** When the remote device subscribed (membership revision). */
    subscribedAt: number;
  }>;
  feedsToUnsubscribe: { feedUrl: string; deletedAt: number }[];
  podcastSettingsToUpdate: Array<{
    feedUrl: string;
    settings: Partial<PodcastOverrideSettings>;
    updatedAt: number;
  }>;
  /** A peer re-subscribed later; storing that time keeps an older tombstone from winning. */
  subscribedAtToRaise: { feedUrl: string; subscribedAt: number }[];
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
  if (/^(spruce|spruce-sync|pine|pine-sync):\/\//i.test(trimmed)) {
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

/**
 * A show's membership time: the later of this device's subscribe time and a peer's later
 * (re-)subscribe. It guards membership against an older tombstone from a third peer. The
 * "Newest only" backlog line reads `subscribedAt` alone, so a peer never moves it.
 */
export function membershipSubscribedAt(
  pod: Pick<Podcast, 'subscribedAt' | 'peerSubscribedAt'>
): number {
  return Math.max(pod.subscribedAt || 0, pod.peerSubscribedAt || 0);
}

/**
 * An episode whose state syncs and backs up. A Mark Unplayed on an older episode leaves only
 * its revision behind, so a revision alone counts. The local queue touch does not.
 */
export function hasUserEpisodeState(ep: Episode): boolean {
  return (
    ep.positionMs > 0 ||
    ep.isPlayed ||
    ep.isStarred ||
    ep.bookmarks.length > 0 ||
    (ep.updatedAt ?? 0) > 0
  );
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
    if (!syncsAsSubscription(pod) || !/^https?:\/\//i.test(pod.feedUrl)) continue;
    const clean = normalizeFeedUrl(pod.feedUrl);
    feedUrlByPodcastId.set(pod.id, clean);
    const { hasPassword: _omit, ...safeSettings } = pod.settings;
    // Untouched defaults keep revision 0 so they never beat another device's real edits.
    const settingsUpdatedAt = pod.updatedAt ?? 0;
    // Peers read this as the subscribe time, as before the backlog line and membership split.
    const subscribedAt = membershipSubscribedAt(pod);
    const updatedAt = Math.max(settingsUpdatedAt, subscribedAt);
    const existing = subscriptions[clean];
    if (!existing || updatedAt >= existing.updatedAt) {
      subscriptions[clean] = {
        feedUrl: clean,
        subscribed: true,
        title: pod.title,
        updatedAt,
        settingsUpdatedAt,
        subscribedAt,
        settings: safeSettings,
      };
    }
  }

  // Include both stateful episodes AND explicitly modified episodes (updatedAt > 0),
  // so marking unplayed / unstarring propagates cleanly via LWW instead of resurrecting.
  // An untouched episode has revision 0 and is left out, so it can never win over a peer.
  const candidateEpisodes: Array<{ key: string; rec: PearEpisodeStateRecord }> = [];
  for (const ep of params.episodes) {
    const feedUrl = feedUrlByPodcastId.get(ep.podcastId);
    if (!feedUrl || !hasUserEpisodeState(ep)) continue;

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
        updatedAt: ep.updatedAt || ep.playedAt || 0,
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
  for (const pl of shareablePlaylists(params.playlists, params.podcasts, params.episodes, 'pear')) {
    const existing = playlists[pl.id];
    const updatedAt = pl.updatedAt ?? 0;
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

export function mergeBookmarks(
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

function sanitizeSyncedSettings<T extends Partial<PodcastOverrideSettings> | undefined>(
  settings: T
): T {
  if (!settings || typeof settings !== 'object') return settings;
  const copy: Record<string, unknown> = { ...settings };
  if ('smartSpeed' in copy) copy.smartSpeed = normalizeNullableBoolean(copy.smartSpeed);
  if ('voiceBoost' in copy) copy.voiceBoost = normalizeNullableBoolean(copy.voiceBoost);
  return copy as T;
}

/**
 * Canonicalize subscription settings for LWW tie-breaking so older peers omitting newly added
 * nullable overrides (such as `smartSpeed`) compare equal to upgraded peers storing `null`.
 */
function canonicalizeSubscriptionSettings(
  settings: PearSubscriptionRecord['settings'] | undefined
): Record<string, unknown> | null {
  if (!settings) return null;
  const sanitized = sanitizeSyncedSettings(settings) as Record<string, unknown>;
  const out: Record<string, unknown> = { ...sanitized };
  if (out.smartSpeed === null || out.smartSpeed === undefined) {
    delete out.smartSpeed;
  }
  return out;
}

const subscriptionCanon = (r: PearSubscriptionRecord) => ({
  feedUrl: normalizeFeedUrl(r.feedUrl),
  subscribed: Boolean(r.subscribed),
  settings: canonicalizeSubscriptionSettings(r.settings),
});

function settingsRevision(rec: PearSubscriptionRecord): number {
  return rec.settingsUpdatedAt ?? rec.updatedAt;
}

/** True when every defined key in `remSettings` already matches `locSettings` (no-op patch). */
function isNoOpSettingsSubset(
  locSettings: PearSubscriptionRecord['settings'] | undefined,
  remSettings: PearSubscriptionRecord['settings'] | undefined
): boolean {
  const remObj = (remSettings ?? {}) as Record<string, unknown>;
  const locObj = (locSettings ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(remObj)) {
    if (v === undefined) continue;
    if (canonicalJson(v) !== canonicalJson(locObj[k])) return false;
  }
  return true;
}

/**
 * At equal revisions, when every other setting matches, prefer an explicit boolean `smartSpeed`
 * override over missing/`null` so upgrading a legacy peer (which hydrates missing -> `null`)
 * cannot erase the other peer's preserved explicit override.
 */
function equalRevisionSmartSpeedTieBreak(
  locSettings: PearSubscriptionRecord['settings'] | undefined,
  remSettings: PearSubscriptionRecord['settings'] | undefined
): boolean | null {
  const locObj = (sanitizeSyncedSettings(locSettings) ?? {}) as Record<string, unknown>;
  const remObj = (sanitizeSyncedSettings(remSettings) ?? {}) as Record<string, unknown>;
  const locBool = typeof locObj.smartSpeed === 'boolean';
  const remBool = typeof remObj.smartSpeed === 'boolean';
  if (locBool === remBool) return null;
  const { smartSpeed: _l, ...locRest } = locObj;
  const { smartSpeed: _r, ...remRest } = remObj;
  const locRestClean = Object.fromEntries(Object.entries(locRest).filter(([, v]) => v !== undefined));
  const remRestClean = Object.fromEntries(Object.entries(remRest).filter(([, v]) => v !== undefined));
  if (canonicalJson(locRestClean) !== canonicalJson(remRestClean)) return null;
  return remBool; // true => remote has explicit boolean; false => local has explicit boolean
}

/**
 * Both peers are subscribed: settings follow their own revision (so untouched defaults
 * never win), while membership keeps the newest subscribe time of either side.
 */
function mergeSubscribedPair(
  loc: PearSubscriptionRecord,
  rem: PearSubscriptionRecord,
  norm: string
): {
  merged: PearSubscriptionRecord;
  settingsUpdate: PearMergeResult['podcastSettingsToUpdate'][number] | null;
  subscribedAt: number | null;
} {
  const sanitizedRem: PearSubscriptionRecord = {
    ...rem,
    settings: sanitizeSyncedSettings(rem.settings),
  };
  const locRev = settingsRevision(loc);
  const remRev = settingsRevision(sanitizedRem);
  const equalRevNoOpSubset =
    remRev === locRev && isNoOpSettingsSubset(loc.settings, sanitizedRem.settings);
  const smartSpeedEqualRevWinner =
    remRev === locRev && !equalRevNoOpSubset
      ? equalRevisionSmartSpeedTieBreak(loc.settings, sanitizedRem.settings)
      : null;
  const remoteSettingsWin =
    !equalRevNoOpSubset &&
    (smartSpeedEqualRevWinner !== null
      ? smartSpeedEqualRevWinner
      : remoteWinsLww(
          { ...loc, updatedAt: locRev },
          { ...sanitizedRem, updatedAt: remRev },
          subscriptionCanon
        ));
  const winner = remoteSettingsWin ? sanitizedRem : loc;
  const localSubscribedAt = loc.subscribedAt ?? 0;
  const remoteSubscribedAt = sanitizedRem.subscribedAt ?? 0;
  const merged: PearSubscriptionRecord = {
    ...winner,
    feedUrl: norm,
    updatedAt: Math.max(loc.updatedAt, sanitizedRem.updatedAt),
    subscribedAt: Math.max(localSubscribedAt, remoteSubscribedAt),
  };
  // A newer remote settings revision is stored even when the values are equal, so a
  // tombstone older than that revision can never unsubscribe the show later.
  const settingsUpdate = remoteSettingsWin
    ? { feedUrl: norm, settings: sanitizedRem.settings ?? {}, updatedAt: remRev }
    : null;
  return {
    merged,
    settingsUpdate,
    subscribedAt: remoteSubscribedAt > localSubscribedAt ? remoteSubscribedAt : null,
  };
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
  const feedsToSubscribe: PearMergeResult['feedsToSubscribe'] = [];
  const feedsToUnsubscribe: PearMergeResult['feedsToUnsubscribe'] = [];
  const podcastSettingsToUpdate: PearMergeResult['podcastSettingsToUpdate'] = [];
  const subscribedAtToRaise: PearMergeResult['subscribedAtToRaise'] = [];
  const mergedUnsubTombstones: Record<string, number> = {};
  for (const [k, rec] of Object.entries(local.subscriptions ?? {})) {
    if (!rec.subscribed) mergedUnsubTombstones[normalizeFeedUrl(rec.feedUrl || k)] = rec.updatedAt;
  }

  let changed = tombstonesChanged;

  for (const [key, rem] of Object.entries(remote.subscriptions ?? {})) {
    if (!rem || typeof rem.feedUrl !== 'string') continue;
    const norm = normalizeFeedUrl(rem.feedUrl);
    const loc = mergedSubscriptions[norm] ?? mergedSubscriptions[key];

    if (rem.subscribed && loc?.subscribed) {
      const pair = mergeSubscribedPair(loc, rem, norm);
      mergedSubscriptions[norm] = pair.merged;
      if (pair.settingsUpdate) podcastSettingsToUpdate.push(pair.settingsUpdate);
      if (pair.subscribedAt) subscribedAtToRaise.push({ feedUrl: norm, subscribedAt: pair.subscribedAt });
      changed = changed || Boolean(pair.settingsUpdate || pair.subscribedAt);
      continue;
    }
    if (!remoteWinsLww(loc, rem, subscriptionCanon)) continue;

    const sanitizedRem: PearSubscriptionRecord = {
      ...rem,
      settings: sanitizeSyncedSettings(rem.settings),
    };
    mergedSubscriptions[norm] = { ...sanitizedRem, feedUrl: norm };
    changed = true;
    if (sanitizedRem.subscribed) {
      delete mergedUnsubTombstones[norm];
      feedsToSubscribe.push({
        feedUrl: norm,
        settings: sanitizedRem.settings as PodcastOverrideSettings | undefined,
        updatedAt: settingsRevision(sanitizedRem),
        subscribedAt: sanitizedRem.subscribedAt || sanitizedRem.updatedAt,
      });
      continue;
    }
    // Persist deletion tombstone even when already absent locally so a 3rd peer can't resurrect it!
    mergedUnsubTombstones[norm] = Math.max(mergedUnsubTombstones[norm] ?? 0, rem.updatedAt);
    if (loc?.subscribed) feedsToUnsubscribe.push({ feedUrl: norm, deletedAt: rem.updatedAt });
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
    subscribedAtToRaise,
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

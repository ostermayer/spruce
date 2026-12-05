/**
 * Pure library mutations whose revisions feed Pear and gPodder sync. Each function takes
 * the latest state and returns the next one, so the store can run it inside a functional
 * `set` and never write arrays captured before an await.
 */

import {
  DownloadTransferMetrics,
  Episode,
  PendingSubscriptionDelta,
  Playlist,
  Podcast,
} from '../../models/types';
import { normalizeFeedUrl } from '../utils/formatters';

export interface SyncTombstones {
  unsubscribedFeeds: Record<string, number>;
  deletedPlaylists: Record<string, number>;
  deletedBookmarks: Record<string, number>;
}

/** Records an unsubscribe; a newer existing tombstone for the feed is kept. */
export function withUnsubscribeTombstone(
  tombstones: SyncTombstones,
  feedUrl: string,
  deletedAt: number
): SyncTombstones {
  const key = normalizeFeedUrl(feedUrl);
  const existing = tombstones.unsubscribedFeeds[key] ?? 0;
  return {
    ...tombstones,
    unsubscribedFeeds: { ...tombstones.unsubscribedFeeds, [key]: Math.max(existing, deletedAt) },
  };
}

function newestPerKey(
  current: Record<string, number>,
  incoming: Record<string, number>
): Record<string, number> {
  const merged = { ...current };
  for (const [key, deletedAt] of Object.entries(incoming)) {
    merged[key] = Math.max(merged[key] ?? 0, deletedAt);
  }
  return merged;
}

/** Keeps the newest deletion time per key, so a tombstone written during a merge survives it. */
export function mergeSyncTombstones(
  current: SyncTombstones,
  incoming: SyncTombstones
): SyncTombstones {
  return {
    unsubscribedFeeds: newestPerKey(current.unsubscribedFeeds, incoming.unsubscribedFeeds),
    deletedPlaylists: newestPerKey(current.deletedPlaylists, incoming.deletedPlaylists),
    deletedBookmarks: newestPerKey(current.deletedBookmarks, incoming.deletedBookmarks),
  };
}

/** Drops transfer progress rows for episodes that no longer exist. */
export function pruneDownloadMaps<V>(
  map: Record<string, V>,
  removedIds: Set<string>
): Record<string, V> {
  if (!Object.keys(map).some((id) => removedIds.has(id))) return map;
  const next = { ...map };
  for (const id of removedIds) delete next[id];
  return next;
}

export interface LibrarySlice {
  podcasts: Podcast[];
  episodes: Episode[];
  playlists: Playlist[];
  tombstones: SyncTombstones;
  subscriptionDeltas: PendingSubscriptionDelta[];
  queueEpisodeIds: string[];
  downloadProgressById: Record<string, number>;
  downloadMetricsById: Record<string, DownloadTransferMetrics>;
  silentStreamCacheById: Record<string, boolean>;
}

export interface UnsubscribePlan {
  next: LibrarySlice;
  changedPlaylists: Playlist[];
  delta: PendingSubscriptionDelta | null;
  tombstoned: boolean;
}

function removeEpisodesFromPlaylists(
  playlists: Playlist[],
  removedIds: Set<string>,
  nowMs: number
): { playlists: Playlist[]; changed: Playlist[] } {
  const changed: Playlist[] = [];
  const next = playlists.map((pl) => {
    if (pl.isSmart || !pl.manualEpisodeIds.some((id) => removedIds.has(id))) return pl;
    const updated = {
      ...pl,
      manualEpisodeIds: pl.manualEpisodeIds.filter((id) => !removedIds.has(id)),
      updatedAt: nowMs,
    };
    changed.push(updated);
    return updated;
  });
  return { playlists: next, changed };
}

/**
 * Removes a podcast and everything that points at it from the latest library state.
 * Imported media never syncs, so it gets no tombstone and no gPodder delta.
 */
export function planUnsubscribe(
  slice: LibrarySlice,
  podcast: Podcast,
  params: { deletedAt: number; recordDelta: boolean }
): UnsubscribePlan {
  const removedIds = new Set(
    slice.episodes.filter((e) => e.podcastId === podcast.id).map((e) => e.id)
  );
  const syncs = !podcast.isImportedMedia;
  const playlists = removeEpisodesFromPlaylists(slice.playlists, removedIds, params.deletedAt);
  const delta: PendingSubscriptionDelta | null =
    syncs && params.recordDelta
      ? { feedUrl: podcast.feedUrl, op: 'remove', timestamp: params.deletedAt }
      : null;
  const subscriptionDeltas = delta
    ? [...slice.subscriptionDeltas.filter((d) => d.feedUrl !== podcast.feedUrl), delta]
    : slice.subscriptionDeltas;
  return {
    next: {
      podcasts: slice.podcasts.filter((p) => p.id !== podcast.id),
      episodes: slice.episodes.filter((e) => e.podcastId !== podcast.id),
      playlists: playlists.playlists,
      tombstones: syncs
        ? withUnsubscribeTombstone(slice.tombstones, podcast.feedUrl, params.deletedAt)
        : slice.tombstones,
      subscriptionDeltas,
      queueEpisodeIds: slice.queueEpisodeIds.filter((id) => !removedIds.has(id)),
      downloadProgressById: pruneDownloadMaps(slice.downloadProgressById, removedIds),
      downloadMetricsById: pruneDownloadMaps(slice.downloadMetricsById, removedIds),
      silentStreamCacheById: pruneDownloadMaps(slice.silentStreamCacheById, removedIds),
    },
    changedPlaylists: playlists.changed,
    delta,
    tombstoned: syncs,
  };
}

/**
 * Applies a new playlist order. Only playlists whose position changed get a new revision,
 * so a reorder never overwrites another device's unsynced edits to the other playlists.
 * Playlists missing from `orderedIds` keep their place after the ordered ones.
 */
export function reorderPlaylistsByIds(
  playlists: Playlist[],
  orderedIds: string[],
  nowMs: number
): { playlists: Playlist[]; changed: Playlist[] } {
  const byId = new Map(playlists.map((p) => [p.id, p]));
  const ordered = orderedIds
    .map((id) => byId.get(id))
    .filter((p): p is Playlist => Boolean(p));
  const orderedSet = new Set(ordered.map((p) => p.id));
  const rest = playlists.filter((p) => !orderedSet.has(p.id));
  const changed: Playlist[] = [];
  const next = [...ordered, ...rest].map((pl, index) => {
    if (pl.displayOrder === index) return pl;
    const moved = { ...pl, displayOrder: index, updatedAt: nowMs };
    changed.push(moved);
    return moved;
  });
  return { playlists: next, changed };
}

/** Sets priorities from an ordered id list; only shows whose priority changed get a revision. */
export function reprioritizePodcasts(
  podcasts: Podcast[],
  orderedIds: string[],
  priorityStep: number,
  nowMs: number
): { podcasts: Podcast[]; changed: Podcast[] } {
  const priorityById = new Map(orderedIds.map((id, idx) => [id, (idx + 1) * priorityStep]));
  const changed: Podcast[] = [];
  const next = podcasts.map((p) => {
    const priority = priorityById.get(p.id);
    if (priority === undefined || p.settings.priority === priority) return p;
    const updated = { ...p, updatedAt: nowMs, settings: { ...p.settings, priority } };
    changed.push(updated);
    return updated;
  });
  return { podcasts: next, changed };
}

/**
 * Position ticks write only to SQLite, so the in-memory list lags during playback.
 * Snapshot builders overlay the live player position (and its fresh revision) here.
 * A paused player has already committed its position, so only a playing one counts.
 */
export function withLivePlaybackPosition(
  episodes: Episode[],
  playback: {
    currentEpisodeId: string | null;
    isPlaying: boolean;
    positionMs: number;
    durationMs: number;
  },
  nowMs: number
): Episode[] {
  const { currentEpisodeId, positionMs, durationMs } = playback;
  if (!currentEpisodeId || !playback.isPlaying || positionMs <= 0) return episodes;
  return episodes.map((ep) => {
    if (ep.id !== currentEpisodeId || ep.positionMs === positionMs) return ep;
    return {
      ...ep,
      positionMs,
      durationMs: durationMs > 0 ? durationMs : ep.durationMs,
      updatedAt: Math.max(ep.updatedAt ?? 0, nowMs),
    };
  });
}

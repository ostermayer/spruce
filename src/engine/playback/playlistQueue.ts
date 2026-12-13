/**
 * The queue a playlist starts with. A smart playlist with Priority Play is queued in priority
 * order and starts at its first entry, so stepping forward reaches every entry. A manual
 * playlist is the listener's own order: Priority Play never reorders it or picks its start.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { Episode, Playlist, Podcast } from '../../models/types';
import { sortByPriorityThenNewest } from '../playlists/smartPlaylistEngine';

/**
 * A smart playlist with Priority Play in priority order, the order Priority Play picks by
 * (remaining ties keep list order). Any other list keeps its own order.
 */
export function orderPlaylistQueue(
  playlist: Playlist,
  list: readonly Episode[],
  podcastsById: Record<string, Podcast>,
  priorityPlay: boolean
): Episode[] {
  return priorityPlay && playlist.isSmart
    ? sortByPriorityThenNewest([...list], podcastsById)
    : [...list];
}

export interface PlaylistStart {
  startId: string;
  queueIds: string[];
}

/**
 * Where a playlist starts and its queue. A tapped episode starts it, even one that left the
 * list since its row was drawn: the list then follows it. A tapped episode that left the
 * library starts nothing; the list starts as if no row was tapped. Otherwise a priority queue
 * starts at its first unplayed entry, and any other list at its first entry. A priority queue
 * puts the start first, so every other entry is still ahead of it.
 */
export function planPlaylistStart(params: {
  playlist: Playlist;
  list: readonly Episode[];
  podcastsById: Record<string, Podcast>;
  priorityPlay: boolean;
  startEpisodeId?: string;
  /** Whether an episode is still in the library. */
  inLibrary: (episodeId: string) => boolean;
}): PlaylistStart | null {
  const { playlist, list, podcastsById, priorityPlay } = params;
  const tappedId = params.startEpisodeId;
  const startEpisodeId = tappedId && params.inLibrary(tappedId) ? tappedId : undefined;
  const byPriority = priorityPlay && playlist.isSmart;
  const ordered = orderPlaylistQueue(playlist, list, podcastsById, priorityPlay);
  const ids = ordered.map((ep) => ep.id);
  if (startEpisodeId && !ids.includes(startEpisodeId)) {
    return { startId: startEpisodeId, queueIds: [startEpisodeId, ...ids] };
  }
  const tapped = startEpisodeId ? ordered.find((ep) => ep.id === startEpisodeId) : undefined;
  const start =
    tapped ?? (byPriority ? (ordered.find((ep) => !ep.isPlayed) ?? ordered[0]) : ordered[0]);
  if (!start) return null;
  const queueIds = byPriority ? [start.id, ...ids.filter((id) => id !== start.id)] : ids;
  return { startId: start.id, queueIds };
}

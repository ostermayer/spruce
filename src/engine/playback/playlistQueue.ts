/**
 * The queue a playlist starts with. A smart playlist with Priority Play is queued in priority
 * order, and its start keeps its place there, so stepping forward follows that order. A manual
 * playlist is the listener's own order: Priority Play never reorders it or picks its start.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { Episode, Playlist, Podcast } from '../../models/types';
import { priorityRank } from '../library/podcastPriority';
import {
  sortByPriorityKeepingOrder,
  sortEpisodesForPlaylist,
} from '../playlists/smartPlaylistEngine';

/**
 * A smart playlist with Priority Play in priority order: higher-priority shows first, and
 * within a level the list's own order (its sort, such as Unplayed Order). With every show at
 * the same level, Priority Play follows the list. Any other list keeps its own order.
 */
export function orderPlaylistQueue(
  playlist: Playlist,
  list: readonly Episode[],
  podcastsById: Record<string, Podcast>,
  priorityPlay: boolean
): Episode[] {
  if (!priorityPlay || !playlist.isSmart) return [...list];
  // The list's own sort first: entries joined after it, such as the played ones Loop Lists
  // keeps, then go back to their places instead of trailing the list.
  const listOrder = sortEpisodesForPlaylist([...list], playlist.sortOrder, podcastsById);
  return sortByPriorityKeepingOrder(listOrder, podcastsById);
}

export interface PlaylistStart {
  startId: string;
  queueIds: string[];
}

/**
 * Where a playlist starts and its queue. A tapped episode starts it, even one that left the
 * list since its row was drawn: the list then follows it. A tapped episode that left the
 * library starts nothing; the list starts as if no row was tapped. Otherwise a priority queue
 * starts at its first unplayed entry, and any other list at its first entry. The start keeps
 * its place in the queue; with Priority Play, see `withHigherLevelsAfter` for a tapped one.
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
  const queueIds =
    tapped && byPriority ? withHigherLevelsAfter(ordered, tapped, podcastsById) : ids;
  return { startId: start.id, queueIds };
}

/**
 * A tapped episode starts at its place in the priority order. Unplayed episodes of a higher
 * level before it play right after it, so a tap never skips a higher-priority show. The rest
 * before it count as passed, as in a list without Priority Play.
 */
function withHigherLevelsAfter(
  ordered: readonly Episode[],
  start: Episode,
  podcastsById: Record<string, Podcast>
): string[] {
  const at = ordered.indexOf(start);
  const startRank = priorityRank(podcastsById[start.podcastId]);
  const before = ordered.slice(0, at);
  const raised = (ep: Episode) =>
    !ep.isPlayed && priorityRank(podcastsById[ep.podcastId]) < startRank;
  const idsOf = (episodes: readonly Episode[]) => episodes.map((ep) => ep.id);
  return [
    ...idsOf(before.filter((ep) => !raised(ep))),
    start.id,
    ...idsOf(before.filter(raised)),
    ...idsOf(ordered.slice(at + 1)),
  ];
}

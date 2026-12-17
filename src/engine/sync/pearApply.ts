/**
 * Pure rules the store uses when it writes a merged Pear snapshot into local state.
 * The merge runs before slow awaits (feed subscribes), so each rule re-checks the live
 * record before it overwrites anything.
 */

import { wantsPlayback } from '../playback/playbackGuards';
import { Episode } from '../../models/types';
import { mergeBookmarks, PearEpisodeStateRecord } from './pearSyncModel';

/**
 * True when a merge winner may replace the live record. An unchanged record keeps the
 * merge decision (this also applies equal-revision tie-break winners); a record edited
 * during the merge is replaced only by a strictly newer revision.
 */
export function isMergeWinnerApplicable(
  liveRevision: number,
  revisionAtMerge: number | undefined,
  incomingRevision: number
): boolean {
  return liveRevision === revisionAtMerge || liveRevision < incomingRevision;
}

export interface PearEpisodeApplyContext {
  feedUrlByPodcastId: Map<string, string>;
  statesByKey: Map<string, PearEpisodeStateRecord>;
  /** The episode playing right now keeps its live position and played flag. */
  playingEpisodeId: string | null;
  deletedBookmarks: Record<string, number>;
}

function applyEpisodeState(
  ep: Episode,
  st: PearEpisodeStateRecord,
  ctx: PearEpisodeApplyContext
): Episode {
  const localRevision = ep.updatedAt ?? 0;
  const acceptMainState = st.updatedAt >= localRevision;
  const acceptPosition = acceptMainState && ep.id !== ctx.playingEpisodeId;
  return {
    ...ep,
    positionMs: acceptPosition ? st.positionMs : ep.positionMs,
    isPlayed: acceptPosition ? st.isPlayed : ep.isPlayed,
    playedAt: acceptPosition ? st.playedAt : ep.playedAt,
    isStarred: acceptMainState ? st.isStarred : ep.isStarred,
    // Union with the live list so a bookmark added while the merge ran is kept.
    bookmarks: mergeBookmarks(ep.bookmarks, st.bookmarks ?? [], ctx.deletedBookmarks),
    updatedAt: Math.max(localRevision, st.updatedAt),
  };
}

/** Applies merged episode states to the live episode list; returns the changed rows. */
export function applyPearEpisodeStates(
  episodes: Episode[],
  ctx: PearEpisodeApplyContext
): { episodes: Episode[]; changed: Episode[] } {
  const changed: Episode[] = [];
  const next = episodes.map((ep) => {
    const feedUrl = ctx.feedUrlByPodcastId.get(ep.podcastId);
    const st = feedUrl ? ctx.statesByKey.get(`${feedUrl}::${ep.guid}`) : undefined;
    if (!st) return ep;
    const updated = applyEpisodeState(ep, st, ctx);
    changed.push(updated);
    return updated;
  });
  return { episodes: next, changed };
}

/**
 * True when a synced position must move the loaded but paused player; otherwise the next
 * Play would resume at the old spot and overwrite the synced position everywhere.
 */
export function shouldReseekLoadedPlayer(
  prev: Episode,
  next: Episode,
  playback: { currentEpisodeId: string | null; isPlaying: boolean; positionMs: number }
): boolean {
  return (
    prev.id === playback.currentEpisodeId &&
    next.id === prev.id &&
    !wantsPlayback(playback) &&
    next.positionMs !== prev.positionMs &&
    next.positionMs !== playback.positionMs
  );
}

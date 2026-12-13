/**
 * The queue a show starts when the listener plays one of its episodes without a playlist.
 *
 * Product rule (ADR-038): "Newest only" leaves a new subscription's back catalogue out of
 * Unplayed. Playback that starts on a new episode runs on into Unplayed, not into years of old
 * episodes (which could also start paid automatic Notes or Archive). The back catalogue joins
 * the queue only when the listener starts inside it, so a binge from episode 1 still works.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { Episode } from '../../models/types';
import { BacklogIndex, countsAsUnplayed, isBackCatalogueEpisode } from '../library/backlog';

/**
 * Ids for the show queue, in the order of `sortedEpisodes` (the show's own sort). The started
 * episode is always included at its place in that order, archived or played, so the next
 * episode is the next by position; other played or archived episodes never are.
 */
export function buildShowQueueIds(
  sortedEpisodes: readonly Episode[],
  startedId: string,
  backlog: BacklogIndex
): string[] {
  const started = sortedEpisodes.find((ep) => ep.id === startedId);
  // Touched or not: a binge resumed mid-episode is still a binge.
  const binge = started !== undefined && isBackCatalogueEpisode(started, backlog);
  const unplayed = (ep: Episode) => (binge ? !ep.isPlayed : countsAsUnplayed(ep, backlog));
  const queued = (ep: Episode) => ep.id === startedId || (!ep.isArchived && unplayed(ep));
  return sortedEpisodes.filter(queued).map((ep) => ep.id);
}

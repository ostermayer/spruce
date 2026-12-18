/**
 * Places the check box's Mark Played took away. That mark of an episode the player does not hold
 * saves its end, so the check box tapped again (a mis-tap undone) would start it over. Here the
 * episode's saved place is kept in memory for this app session only (never saved, never synced),
 * and the check box's Mark Unplayed of that episode, still played and still not in the player,
 * gives it back when the near-end rules of the live path (`keepOnUnmark`) would keep it: below
 * the played threshold, not within the finished tail, not inside Skip Outro, and only for a
 * known length. Otherwise the episode starts over, as before (ADR-052).
 *
 * Only the single check box (`toggleEpisodePlayed`), and never for the current episode, whose
 * place the player holds. Everything else only forgets a place, which is fail-safe (the episode
 * starts over): any other change of the played state (a bulk edit, a swipe Delete, Mark Played &
 * Play Next, a threshold mark, a completion), a new play of the episode, and every sync, restore
 * or Pear merge that changes it. A restart between the two taps starts it over too.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { Episode } from '../../models/types';
import { keepOnUnmark } from './startPosition';

export type KeptPlace = Pick<Episode, 'positionMs' | 'durationMs'>;

export class MarkedPlaces {
  private readonly places = new Map<string, number>();

  /** The check box's Mark Played took this place; none (0 or less) forgets an older one. */
  remember(episodeId: string, positionMs: number): void {
    if (Number.isFinite(positionMs) && positionMs > 0) this.places.set(episodeId, positionMs);
    else this.places.delete(episodeId);
  }

  /** The remembered place, forgotten as it is read: any Mark Unplayed ends it. */
  take(episodeId: string): number | undefined {
    const positionMs = this.places.get(episodeId);
    this.places.delete(episodeId);
    return positionMs;
  }

  forget(episodeId: string): void {
    this.places.delete(episodeId);
  }

  forgetAll(episodeIds: Iterable<string>): void {
    for (const episodeId of episodeIds) this.places.delete(episodeId);
  }
}

/**
 * The place a Mark Unplayed gives back to a played episode the player does not hold, or
 * undefined to start it over: kept only as the live path keeps one (`keepOnUnmark`), also
 * below what a gPodder peer reads as played. An unknown length keeps none: a peer would judge
 * the place against its own length and could read it as played (review round 1, Astra F6).
 */
export function restoredPlaceOnUnmark(
  rememberedMs: number | undefined,
  durationMs: number,
  percent: number,
  rules: { skipOutroSeconds?: number; gpodder?: boolean } = {}
): KeptPlace | undefined {
  if (rememberedMs === undefined || !(rememberedMs > 0) || !(durationMs > 0)) return undefined;
  return keepOnUnmark({ positionMs: rememberedMs, durationMs }, durationMs, percent, rules);
}

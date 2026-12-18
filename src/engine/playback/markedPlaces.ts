/**
 * Places a manual Mark Played took away. A manual mark of an episode the player does not hold
 * saves its end, so a Mark Unplayed right after it (a mis-tap undone) would start it over.
 * Here the place is kept in memory for this app session only (never saved, never synced), and
 * a later Mark Unplayed of that episode gives it back when the near-end rules of the live path
 * (`keepOnUnmark`) would keep it: below the played threshold, not within the finished tail, not
 * inside Skip Outro. Otherwise the episode starts over, as before.
 *
 * The store forgets a place once a Mark Unplayed used it, when a new play of the episode starts
 * (the player's place counts from then on), at a completion, when the episode is restored (Undo
 * of a swipe Delete, a backup, an Archive copy) and when a sync from another device changes it.
 * While the episode stays in the player, the place follows the player's (`follow`), so it is
 * where the episode left the player. A restart between the two taps starts it over (roadmap,
 * known limitations).
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { Episode } from '../../models/types';
import { keepOnUnmark } from './startPosition';

export type KeptPlace = Pick<Episode, 'positionMs' | 'durationMs'>;

export class MarkedPlaces {
  private readonly places = new Map<string, number>();

  /** A manual Mark Played took this place; none (0 or less) forgets an older one. */
  remember(episodeId: string, positionMs: number): void {
    if (Number.isFinite(positionMs) && positionMs > 0) this.places.set(episodeId, positionMs);
    else this.places.delete(episodeId);
  }

  /** The player saved a newer place of a remembered episode it still holds. */
  follow(episodeId: string, positionMs: number): void {
    if (this.places.has(episodeId)) this.remember(episodeId, positionMs);
  }

  /** The remembered place, forgotten as it is read: a Mark Unplayed uses it once. */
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
 * below what a gPodder peer would read as played. A place of unknown length is kept.
 */
export function restoredPlaceOnUnmark(
  rememberedMs: number | undefined,
  durationMs: number,
  percent: number,
  rules: { skipOutroSeconds?: number; gpodder?: boolean } = {}
): KeptPlace | undefined {
  if (rememberedMs === undefined || !(rememberedMs > 0)) return undefined;
  return keepOnUnmark({ positionMs: rememberedMs, durationMs }, durationMs, percent, rules);
}

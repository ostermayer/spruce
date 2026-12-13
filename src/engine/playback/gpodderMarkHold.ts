/**
 * The gPodder hold of a played mark (rounds 16–18). A played mark of the live episode reports
 * it finished. Its later play actions (a pause, the switch's flush) would carry the live point
 * over that mark on other devices, so they wait until the listener plays, moves, reloads or
 * unmarks the episode. Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { Episode } from '../../models/types';

/** A play status as the hold reads it: `wasPlaying` is the previous status of the same item. */
export interface MarkHoldStatus {
  episodeId: string;
  isPlaying: boolean;
  wasPlaying: boolean;
  selfPauseEcho: boolean;
}

/** What a mark reads before its first await: a release or a new load since then wins. */
export interface MarkTicket {
  revision: number;
  generation: number;
}

/**
 * The durations a manual played mark of the live episode uses (rounds 17–19). The record takes
 * the feed's duration, else the player's known one, never a position, as Skip Outro, Notes and
 * the completion read it. The gPodder report takes the longest known (the feed's, the player's
 * even over a shorter feed one, or a position reached), so the mark reads finished elsewhere.
 */
export function liveMarkDurations(
  episode: Pick<Episode, 'positionMs' | 'durationMs'>,
  live: { positionMs: number; durationMs: number }
): { recordDurationMs: number; reportDurationMs: number } {
  const playerMs = Math.max(0, live.durationMs);
  const recordDurationMs = episode.durationMs > 0 ? episode.durationMs : playerMs;
  // The report takes the player's duration even under a shorter feed one (round 19).
  const positionsMs = Math.max(episode.positionMs, live.positionMs);
  const reportDurationMs = Math.max(episode.durationMs, playerMs, positionsMs);
  return { recordDurationMs, reportDurationMs };
}

/**
 * Whether a played mark holds back the live episode's later play actions: a mark that reported
 * it finished. Not a threshold mark, which reported the live point itself, and not a mark with
 * no known duration, whose 0/0 a later live point must still replace.
 */
export function markHoldsPlayActions(mark: {
  played: boolean;
  isLive: boolean;
  preservePosition: boolean;
  reportedTotalSec: number;
}): boolean {
  return mark.played && mark.isLive && !mark.preservePosition && mark.reportedTotalSec > 0;
}

/**
 * A play action's progress in whole seconds, as saved; none for the held episode (round 16,
 * replacing round 15's total/total rule, whose own-action echo moved a replay to the end).
 */
export function gpodderPlaySeconds(
  markHeldEpisodeId: string | null,
  episodeId: string,
  save: { positionMs: number; durationMs: number }
): { positionSec: number; totalSec: number } | null {
  if (markHeldEpisodeId === episodeId) return null;
  const positionSec = Math.round(save.positionMs / 1000);
  return { positionSec, totalSec: Math.round(save.durationMs / 1000) };
}

/**
 * A start or a resume: a playing status after a paused one. A status of a playback already
 * running when the mark came (Mark Played & Play Next while it plays) or Skip Outro's own echo
 * is none.
 */
export function resumesPlayback(status: MarkHoldStatus): boolean {
  return status.isPlaying && !status.wasPlaying && !status.selfPauseEcho;
}

/** The held episode, and a revision every release bumps (`gpodderMarkRevision`, round 18). */
export class GPodderMarkHold {
  private heldId: string | null = null;
  private revision = 0;

  get heldEpisodeId(): string | null {
    return this.heldId;
  }

  /** Read before the mark's first await, with the live playback generation. */
  ticket(generation: number): MarkTicket {
    return { revision: this.revision, generation };
  }

  /** The listener is back on this episode: its actions report again, and a pending mark waits. */
  release(episodeId: string | null): void {
    this.revision++;
    if (episodeId !== null && this.heldId === episodeId) this.heldId = null;
  }

  /** A start or resume of an episode releases it; the explicit play commands release first. */
  afterStatus(status: MarkHoldStatus): void {
    if (resumesPlayback(status)) this.release(status.episodeId);
  }

  /**
   * The mark's write landed. It holds only if nothing was released since its ticket and the
   * same load still plays the episode, so a resume during the write is never undone (round 18).
   */
  commit(ticket: MarkTicket, mark: { episodeId: string; generation: number; holds: boolean }) {
    const unchanged = ticket.revision === this.revision && ticket.generation === mark.generation;
    if (mark.holds && unchanged) this.heldId = mark.episodeId;
  }
}

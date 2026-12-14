/**
 * Pure held-end rule for playback.
 *
 * A session-only archive stream marked played while it is loaded (Mark Played, Skip Outro,
 * the end of the episode) is saved at its end. The player may go on playing or stop short of
 * the end, so every later save of that episode keeps the end instead of the player's position,
 * also after the player was cleared (a refused play, a failed load). Unlike a pending start,
 * playing on never releases it: only a listener seek, Mark Unplayed or a new play of that
 * episode does. A seek from the lock screen or CarPlay reaches the player, not the store, so a
 * status that jumped from where the last one led counts as one (`heldEndAfterStatus`); Smart
 * Skip reads such a jump back as the listener's rewind (`rewoundOutsideApp`).
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { AUDIO_MAX_SPEED } from '../../models/types';

/** A status this far from where the last one led is a seek, not the player's jitter. */
export const HELD_END_JUMP_MS = 5_000;

/**
 * A status this far from where playback should be means the native player was seeked directly
 * (the audio controller's jump check, and Smart Skip's rewind check). Below a 5 s remote skip
 * back, less what 2x plays between two statuses; above the player's jitter.
 */
export const POSITION_JUMP_MS = 2_000;

/**
 * How long an app seek may take to land. A rewind on a weak stream can take many seconds (one
 * took 11 s); one that has not landed in a minute never will (its native seek failed quietly).
 */
export const APP_SEEK_LANDING_LIMIT_MS = 60_000;

/** Where the app itself last seeked (a resume-back rewind, Smart Skip), in which generation, and when. */
export interface AppSeekMarker {
  readonly gen: number;
  readonly positionMs: number;
  readonly atMs: number;
}

/**
 * Decides the app's last seek against a status. The status that lands within
 * `HELD_END_JUMP_MS` of its target is exempt (`appSeekMs`), and the marker goes with it, so a
 * later lock-screen or CarPlay seek to the same spot still counts as the listener's. Until it
 * lands it stays, for up to `APP_SEEK_LANDING_LIMIT_MS`: only a newer app seek (which replaces
 * it), a failed one (`seekPlayer` drops it), a new generation, or a jump elsewhere ends it
 * sooner. Such a jump is a seek from outside the app that took over, so this one never lands.
 */
export function consumeAppSeekForStatus(
  marker: AppSeekMarker | null,
  status: { generation: number; positionMs: number },
  nowMs: number,
  last: LastStatus | null
): { appSeekMs: number | null; next: AppSeekMarker | null } {
  if (!marker || marker.gen !== status.generation || nowMs - marker.atMs > APP_SEEK_LANDING_LIMIT_MS) {
    return { appSeekMs: null, next: null };
  }
  if (Math.abs(status.positionMs - marker.positionMs) <= HELD_END_JUMP_MS) {
    return { appSeekMs: marker.positionMs, next: null };
  }
  if (last !== null && jumped(status.positionMs, last, nowMs, null)) return { appSeekMs: null, next: null };
  return { appSeekMs: marker.positionMs, next: marker };
}

export interface HeldEnd {
  readonly episodeId: string;
  /**
   * The longest length known (the player's, the episode's, the one saved on this device), at
   * the mark or reported by a status since; 0 while none is, and then no position is held.
   */
  readonly endMs: number;
}

/** What the previous status of the same load said, and when. */
export interface LastStatus {
  positionMs: number;
  atMs: number;
}

/**
 * The position to save for `episodeId`. A held end is the longest length known, at the mark
 * or since (`durationMs`, the player's else the episode's): an error status reports no length,
 * and the position at the mark is never taken for the end. With no length known at all, the
 * player's position is saved.
 */
export function positionToSave(
  held: HeldEnd | null,
  episodeId: string,
  positionMs: number,
  durationMs: number
): number {
  if (held === null || held.episodeId !== episodeId) return positionMs;
  const endMs = Math.max(held.endMs, durationMs);
  return endMs > 0 ? endMs : positionMs;
}

/**
 * The hold after a status of its episode: released by a jump either way, a listener seek
 * outside the app. Forward, more than `HELD_END_JUMP_MS` past the farthest the player could
 * have played since the last status, at `AUDIO_MAX_SPEED` (statuses report the base rate, and
 * Smart Speed plays faster than it). Back, more than as much behind the last position: playback
 * never moves back, and a stall or a pause the app did not see stays put. A status that landed
 * where the app itself last seeked (`appSeekMs`: a resume-back rewind, Smart Skip) keeps it.
 * A kept hold takes a longer length the status reports, so a later error status (no length)
 * still saves the end; a status with no length never lowers it.
 */
export function heldEndAfterStatus(
  held: HeldEnd | null,
  status: { episodeId: string; positionMs: number; durationMs: number },
  last: LastStatus | null,
  nowMs: number,
  appSeekMs: number | null
): HeldEnd | null {
  if (held === null || held.episodeId !== status.episodeId) return held;
  if (last !== null && jumped(status.positionMs, last, nowMs, appSeekMs)) return null;
  return status.durationMs > held.endMs ? { ...held, endMs: status.durationMs } : held;
}

/**
 * A status more than `POSITION_JUMP_MS` behind the last one (or the app's last seek, which
 * moves that baseline), and not where the app itself last seeked: the listener rewound outside
 * the app (lock screen, CarPlay, headphones). Playback never moves back on its own.
 */
export function rewoundOutsideApp(positionMs: number, last: LastStatus | null, appSeekMs: number | null): boolean {
  if (last === null) return false;
  const atAppSeek = appSeekMs !== null && Math.abs(positionMs - appSeekMs) <= HELD_END_JUMP_MS;
  return last.positionMs - positionMs > POSITION_JUMP_MS && !atAppSeek;
}

function jumped(positionMs: number, last: LastStatus, nowMs: number, appSeekMs: number | null): boolean {
  const farthestMs = last.positionMs + Math.max(0, nowMs - last.atMs) * AUDIO_MAX_SPEED;
  const back = last.positionMs - positionMs > HELD_END_JUMP_MS;
  const ahead = positionMs - farthestMs > HELD_END_JUMP_MS;
  const atAppSeek = appSeekMs !== null && Math.abs(positionMs - appSeekMs) <= HELD_END_JUMP_MS;
  return (back || ahead) && !atAppSeek;
}

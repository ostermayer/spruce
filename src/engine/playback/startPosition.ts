/**
 * Pure start-position rules for playback.
 *
 * The mark-played threshold (for example 95%) keeps the listener's position, so "played" does
 * not mean "at the end". An episode restarts from 0 only when it was played to the end.
 * Skip Intro applies only to a fresh start and never jumps past the end of a short episode.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { Episode } from '../../models/types';

/** A played episode this close to its end counts as finished and restarts from 0. */
export const FINISHED_TAIL_MS = 10_000;
/** Skip Intro must leave at least this much audio, or it would start past the end. */
export const SKIP_INTRO_END_GUARD_MS = 5_000;

type ResumeFields = Pick<Episode, 'isPlayed' | 'positionMs' | 'durationMs'>;

export function resolveResumePositionMs(episode: ResumeFields): number {
  const position = Math.max(0, episode.positionMs);
  if (!episode.isPlayed) return position;
  if (episode.durationMs <= 0) return 0;
  return episode.durationMs - position <= FINISHED_TAIL_MS ? 0 : position;
}

export interface StartPosition {
  startMs: number;
  /** True when Skip Intro chose the start; it must be re-checked once the real duration loads. */
  skipIntroApplied: boolean;
}

function skipIntroFits(skipIntroMs: number, durationMs: number): boolean {
  return durationMs <= 0 || skipIntroMs < durationMs - SKIP_INTRO_END_GUARD_MS;
}

export function resolveStartPositionMs(params: {
  episode: ResumeFields;
  explicitStartMs?: number;
  skipIntroSeconds: number;
}): StartPosition {
  if (params.explicitStartMs !== undefined) {
    return { startMs: Math.max(0, params.explicitStartMs), skipIntroApplied: false };
  }
  const resumeMs = resolveResumePositionMs(params.episode);
  const skipIntroMs = Math.max(0, params.skipIntroSeconds) * 1000;
  if (resumeMs > 0 || skipIntroMs <= 0 || !skipIntroFits(skipIntroMs, params.episode.durationMs)) {
    return { startMs: resumeMs, skipIntroApplied: false };
  }
  return { startMs: skipIntroMs, skipIntroApplied: true };
}

/**
 * When Skip Intro was applied with an unknown duration, the real duration may show the
 * episode is shorter than the intro skip. Returns the corrected start (0) or null.
 */
export function correctSkipIntroStart(
  startMs: number,
  actualDurationMs: number
): number | null {
  if (actualDurationMs <= 0) return null;
  return skipIntroFits(startMs, actualDurationMs) ? null : 0;
}

/** A loaded position this close to the start counts as landed: streams seek to the nearest frame. */
export const START_SEEK_TOLERANCE_MS = 2_000;
/** Real playback this far in, still short of the start, means the native seek failed. */
export const START_SEEK_FAILED_PROGRESS_MS = 5_000;

/** A position the player has not reached yet (a resume point, a finished stream's end). */
export interface PendingStart {
  gen: number;
  startMs: number;
}

interface StartStatus {
  generation: number;
  isLoaded: boolean;
  isBuffering: boolean;
  isPlaying: boolean;
  positionMs: number;
  error?: string | null;
}

/**
 * True once the player has reached `startMs`. Until then it reports an early position (0
 * while it prepares, even while "playing" after a quick Pause and Play), and saving that
 * would erase the resume point. Only a loaded position says so: at or near the start, or
 * steady playback well past 0 that shows the seek failed (then real progress wins).
 */
export function hasStartSeekLanded(
  startMs: number,
  status: Omit<StartStatus, 'generation'>
): boolean {
  if (!hasRealPosition(status)) return false;
  if (status.positionMs >= startMs - START_SEEK_TOLERANCE_MS) return true;
  return status.isPlaying && !status.isBuffering && status.positionMs >= START_SEEK_FAILED_PROGRESS_MS;
}

/**
 * A player that is not loaded, or has failed, reports no real position: an expired archive
 * link reports 0 while it fails.
 */
function hasRealPosition(status: Pick<StartStatus, 'isLoaded' | 'error'>): boolean {
  return status.isLoaded && !status.error;
}

/** What a new load must protect: nothing when it starts at the beginning. */
export function pendingStartOf(gen: number, startMs: number): PendingStart | null {
  return startMs > 0 ? { gen, startMs } : null;
}

/**
 * The start to protect after a seek to `targetMs`. A seek on a loaded player with nothing
 * pending lands at once. Before the player has loaded, or while an earlier start has not
 * landed yet (its native seek may have failed), the target is the new start to protect.
 */
export function pendingStartAfterSeek(
  pending: PendingStart | null,
  gen: number,
  playerLoaded: boolean,
  targetMs: number
): PendingStart | null {
  if (playerLoaded && pending?.gen !== gen) return null;
  return pendingStartOf(gen, targetMs);
}

/**
 * The position a status stands for, and the start still pending after it. Until the player
 * reaches the start, every save and commit uses the start instead of the player's position.
 * A status with no real position (`hasRealPosition`) keeps `lastPositionMs`, so a failing
 * player never saves 0 over the listener's place.
 */
export function settleStartPosition(
  pending: PendingStart | null,
  status: StartStatus,
  lastPositionMs: number
): { positionMs: number; pending: PendingStart | null } {
  const own = pending?.gen === status.generation ? pending : null;
  if (own && !hasStartSeekLanded(own.startMs, status)) return { positionMs: own.startMs, pending };
  if (!hasRealPosition(status)) return { positionMs: lastPositionMs, pending };
  return { positionMs: status.positionMs, pending: own ? null : pending };
}

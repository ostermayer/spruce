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

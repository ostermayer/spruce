/**
 * Pure start-position rules for playback.
 *
 * The mark-played threshold (for example 95%) keeps the listener's position, so "played" does
 * not mean "at the end". An episode restarts from 0 only when it was played to the end.
 * Skip Intro applies only to a fresh start and never jumps past the end of a short episode.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { Episode } from '../../models/types';
import { PlayedMarkTrigger } from './playbackTransitions';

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

/**
 * Where a played mark leaves an episode. Only a completion (`finished`) saves the end at the
 * longest known duration (the player's, the feed's, or the position it reached, since a feed
 * can understate it), and moves the live position there, so a replay restarts from 0. A
 * threshold mark keeps the listener's position. A manual mark saves the feed's end but leaves
 * the player where it is, so a resume carries on from there.
 */
export function playedMarkPosition(params: {
  episode: Pick<Episode, 'positionMs' | 'durationMs'>;
  livePositionMs: number;
  liveDurationMs: number;
  preservePosition: boolean;
  trigger: PlayedMarkTrigger;
}): { positionMs: number; durationMs: number; movesLivePosition: boolean } {
  const { episode } = params;
  const finished = params.trigger === 'finished';
  const durationMs = finished
    ? Math.max(episode.durationMs, params.liveDurationMs, params.livePositionMs)
    : episode.durationMs;
  const positionMs = params.preservePosition
    ? Math.max(episode.positionMs, params.livePositionMs)
    : durationMs || episode.positionMs;
  return { positionMs, durationMs, movesLivePosition: finished };
}

/** The end and duration a completion saved for the live load (its episode and item), in ms. */
export interface SavedEndHold {
  episodeId: string;
  generation: number;
  positionMs: number;
  durationMs: number;
}

/**
 * A player status ends a saved-end hold when it plays (a resume) or comes from another load.
 * A paused status of that load, sent before the completion, may still arrive late: it leaves
 * the hold, and the live marker follows it, so a relative seek starts where the player is. So
 * does a playing status queued before Skip Outro's own pause landed (`selfPauseEcho`, round
 * 15): it says nothing new.
 */
export function holdAfterStatus(
  hold: SavedEndHold | null,
  status: { episodeId: string; generation: number; isPlaying: boolean; selfPauseEcho?: boolean }
): SavedEndHold | null {
  if (hold === null || (status.isPlaying && !status.selfPauseEcho)) return null;
  const sameLoad = hold.episodeId === status.episodeId && hold.generation === status.generation;
  return sameLoad ? hold : null;
}

/** Skip Outro needs at least this much audio before the outro, or it would cut in too soon. */
const SKIP_OUTRO_MIN_LEAD_MS = 5_000;

/**
 * Skip Outro's cue: the last `skipOutroSeconds` of a duration that is known and long enough.
 * With no known duration it never fires (round 18: a position is never taken for one).
 */
export function reachesSkipOutro(params: {
  positionMs: number;
  durationMs: number;
  skipOutroSeconds: number;
}): boolean {
  const outroMs = params.skipOutroSeconds * 1000;
  if (outroMs <= 0 || params.durationMs <= outroMs + SKIP_OUTRO_MIN_LEAD_MS) return false;
  return params.positionMs >= params.durationMs - outroMs;
}

/**
 * The hold when the native load is cleared and the live generation goes to 0 (a dropped or
 * failed load) while its episode is still the live one (round 14): it moves to generation 0
 * with it, so later writes of that episode (a background write) still keep the end. A hold of
 * another load or episode stays as it is.
 */
export function holdForClearedLoad(
  hold: SavedEndHold | null,
  live: { episodeId: string | null; generation: number }
): SavedEndHold | null {
  if (hold === null || hold.generation !== live.generation) return hold;
  return hold.episodeId === live.episodeId ? { ...hold, generation: 0 } : hold;
}

/**
 * What a write of an episode's position saves (round 13). While a completion's saved end holds
 * for that episode's live load, never less than that end and its duration, so a late paused
 * status or Skip Outro's earlier pause point never undoes it. Any other write goes as it is.
 * Never a position past its own duration (`flushedProgress`).
 */
export function progressForSave(
  hold: SavedEndHold | null,
  write: { episodeId: string; generation: number; positionMs: number; durationMs: number }
): { positionMs: number; durationMs: number } {
  const held =
    hold !== null && hold.episodeId === write.episodeId && hold.generation === write.generation;
  if (!held) return flushedProgress(write.positionMs, write.durationMs);
  const positionMs = Math.max(write.positionMs, hold.positionMs);
  return flushedProgress(positionMs, Math.max(write.durationMs, hold.durationMs));
}

/**
 * What a position flush writes: never a position past its own duration. A known duration that
 * falls short (the player's, under a longer saved end) grows to the position instead, so the
 * saved end stays where a completion put it. An unknown duration stays unknown.
 */
export function flushedProgress(
  positionMs: number,
  durationMs: number
): { positionMs: number; durationMs: number } {
  return { positionMs, durationMs: durationMs > 0 ? Math.max(durationMs, positionMs) : 0 };
}

/** The status tick and Mark Unplayed must agree, including the short-episode exception. */
export function reachesPlayedThreshold(positionMs: number, durationMs: number, percent: number): boolean {
  return durationMs > 15_000 && (positionMs / durationMs) * 100 >= percent;
}

/** Undefined means use the normal reset. A live item of unknown length keeps its place. */
export function keepOnUnmark(
  live: Pick<Episode, 'positionMs' | 'durationMs'> | undefined,
  knownDurationMs: number,
  percent: number,
  { skipOutroSeconds = 0, endHeld = false, advanceMs = 0, gpodder = false } = {}
) {
  if (!live || endHeld) return undefined;
  const save = flushedProgress(live.positionMs, live.durationMs > 0 ? live.durationMs : knownDurationMs);
  const { durationMs } = save;
  if (!durationMs) return save;
  // Allow one playing status interval, but save the actual point.
  const positionMs = save.positionMs + advanceMs;
  if (reachesPlayedThreshold(positionMs, durationMs, percent) ||
      durationMs - positionMs <= FINISHED_TAIL_MS ||
      reachesSkipOutro({ positionMs, durationMs, skipOutroSeconds })) return undefined;
  // gPodder peers infer played from whole seconds, even on short items. The lowest
  // threshold offered by Settings is 85%. A peer can choose it independently.
  if (gpodder && Math.round(positionMs / 1000) / Math.round(durationMs / 1000) >= Math.min(85, percent) / 100) {
    return undefined;
  }
  return save;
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

/** A start a load checks once the player knows the real duration. */
export interface StartCheck {
  startMs: number;
  /** Where the episode starts instead when `startMs` does not fit the real duration. */
  fallbackMs: number;
  /** Audio that must stay after the start: Skip Intro's guard; none for an explicit time. */
  endGuardMs: number;
}

/**
 * What a load checks once the real duration loads: Skip Intro chosen without a known duration,
 * or an explicit time (a shared link's, a note's), which could start past the end and finish
 * the episode at once. A feed's duration is only an estimate: a stream assembled per listener
 * (inserted ads) can be shorter, so an explicit time is checked against the measured one too.
 * Null when nothing is left to check.
 */
export function startCheckFor(params: {
  start: StartPosition;
  explicitStartMs?: number;
  episode: ResumeFields;
}): StartCheck | null {
  const { start, episode } = params;
  if (start.skipIntroApplied) {
    return { startMs: start.startMs, fallbackMs: 0, endGuardMs: SKIP_INTRO_END_GUARD_MS };
  }
  if (params.explicitStartMs === undefined || start.startMs <= 0) return null;
  return { startMs: start.startMs, fallbackMs: resolveResumePositionMs(episode), endGuardMs: 0 };
}

/**
 * The corrected start once the real duration is known, or null when the start fits. A time
 * past the end starts at the saved place instead, or at 0 when that does not fit either.
 */
export function correctLoadedStart(check: StartCheck, actualDurationMs: number): number | null {
  if (actualDurationMs <= 0) return null;
  const lastStartMs = actualDurationMs - check.endGuardMs;
  if (check.startMs < lastStartMs) return null;
  return check.fallbackMs < lastStartMs ? check.fallbackMs : 0;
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

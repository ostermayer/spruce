/**
 * Pure rules for Notes clip windows: when a clip end counts, when it stops playback, and when
 * a clip that stops at the episode end ends the episode too.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { FINISHED_TAIL_MS } from './startPosition';

/** A resumed clip keeps its end while playback is still inside the clip. */
export function resumeClipEndMs(clipEndMs: number | null, positionMs: number): number | null {
  return clipEndMs !== null && positionMs < clipEndMs ? clipEndMs : null;
}

export type ClipBoundaryStep = 'arm' | 'stop' | 'wait';

/**
 * A clip end arms once a status shows the player before it, so a status sent before the clip's
 * seek landed (from past the clip) cannot use it up. An armed clip stops playback at its end.
 */
export function clipBoundaryStep(params: {
  armed: boolean;
  clipEndMs: number;
  positionMs: number;
  isPlaying: boolean;
}): ClipBoundaryStep {
  if (params.positionMs < params.clipEndMs) return params.armed ? 'wait' : 'arm';
  return params.armed && params.isPlaying ? 'stop' : 'wait';
}

/** A clip that stops this close to the episode's end ends the episode too. */
export function clipEndsEpisode(clipEndMs: number, durationMs: number): boolean {
  return durationMs > 0 && durationMs - clipEndMs <= FINISHED_TAIL_MS;
}

/** How far past a clip stop a status may report and still be that stop's echo. */
export const CLIP_ECHO_TOLERANCE_MS = 2_000;

/** A player status: its item, the listener-action count when it came, and its position. */
export interface ClipStatusMark {
  generation: number;
  listenerAction: number;
  positionMs: number;
}

/** Where a clip stopped: its item, the listener-action count, and how far its echo reaches. */
export interface ClipStopMark {
  generation: number;
  listenerAction: number;
  echoUntilMs: number;
}

/**
 * The mark a clip stop leaves. Its echo reaches a short tolerance past the stop (the clip end,
 * or the status that crossed it, if later), and for a clip that ends the episode, the end
 * itself, where the player's own finish reports.
 */
export function clipStopMark(params: {
  generation: number;
  listenerAction: number;
  clipEndMs: number;
  durationMs: number;
  /** The position of the status that crossed the clip end. */
  reachedMs: number;
}): ClipStopMark {
  const { clipEndMs, durationMs } = params;
  const nearStop = Math.max(clipEndMs, params.reachedMs) + CLIP_ECHO_TOLERANCE_MS;
  const echoUntilMs = clipEndsEpisode(clipEndMs, durationMs)
    ? Math.max(nearStop, durationMs)
    : nearStop;
  return { generation: params.generation, listenerAction: params.listenerAction, echoUntilMs };
}

/**
 * A status from the item a clip stopped, with no listener action since and still near the
 * stop, only echoes that stop: a playing status queued from before the pause starts no Skip
 * Outro, and a finish (the clip ended with the episode) starts no completion. A status further
 * on means the item played on (a headset resume the app could not see): a finish there is real.
 */
export function echoesClipStop(clipStop: ClipStopMark | null, status: ClipStatusMark): boolean {
  return (
    clipStop !== null &&
    clipStop.generation === status.generation &&
    clipStop.listenerAction === status.listenerAction &&
    status.positionMs <= clipStop.echoUntilMs
  );
}

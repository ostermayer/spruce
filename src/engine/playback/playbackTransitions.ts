/**
 * Pure playback decisions shared by the store and the playback controller: clip ends across
 * pause/resume, pauses and resumes that come from the lock screen or CarPlay, Resume-Back,
 * stale loads, the sleep-timer fade under the volume leveler, the Smart Speed permission
 * prompt, and which mark-played triggers count as "listened" for paid Notes capture.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { DownloadStatus } from '../../models/types';

/** A pause shorter than this resumes in place; a longer one rewinds by Resume-Back. */
export const RESUME_BACK_MIN_PAUSE_MS = 5_000;
/** The fade and leveler never go fully silent, so the listener can tell playback is live. */
export const MIN_AUDIBLE_VOLUME = 0.05;

/** A resumed clip keeps its end while playback is still inside the clip. */
export function resumeClipEndMs(clipEndMs: number | null, positionMs: number): number | null {
  return clipEndMs !== null && positionMs < clipEndMs ? clipEndMs : null;
}

export interface StatusSample {
  isPlaying: boolean;
  isBuffering: boolean;
  isLoaded: boolean;
  didJustFinish: boolean;
}

export type ExternalTransition = 'external_pause' | 'external_resume' | 'none';

/**
 * Detects play/pause changes the app did not make itself (lock screen, CarPlay, headset,
 * interruptions). App-made changes update the store first, so the store already agrees.
 */
export function classifyExternalTransition(params: {
  previousStatusPlaying: boolean;
  status: StatusSample;
  storeIsPlaying: boolean;
}): ExternalTransition {
  const { previousStatusPlaying, status, storeIsPlaying } = params;
  if (!status.isLoaded || status.isBuffering || status.didJustFinish) return 'none';
  if (previousStatusPlaying && !status.isPlaying && storeIsPlaying) return 'external_pause';
  if (!previousStatusPlaying && status.isPlaying && !storeIsPlaying) return 'external_resume';
  return 'none';
}

export function resolveResumeBackTargetMs(params: {
  pausedAtMs: number | null;
  nowMs: number;
  positionMs: number;
  resumeBackSeconds: number;
}): number | null {
  const { pausedAtMs, nowMs, positionMs, resumeBackSeconds } = params;
  if (pausedAtMs === null || nowMs - pausedAtMs <= RESUME_BACK_MIN_PAUSE_MS) return null;
  if (resumeBackSeconds <= 0) return null;
  return Math.max(0, positionMs - resumeBackSeconds * 1000);
}

export type LoadOutcome = 'discard' | 'commit_paused' | 'commit_playing';

/**
 * A load that finished after the user paused (or started another request) still owns the
 * player. Committing it paused keeps the store and the player on the same episode.
 */
export function classifyLoadOutcome(params: {
  superseded: boolean;
  requestIsCurrent: boolean;
}): LoadOutcome {
  if (params.superseded) return 'discard';
  return params.requestIsCurrent ? 'commit_playing' : 'commit_paused';
}

export type LoadFailureOwner = 'newer_load' | 'paused' | 'current';

/**
 * Who cleans up after a failed load. A newer load owns the player. A Pause only bumps the
 * request counter, so the failed request must still clear its playback ownership; it just
 * does not raise an error alert.
 */
export function classifyLoadFailure(params: {
  requestId: number;
  lastLoadStartRequestId: number;
  currentRequestId: number;
}): LoadFailureOwner {
  if (params.requestId !== params.lastLoadStartRequestId) return 'newer_load';
  return params.requestId === params.currentRequestId ? 'current' : 'paused';
}

/** Volume with the voice leveler gain and the sleep-timer fade applied together. */
export function computeLeveledVolume(
  baseVolume: number,
  levelerGain: number,
  fadeFactor: number
): number {
  const fade = Math.min(1, Math.max(0, fadeFactor));
  return Math.min(1, Math.max(MIN_AUDIBLE_VOLUME, baseVolume * levelerGain * fade));
}

/** Android needs RECORD_AUDIO for Smart Speed; ask once, only while the app is on screen. */
export function shouldPromptForSmartSpeedPermission(state: {
  granted: boolean | null;
  alreadyPrompted: boolean;
  appIsActive: boolean;
}): boolean {
  return state.appIsActive && !state.alreadyPrompted && state.granted !== true;
}

export type PlayedMarkTrigger = 'manual' | 'threshold' | 'finished';

/** Only real listening (threshold or the end of the episode) may start paid Notes capture. */
export function isListenedForNotes(trigger: PlayedMarkTrigger): boolean {
  return trigger !== 'manual';
}

/** Mirrors the controller's choice between the local file and a remote stream. */
export function isLocalPlaybackSource(params: {
  downloadStatus: DownloadStatus;
  localFileExists: boolean;
  overrideMediaUrl?: string;
}): boolean {
  return (
    !params.overrideMediaUrl &&
    params.downloadStatus === 'downloaded' &&
    params.localFileExists
  );
}

/**
 * Pure guards for the playback controller's native audio work: which player events belong to
 * the loaded item, when expo-audio's sample tap should run, when Android Voice Boost follows a
 * video, and the volume the fallback voice leveler may set.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { MediaType } from '../../models/types';
import { MIN_AUDIBLE_VOLUME } from './playbackTransitions';

/**
 * After replace(), expo-audio can still deliver statuses built for the outgoing item. Call this
 * only until the new item's first loaded status is accepted. Until then a finish cannot belong to
 * the new item, and a "loaded" status while the player itself is not loaded is the old item's.
 * The live value must use the status payload's own meaning of "loaded" (Android reports an ended
 * item as loaded). It is read lazily: on Android it is a synchronous hop to the main thread.
 */
export function isStaleAudioStatus(
  status: { isLoaded: boolean; didJustFinish: boolean },
  readLiveLoaded: () => boolean
): boolean {
  return status.didJustFinish || (status.isLoaded && !readLiveLoaded());
}

/** Video buffering retains Play intent until a pause, error or completion. */
export function wantsPlayback(playback: {
  isPlaying: boolean;
  activeMediaType?: MediaType;
  isBuffering?: boolean;
}): boolean {
  return playback.isPlaying || (playback.activeMediaType === 'video' && playback.isBuffering === true);
}

export interface VideoEventGate {
  generation: number;
  /** Generation whose replaceAsync resolved. */
  sourceGeneration: number;
  /** Generation current when the player reported its new item (sourceChange). */
  swapGeneration: number;
  /** iOS resolves replaceAsync before AVPlayer swaps the item in, so it also waits for the swap. */
  waitsForItemSwap: boolean;
}

function decodeUriSafely(uri: string): string {
  try {
    // Native URL serializers can normalize scheme and host. Paths and query values
    // remain case-sensitive, including signed URLs.
    return decodeURI(uri)
      .replace(/^file:\/+?(?:private\/)?(?=var\/)/i, 'file:///')
      .replace(/^https?:\/\/[^/?#]+/i, (origin) => {
        const lower = origin.toLowerCase();
        return lower.replace(lower.startsWith('https:') ? /:443$/ : /:80$/, '');
      });
  } catch {
    return uri;
  }
}

/**
 * expo-video's sourceChange names the item it swapped in. Its uri can differ from the one passed
 * in by percent-encoding only, so both sides are compared decoded.
 */
export function isSameVideoSource(expectedUri: string | null, reported: unknown): boolean {
  if (!expectedUri) return false;
  const uri =
    typeof reported === 'string'
      ? reported
      : typeof reported === 'object' && reported !== null
        ? (reported as { uri?: unknown }).uri
        : undefined;
  return typeof uri === 'string' && decodeUriSafely(uri) === decodeUriSafely(expectedUri);
}

/** Video events count only once the current load's item is really in the player. */
export function acceptVideoEvent(gate: VideoEventGate): boolean {
  return (
    gate.sourceGeneration === gate.generation &&
    (!gate.waitsForItemSwap || gate.swapGeneration === gate.generation)
  );
}

export interface NativeSamplingInput {
  platform: string;
  backend: MediaType;
  hasActiveEpisode: boolean;
  isLoaded: boolean;
  isPlaying: boolean;
  smartSpeed: boolean;
  voiceBoost: boolean;
  nativeVoiceBoostSupported: boolean;
}

/** Smart Speed always needs samples; Voice Boost needs them on iOS (it runs in the tap) or when JS levels. */
export function needsNativeAudioTap(input: NativeSamplingInput): boolean {
  return (
    input.smartSpeed ||
    (input.voiceBoost && (input.platform === 'ios' || !input.nativeVoiceBoostSupported))
  );
}

/**
 * iOS: the tap carries native Voice Boost, and rebuilding it resets the AGC, so it stays on for the
 * whole audio item, paused or loading (expo-audio installs it once the item is ready).
 * Android: the Visualizer only feeds Smart Speed and the fallback leveler, so it runs only while
 * a loaded item plays.
 */
export function computeSamplingWanted(input: NativeSamplingInput): boolean {
  if (input.backend !== 'audio' || !input.hasActiveEpisode || !needsNativeAudioTap(input)) {
    return false;
  }
  return input.platform === 'ios' || (input.isLoaded && input.isPlaying);
}

/** Android Voice Boost effects follow the video: off when it pauses remotely, ends, or fails. */
export function videoVoiceBoostActive(input: {
  voiceBoostEnabled: boolean;
  isPlaying: boolean;
  finished: boolean;
  failed: boolean;
}): boolean {
  return input.voiceBoostEnabled && input.isPlaying && !input.finished && !input.failed;
}

export const AUDIO_UPDATE_INTERVAL_MS = 500;
export const VIDEO_ACTIVE_TIME_UPDATE_INTERVAL_SEC = 0.5;
export const VIDEO_BACKGROUND_TIME_UPDATE_INTERVAL_SEC = 1.0;
export const PAUSE_IDLE_DEACTIVATE_MS = 120_000;
export const FINISH_IDLE_DEACTIVATE_MS = 3_000;

export interface NativeSmartSpeedSamplingInput {
  backend: MediaType;
  hasActiveEpisode: boolean;
  isPlaying: boolean;
  smartSpeedEnabled: boolean;
}

/**
 * iOS `PineSmartSpeedMeter` polls the patched tap at 20 Hz via a DispatchSourceTimer.
 * Run it only when Smart Speed is enabled and the audio backend is actively playing, so
 * paused, idle, finished, errored, or video states produce zero timer wakeups.
 */
export function computeNativeSmartSpeedSamplingWanted(
  input: NativeSmartSpeedSamplingInput
): boolean {
  return (
    input.smartSpeedEnabled &&
    input.backend === 'audio' &&
    input.hasActiveEpisode &&
    input.isPlaying
  );
}

export interface VideoTimeUpdateIntervalInput {
  backend: MediaType;
  hasActiveEpisode: boolean;
  isPlaying: boolean;
  inBackground: boolean;
}

/**
 * `expo-video` on Android runs an unconditional Handler timer whenever `timeUpdateEventInterval > 0`.
 * Stop it (`0`) whenever video is paused, stopped, or inactive; while actively playing, run at
 * `0.5s` in the foreground and throttle to `1.0s` in background/PiP so sleep timer, Smart Skip,
 * skip-outro, mark-played, and 12s SQLite persistence keep working while React UI renders pause.
 */
export function computeVideoTimeUpdateInterval(
  input: VideoTimeUpdateIntervalInput
): number {
  if (
    input.backend !== 'video' ||
    !input.hasActiveEpisode ||
    !input.isPlaying
  ) {
    return 0;
  }
  return input.inBackground
    ? VIDEO_BACKGROUND_TIME_UPDATE_INTERVAL_SEC
    : VIDEO_ACTIVE_TIME_UPDATE_INTERVAL_SEC;
}

export interface IdleSessionDeactivatorOptions {
  canDeactivate: () => boolean;
  deactivate: () => void;
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
}

export interface IdleSessionDeactivator {
  /** Arms deactivation after `delayMs`; keeps an already-armed earlier deadline intact. */
  schedule: (delayMs: number) => void;
  /** Cancels any pending idle deactivation timer (e.g. on play or loadAndPlay). */
  cancel: () => void;
  /** Cancels any pending timer and immediately deactivates if `canDeactivate()` holds. */
  deactivateNow: () => void;
  /** True while an idle deactivation timer is armed. */
  isScheduled: () => boolean;
}

/**
 * Manages delayed audio-session deactivation after pause/finish so brief pauses preserve
 * instant AirPods/Lock Screen resume while extended pauses and stops let the OS sleep.
 */
export function createIdleSessionDeactivator(
  options: IdleSessionDeactivatorOptions
): IdleSessionDeactivator {
  const scheduleFn = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const cancelFn = options.clearTimer ?? ((handle) => clearTimeout(handle));
  const nowFn = options.now ?? (() => Date.now());

  let timer: ReturnType<typeof setTimeout> | null = null;
  let deadlineMs: number | null = null;

  const cancel = (): void => {
    if (timer !== null) {
      cancelFn(timer);
      timer = null;
    }
    deadlineMs = null;
  };

  const schedule = (delayMs: number): void => {
    const safeDelay = Math.max(0, delayMs);
    const nextDeadline = nowFn() + safeDelay;
    if (timer !== null && deadlineMs !== null && deadlineMs <= nextDeadline) {
      return;
    }
    cancel();
    deadlineMs = nextDeadline;
    timer = scheduleFn(() => {
      timer = null;
      deadlineMs = null;
      if (options.canDeactivate()) {
        options.deactivate();
      }
    }, safeDelay);
  };

  const deactivateNow = (): void => {
    cancel();
    if (options.canDeactivate()) {
      options.deactivate();
    }
  };

  return {
    schedule,
    cancel,
    deactivateNow,
    isScheduled: () => timer !== null,
  };
}

/**
 * Volume for the fallback leveler and the sleep-timer fade: a muted player stays muted, the
 * result never exceeds 1, and it never drops below the audible floor or the user's own lower volume.
 */
export function fallbackLevelerVolume(
  baseVolume: number,
  levelerGain: number,
  fadeFactor: number
): number {
  if (!(baseVolume > 0)) return 0;
  const fade = Math.min(1, Math.max(0, fadeFactor));
  const floor = Math.min(MIN_AUDIBLE_VOLUME, baseVolume);
  return Math.min(1, Math.max(floor, baseVolume * levelerGain * fade));
}

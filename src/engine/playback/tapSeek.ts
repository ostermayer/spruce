/**
 * Pure YouTube-style cumulative escalating tap-to-seek state machine for the
 * full-screen player stage.
 *
 * Consecutive taps on the same side within `TAP_SEEK_COMBO_WINDOW_MS` accumulate
 * from the anchor position recorded on tap 1 and escalate the jump increment:
 *   Tap 1:  +10s  (total 10s)
 *   Tap 2:  +20s  (total 30s)
 *   Tap 3:  +30s  (total 1m)
 *   Tap 4:  +60s  (total 2m)
 *   Tap 5:  +60s  (total 3m)
 *   Tap 6+: +120s per tap (total 5m, 7m, 9m, ...)
 *
 * Zero React Native / Expo imports so every rule stays 100% unit-testable in Node.
 */

export const TAP_SEEK_COMBO_WINDOW_MS = 950;

export const TAP_SEEK_STEP_SCHEDULE_SECONDS: readonly number[] = [10, 20, 30, 60, 60];
export const TAP_SEEK_LATE_STEP_SECONDS = 120;

const SCHEDULE_TOTAL_SECONDS = TAP_SEEK_STEP_SCHEDULE_SECONDS.reduce((sum, s) => sum + s, 0);

export type TapSeekDirection = 'left' | 'right';

export interface TapSeekInput {
  direction: TapSeekDirection;
  nowMs: number;
  currentPosMs: number;
  /** Known episode duration in ms, or 0 / undefined when unknown. */
  durationMs?: number;
  /** Override combo timeout window in ms (defaults to TAP_SEEK_COMBO_WINDOW_MS). */
  comboWindowMs?: number;
  /** Episode identifier used to reset the combo cleanly across auto-advance transitions. */
  episodeId?: string;
}

export interface TapSeekState {
  direction: TapSeekDirection;
  tapCount: number;
  /** Episode identifier this combo belongs to, when provided. */
  episodeId?: string;
  /** Playback position recorded on tap 1 of this combo (ms). */
  anchorPosMs: number;
  /** Timestamp of the latest tap in this combo (ms). */
  lastTapAtMs: number;
  /** Requested escalation step added by the latest tap (seconds). */
  stepSeconds: number;
  /** Requested cumulative skip from anchorPosMs before clamping (seconds). */
  requestedCumulativeSeconds: number;
  /** Clamped seek destination (ms). */
  targetPosMs: number;
  /** Actual signed delta applied from anchorPosMs (ms): targetPosMs - anchorPosMs. */
  actualDeltaMs: number;
  /** Non-negative magnitude of actualDeltaMs rounded to whole seconds. */
  actualDeltaSeconds: number;
  /** Non-negative magnitude added by this specific tap rounded to whole seconds. */
  actualStepSeconds: number;
  /** True when targetPosMs reached 0 or durationMs. */
  hitBoundary: boolean;
  /** True when the requested jump exceeded 0 or durationMs and had to be clamped. */
  wasClamped: boolean;
}

export interface TapSeekOverlayCopy {
  primary: string;
  hint: string | null;
}

/**
 * Returns the escalation jump size (in seconds) added by the Nth consecutive tap
 * (1-indexed).
 */
export function tapSeekStepSeconds(tapCount: number): number {
  if (!Number.isFinite(tapCount) || tapCount < 1) return 0;
  const n = Math.floor(tapCount);
  if (n <= TAP_SEEK_STEP_SCHEDULE_SECONDS.length) {
    return TAP_SEEK_STEP_SCHEDULE_SECONDS[n - 1];
  }
  return TAP_SEEK_LATE_STEP_SECONDS;
}

/**
 * Returns the cumulative requested jump (in seconds) after N consecutive taps
 * on the same side (1-indexed).
 */
export function tapSeekCumulativeSeconds(tapCount: number): number {
  if (!Number.isFinite(tapCount) || tapCount < 1) return 0;
  const n = Math.floor(tapCount);
  if (n <= TAP_SEEK_STEP_SCHEDULE_SECONDS.length) {
    let total = 0;
    for (let i = 0; i < n; i += 1) {
      total += TAP_SEEK_STEP_SCHEDULE_SECONDS[i];
    }
    return total;
  }
  return (
    SCHEDULE_TOTAL_SECONDS +
    (n - TAP_SEEK_STEP_SCHEDULE_SECONDS.length) * TAP_SEEK_LATE_STEP_SECONDS
  );
}

/**
 * Returns true if the combo has expired (or is absent / has invalid timestamps).
 * A tap arriving at exact `comboWindowMs` after `lastTapAtMs` still extends the combo.
 */
export function isTapSeekExpired(
  state: TapSeekState | null,
  nowMs: number,
  comboWindowMs = TAP_SEEK_COMBO_WINDOW_MS
): boolean {
  if (!state) return true;
  if (!Number.isFinite(nowMs) || !Number.isFinite(state.lastTapAtMs)) return true;
  const safeWindow =
    Number.isFinite(comboWindowMs) && comboWindowMs > 0
      ? comboWindowMs
      : TAP_SEEK_COMBO_WINDOW_MS;
  const elapsed = nowMs - state.lastTapAtMs;
  return elapsed < 0 || elapsed > safeWindow;
}

/**
 * Advances the tap-seek state machine for a new left/right tap.
 *
 * - Same side within the combo window: keeps `anchorPosMs` from tap 1, increments
 *   `tapCount`, escalates cumulative skip, and computes the clamped `targetPosMs`.
 * - First tap, expired combo, or switched side: starts a fresh tap-1 combo anchored
 *   at `currentPosMs`.
 */
export function registerTapSeek(
  prev: TapSeekState | null,
  input: TapSeekInput
): TapSeekState {
  const safeNowMs = Number.isFinite(input.nowMs) ? input.nowMs : 0;
  const safeDurationMs =
    typeof input.durationMs === 'number' &&
    Number.isFinite(input.durationMs) &&
    input.durationMs > 0
      ? Math.round(input.durationMs)
      : 0;
  const rawCurrentMs = Number.isFinite(input.currentPosMs)
    ? Math.max(0, Math.round(input.currentPosMs))
    : 0;
  const safeCurrentPosMs =
    safeDurationMs > 0 ? Math.min(safeDurationMs, rawCurrentMs) : rawCurrentMs;

  const sameEpisode =
    !prev?.episodeId || !input.episodeId || prev.episodeId === input.episodeId;
  const isContinuing =
    prev !== null &&
    sameEpisode &&
    prev.direction === input.direction &&
    !isTapSeekExpired(prev, safeNowMs, input.comboWindowMs);

  const anchorPosMs = isContinuing ? prev.anchorPosMs : safeCurrentPosMs;
  const prevTargetPosMs = isContinuing ? prev.targetPosMs : anchorPosMs;
  const tapCount = isContinuing ? prev.tapCount + 1 : 1;

  const stepSeconds = tapSeekStepSeconds(tapCount);
  const requestedCumulativeSeconds = tapSeekCumulativeSeconds(tapCount);
  const sign = input.direction === 'right' ? 1 : -1;
  const rawTargetMs = anchorPosMs + sign * requestedCumulativeSeconds * 1000;

  let targetPosMs = Math.round(rawTargetMs);
  let hitBoundary = false;
  let wasClamped = false;

  if (rawTargetMs <= 0) {
    targetPosMs = 0;
    hitBoundary = true;
    wasClamped = rawTargetMs < 0;
  } else if (safeDurationMs > 0 && rawTargetMs >= safeDurationMs) {
    targetPosMs = safeDurationMs;
    hitBoundary = true;
    wasClamped = rawTargetMs > safeDurationMs;
  }

  const actualDeltaMs = targetPosMs - anchorPosMs;
  const actualDeltaSeconds = Math.round(Math.abs(actualDeltaMs) / 1000);
  const actualStepSeconds = Math.round(Math.abs(targetPosMs - prevTargetPosMs) / 1000);

  return {
    direction: input.direction,
    tapCount,
    ...(input.episodeId ? { episodeId: input.episodeId } : {}),
    anchorPosMs,
    lastTapAtMs: safeNowMs,
    stepSeconds,
    requestedCumulativeSeconds,
    targetPosMs,
    actualDeltaMs,
    actualDeltaSeconds,
    actualStepSeconds,
    hitBoundary,
    wasClamped,
  };
}

/**
 * Formats a non-negative skip magnitude in seconds for the YouTube-style overlay:
 *   10  -> "10s"
 *   30  -> "30s"
 *   60  -> "1m"
 *   90  -> "1m 30s"
 *   120 -> "2m"
 *   300 -> "5m"
 *   3600 -> "1h"
 *   3660 -> "1h 1m"
 */
export function formatTapSeekDuration(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.round(seconds)) : 0;
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    const parts = [`${hours}h`];
    if (mins > 0) parts.push(`${mins}m`);
    if (secs > 0) parts.push(`${secs}s`);
    return parts.join(' ');
  }
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/**
 * Produces the directional primary label (e.g. "« 30s", "1m »", "« Start") and
 * optional secondary escalation / boundary hint for the stage overlay.
 */
export function formatTapSeekOverlay(state: TapSeekState): TapSeekOverlayCopy {
  if (state.actualDeltaSeconds === 0 && state.hitBoundary) {
    return {
      primary: state.direction === 'left' ? '« Start' : 'End »',
      hint: null,
    };
  }

  const duration = formatTapSeekDuration(state.actualDeltaSeconds);
  const primary = state.direction === 'left' ? `« ${duration}` : `${duration} »`;

  if (state.wasClamped) {
    return {
      primary,
      hint: state.direction === 'left' ? 'At start' : 'At end',
    };
  }

  if (state.tapCount >= 2) {
    const sign = state.direction === 'left' ? '-' : '+';
    return {
      primary,
      hint: `${sign}${formatTapSeekDuration(state.stepSeconds)} · ${state.tapCount}×`,
    };
  }

  return { primary, hint: null };
}

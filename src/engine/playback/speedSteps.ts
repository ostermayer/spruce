/**
 * Playback speed rules shared across the player, global Settings, and per-podcast Settings.
 *
 * Audio supports 0.5x–2.0x natively; video supports 0.5x–3.0x. Every step uses integer
 * twentieths (`Math.round(speed * 20) / 20`) so stepping never introduces float noise.
 */

export type SpeedMediaKind = 'audio' | 'video';

export const SPEED_STEP = 0.05;
const STEPS_PER_UNIT = 20;

export const SPEED_LIMITS: Record<SpeedMediaKind, { readonly min: number; readonly max: number }> = {
  audio: { min: 0.5, max: 2 },
  video: { min: 0.5, max: 3 },
};

export const AUDIO_SPEED_PRESETS: readonly number[] = [0.8, 1.0, 1.2, 1.5, 1.8, 2.0];
export const VIDEO_SPEED_PRESETS: readonly number[] = [0.8, 1.0, 1.2, 1.5, 1.8, 2.0, 2.5, 3.0];

export function speedPresetsFor(media: SpeedMediaKind): readonly number[] {
  return media === 'video' ? VIDEO_SPEED_PRESETS : AUDIO_SPEED_PRESETS;
}

/** Rounds to the nearest 0.05x step and clamps to the media type's bounds. */
export function clampSpeed(speed: number, media: SpeedMediaKind): number {
  const limits = SPEED_LIMITS[media];
  const safe = Number.isFinite(speed) ? speed : 1;
  const snapped = Math.round(safe * STEPS_PER_UNIT) / STEPS_PER_UNIT;
  if (snapped < limits.min) return limits.min;
  if (snapped > limits.max) return limits.max;
  return snapped;
}

/** Steps up or down by one exact 0.05x increment within the media type's bounds. */
export function stepSpeed(speed: number, direction: 1 | -1, media: SpeedMediaKind): number {
  const limits = SPEED_LIMITS[media];
  const clamped = clampSpeed(speed, media);
  const nextUnits = Math.round(clamped * STEPS_PER_UNIT) + direction;
  const minUnits = Math.round(limits.min * STEPS_PER_UNIT);
  const maxUnits = Math.round(limits.max * STEPS_PER_UNIT);
  const boundedUnits = Math.max(minUnits, Math.min(maxUnits, nextUnits));
  return boundedUnits / STEPS_PER_UNIT;
}

/** Formats a speed without trailing zeros: "1x", "1.05x", "1.5x". */
export function formatSpeedLabel(speed: number): string {
  const safe = Number.isFinite(speed) ? speed : 1;
  const snapped = Math.round(safe * STEPS_PER_UNIT) / STEPS_PER_UNIT;
  return `${Number(snapped.toFixed(2))}x`;
}

/** Formats the supported speed range for a media type from `SPEED_LIMITS`: "0.5x–2x" or "0.5x–3x". */
export function formatSpeedRange(media: SpeedMediaKind): string {
  const limits = SPEED_LIMITS[media];
  return `${formatSpeedLabel(limits.min)}–${formatSpeedLabel(limits.max)}`;
}

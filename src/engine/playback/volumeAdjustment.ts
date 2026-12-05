/**
 * The Volume Adjustment steps the player can really apply. Native output cannot go above
 * 1.0, so steps above 0 would do nothing; the slider offers only these.
 * Zero React Native / Expo imports so the range stays unit-testable in Node.
 */

export const VOLUME_ADJUSTMENT_MIN = -3;
export const VOLUME_ADJUSTMENT_MAX = 0;

export function clampVolumeAdjustment(adjustment: number): number {
  const rounded = Math.round(adjustment) || 0;
  return Math.max(VOLUME_ADJUSTMENT_MIN, Math.min(VOLUME_ADJUSTMENT_MAX, rounded));
}

export function formatVolumeAdjustment(adjustment: number): string {
  return String(clampVolumeAdjustment(adjustment));
}

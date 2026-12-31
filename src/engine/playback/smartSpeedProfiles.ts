/**
 * Smart Speed presets (pure, no Expo imports): the threshold limits, hold, cooldown and boost
 * of each level, the boosted rate they give, and the check that a stored level is known.
 */

import { AUDIO_MAX_SPEED, AUDIO_MIN_SPEED, SmartSpeedLevel } from '../../models/types';
import { ThresholdLimits } from './silenceThreshold';

export interface SmartSpeedProfile extends ThresholdLimits {
  /** Silence must last this long before the rate goes up; shorter pauses are rhythm. */
  minSilenceHoldMs: number;
  /** After a wake, wait this long before watching for silence again. */
  wakeCooldownMs: number;
  boostMultiplier: number;
  maxBoostRate: number;
}

/** A boost this small or smaller is not worth a rate change. */
export const SMART_SPEED_MIN_BOOST_STEP = 0.05;

export const SMART_SPEED_PROFILES: Record<SmartSpeedLevel, SmartSpeedProfile> = {
  gentle: {
    enterDb: -45,
    floorMarginDb: 6,
    speechMarginDb: 22,
    minSilenceHoldMs: 450, // Longer than the 150-350 ms pauses and breaths between words
    wakeCooldownMs: 450,
    boostMultiplier: 1.6,
    maxBoostRate: AUDIO_MAX_SPEED,
  },
  balanced: {
    enterDb: -43,
    floorMarginDb: 8,
    speechMarginDb: 20,
    minSilenceHoldMs: 380,
    wakeCooldownMs: 340,
    boostMultiplier: 1.8,
    maxBoostRate: AUDIO_MAX_SPEED,
  },
  strong: {
    enterDb: -41,
    floorMarginDb: 10,
    speechMarginDb: 18,
    minSilenceHoldMs: 300,
    wakeCooldownMs: 240,
    boostMultiplier: 2.0,
    maxBoostRate: AUDIO_MAX_SPEED,
  },
};

// Gentle-profile constants kept for older imports. SILENCE_ENTER_RMS is the Gentle ceiling.
export const SILENCE_ENTER_RMS = Math.pow(10, SMART_SPEED_PROFILES.gentle.enterDb / 20);
export const MIN_SILENCE_HOLD_MS = SMART_SPEED_PROFILES.gentle.minSilenceHoldMs;
export const WAKE_COOLDOWN_MS = SMART_SPEED_PROFILES.gentle.wakeCooldownMs;

/**
 * A known level, or Gentle for anything else. Only own keys count: a restored or synced value
 * such as "constructor" would otherwise reach `Object.prototype` and give a NaN threshold.
 */
export function normalizeSmartSpeedLevel(level: unknown): SmartSpeedLevel {
  const isKnown =
    typeof level === 'string' &&
    Object.prototype.hasOwnProperty.call(SMART_SPEED_PROFILES, level);
  return isKnown ? (level as SmartSpeedLevel) : 'gentle';
}

export function smartSpeedProfile(level: unknown): SmartSpeedProfile {
  return SMART_SPEED_PROFILES[normalizeSmartSpeedLevel(level)];
}

export function computeTrimBoostRate(
  baseRate: number,
  level: SmartSpeedLevel = 'gentle'
): number {
  const profile = smartSpeedProfile(level);
  const safeBase = Math.min(AUDIO_MAX_SPEED, Math.max(AUDIO_MIN_SPEED, baseRate || 1.0));
  const target = Math.round(safeBase * profile.boostMultiplier * 20) / 20;
  return Math.min(profile.maxBoostRate, Math.max(safeBase, target));
}

/** True when `baseRate` is already too close to `maxBoostRate` for Smart Speed to boost pauses. */
export function isSmartSpeedRateCapped(
  baseRate: number,
  level: SmartSpeedLevel = 'gentle'
): boolean {
  const safeBase = Math.min(AUDIO_MAX_SPEED, Math.max(AUDIO_MIN_SPEED, baseRate || 1.0));
  return computeTrimBoostRate(safeBase, level) <= safeBase + SMART_SPEED_MIN_BOOST_STEP;
}

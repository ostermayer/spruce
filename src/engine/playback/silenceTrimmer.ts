/**
 * Overcast-inspired Real-Time Dead-Air / Silence Trimming ("Smart Speed") DSP State Machine.
 *
 * Consumes real-time normalized float PCM sample buffers (`[-1.0, 1.0]`) from Expo SDK 58
 * `expo-audio`'s native `MTAudioProcessingTap` (`audioSampleUpdate`).
 *
 * Engineered to NEVER clip voices or cause AVPlayer choppiness:
 *  - Evaluates ALL audio channels (`max` RMS across stereo L/R so panned guests are never cut)
 *    and ignores empty/zero-frame callbacks cleanly (`computePcmRms` returns `null` when empty).
 *  - Uses conservative dBFS silence thresholds (`-45 dBFS` enter on Gentle) + wide `+6 dB`
 *    speech-wake hysteresis (`-39 dBFS` wake) so quiet speakers & soft consonants stay 100% intact.
 *  - Gentle adaptive room-noise floor tracker (strictly capped at `-42 dBFS`) prevents background
 *    air-conditioning hum from ever raising the silence cutoff into human speech.
 *  - Genuine dead-air onset delay (`>= 550 ms` on Gentle) preserves natural `150–350 ms` inter-word
 *    breathing pauses.
 *  - Instant 1-frame speech wake (`0 ms` lag) + `650 ms` post-wake dwell cooldown so AVPlayer
 *    never chatters or spams `setPlaybackRate(...)`.
 *  - Gentle 2-state rate boost (`baseRate` <-> `min(2.0, baseRate * 1.45)`) with ZERO `seekTo`
 *    micro-skips (eliminating jarring mid-sentence jumps).
 */

import { AUDIO_MAX_SPEED, AUDIO_MIN_SPEED, SmartSpeedLevel } from '../../models/types';

export interface SilenceSampleDecision {
  /** Playback rate to apply right now, or null if unchanged */
  nextRate: number | null;
  /** Always 0 — we never seek-jump mid-playback (prevents AVPlayer stutter/voice skips) */
  seekForwardSec: number;
  /** Whether we are currently trimming dead air */
  isTrimming: boolean;
  /** Incremental listening time saved by this frame (ms) */
  savedDeltaMs: number;
}

export interface SmartSpeedProfile {
  enterDb: number;
  hysteresisDb: number;
  maxAdaptiveEnterDb: number;
  minSilenceHoldMs: number;
  wakeCooldownMs: number;
  boostMultiplier: number;
  maxBoostRate: number;
}

export const SMART_SPEED_PROFILES: Record<SmartSpeedLevel, SmartSpeedProfile> = {
  gentle: {
    enterDb: -45, // ~0.00562 RMS: quiet voices at -36 dBFS are NEVER treated as silence
    hysteresisDb: 6, // Wake immediately above -39 dBFS
    maxAdaptiveEnterDb: -42,
    minSilenceHoldMs: 550, // Normal 150-350ms inter-word pauses stay completely untouched
    wakeCooldownMs: 650, // Prevents AVPlayer rate chatter between words
    boostMultiplier: 1.45, // Smooth 1.0x -> 1.45x dead-air acceleration
    maxBoostRate: AUDIO_MAX_SPEED,
  },
  balanced: {
    enterDb: -43,
    hysteresisDb: 6,
    maxAdaptiveEnterDb: -40,
    minSilenceHoldMs: 450,
    wakeCooldownMs: 500,
    boostMultiplier: 1.6,
    maxBoostRate: AUDIO_MAX_SPEED,
  },
  strong: {
    enterDb: -41,
    hysteresisDb: 6,
    maxAdaptiveEnterDb: -38,
    minSilenceHoldMs: 360,
    wakeCooldownMs: 400,
    boostMultiplier: 1.75,
    maxBoostRate: AUDIO_MAX_SPEED,
  },
};

// Backwards-compatible exported linear constants corresponding to default Gentle profile
export const SILENCE_ENTER_RMS = Math.pow(10, SMART_SPEED_PROFILES.gentle.enterDb / 20);
export const SPEECH_EXIT_RMS = Math.pow(
  10,
  (SMART_SPEED_PROFILES.gentle.enterDb + SMART_SPEED_PROFILES.gentle.hysteresisDb) / 20
);
export const MIN_SILENCE_HOLD_MS = SMART_SPEED_PROFILES.gentle.minSilenceHoldMs;
export const WAKE_COOLDOWN_MS = SMART_SPEED_PROFILES.gentle.wakeCooldownMs;

export function rmsToDbfs(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 1e-6) return -120;
  return 20 * Math.log10(rms);
}

/**
 * Computes fast strided RMS across ALL PCM channels (`[-1.0, 1.0]`), returning the
 * maximum channel RMS so panned stereo speakers are never mistaken for silence.
 * Returns `null` if the callback contains zero valid audio samples (so empty frames
 * during buffering/seeks never falsely trigger dead-air speedup).
 */
export function computePcmRms(channels: Array<{ frames: number[] }>): number | null {
  if (!channels || channels.length === 0) return null;

  let maxChannelRms = -1;
  for (let c = 0; c < channels.length; c++) {
    const frames = channels[c]?.frames;
    if (!frames || frames.length === 0) continue;

    // Stride by 4 for O(256) work per 1024-sample buffer — negligible CPU impact
    const stride = frames.length > 256 ? 4 : 1;
    let sumSq = 0;
    let count = 0;
    for (let i = 0; i < frames.length; i += stride) {
      const v = frames[i];
      if (Number.isFinite(v)) {
        sumSq += v * v;
        count++;
      }
    }
    if (count > 0) {
      const rms = Math.sqrt(sumSq / count);
      if (rms > maxChannelRms) maxChannelRms = rms;
    }
  }

  return maxChannelRms >= 0 ? maxChannelRms : null;
}

export function computeTrimBoostRate(
  baseRate: number,
  level: SmartSpeedLevel = 'gentle'
): number {
  const profile = SMART_SPEED_PROFILES[level] ?? SMART_SPEED_PROFILES.gentle;
  const safeBase = Math.min(AUDIO_MAX_SPEED, Math.max(AUDIO_MIN_SPEED, baseRate || 1.0));
  const target = Math.round(safeBase * profile.boostMultiplier * 20) / 20;
  return Math.min(profile.maxBoostRate, Math.max(safeBase, target));
}

export class SilenceTrimmer {
  private enabled = false;
  private level: SmartSpeedLevel = 'gentle';
  private baseRate = 1.0;
  private appliedRate = 1.0;
  private isTrimming = false;
  private silenceStartMs: number | null = null;
  private lastSampleAtMs: number | null = null;
  private lastWakeAtMs = -Infinity;
  private adaptiveNoiseFloorDb = -60;

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.reset();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setLevel(level: SmartSpeedLevel): void {
    if (SMART_SPEED_PROFILES[level]) {
      this.level = level;
    }
  }

  getLevel(): SmartSpeedLevel {
    return this.level;
  }

  getIsTrimming(): boolean {
    return this.isTrimming;
  }

  setBaseRate(rate: number): void {
    const clamped = Math.min(AUDIO_MAX_SPEED, Math.max(AUDIO_MIN_SPEED, rate || 1.0));
    this.baseRate = clamped;
    if (!this.isTrimming) {
      this.appliedRate = clamped;
    }
  }

  getBaseRate(): number {
    return this.baseRate;
  }

  reset(): { restoreRate: number | null } {
    const needsRestore = this.isTrimming && Math.abs(this.appliedRate - this.baseRate) > 0.01;
    this.isTrimming = false;
    this.silenceStartMs = null;
    this.lastSampleAtMs = null;
    this.lastWakeAtMs = -Infinity;
    this.adaptiveNoiseFloorDb = -60;
    this.appliedRate = this.baseRate;
    return { restoreRate: needsRestore ? this.baseRate : null };
  }

  processRms(rms: number | null, nowMs = Date.now()): SilenceSampleDecision {
    if (!this.enabled || rms === null || !Number.isFinite(rms)) {
      return { nextRate: null, seekForwardSec: 0, isTrimming: this.isTrimming, savedDeltaMs: 0 };
    }

    const profile = SMART_SPEED_PROFILES[this.level] ?? SMART_SPEED_PROFILES.gentle;
    const dtMs =
      this.lastSampleAtMs !== null
        ? Math.min(200, Math.max(0, nowMs - this.lastSampleAtMs))
        : 0;
    this.lastSampleAtMs = nowMs;

    const db = rmsToDbfs(rms);

    // Track quiet room floor slowly (only from quiet frames below -46 dBFS, clamped strictly to [-62, -48])
    if (db < -46) {
      const clampedQuiet = Math.max(-62, Math.min(-48, db));
      this.adaptiveNoiseFloorDb = this.adaptiveNoiseFloorDb * 0.96 + clampedQuiet * 0.04;
    }

    const effectiveEnterDb = Math.min(
      profile.maxAdaptiveEnterDb,
      Math.max(profile.enterDb, this.adaptiveNoiseFloorDb + 3)
    );
    const effectiveWakeDb = effectiveEnterDb + profile.hysteresisDb;

    let savedDeltaMs = 0;
    let nextRate: number | null = null;

    if (this.isTrimming) {
      // Speech resumed -> snap back to baseRate IMMEDIATELY on the very first frame (0ms lag!)
      if (db >= effectiveWakeDb) {
        this.isTrimming = false;
        this.silenceStartMs = null;
        this.lastWakeAtMs = nowMs;
        if (Math.abs(this.appliedRate - this.baseRate) > 0.02) {
          this.appliedRate = this.baseRate;
          nextRate = this.baseRate;
        }
        return { nextRate, seekForwardSec: 0, isTrimming: false, savedDeltaMs: 0 };
      }

      // Still in genuine dead air -> accumulate wall-clock time saved vs baseRate
      if (dtMs > 0 && this.appliedRate > this.baseRate) {
        savedDeltaMs += dtMs * (this.appliedRate / this.baseRate - 1);
      }

      return { nextRate: null, seekForwardSec: 0, isTrimming: true, savedDeltaMs };
    }

    // Currently in normal speech -> enforce post-wake dwell cooldown before watching for dead air again
    if (nowMs - this.lastWakeAtMs < profile.wakeCooldownMs) {
      this.silenceStartMs = null;
      return { nextRate: null, seekForwardSec: 0, isTrimming: false, savedDeltaMs: 0 };
    }

    if (db <= effectiveEnterDb) {
      if (this.silenceStartMs === null) {
        this.silenceStartMs = nowMs;
      } else if (nowMs - this.silenceStartMs >= profile.minSilenceHoldMs) {
        const boost = computeTrimBoostRate(this.baseRate, this.level);
        if (boost > this.appliedRate + 0.05) {
          this.isTrimming = true;
          this.appliedRate = boost;
          nextRate = boost;
          return { nextRate, seekForwardSec: 0, isTrimming: true, savedDeltaMs: 0 };
        }
      }
    } else {
      this.silenceStartMs = null;
    }

    return { nextRate: null, seekForwardSec: 0, isTrimming: false, savedDeltaMs: 0 };
  }
}

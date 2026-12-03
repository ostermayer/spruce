/**
 * Pure 2-Stage Bidirectional Broadcast "Voice Boost & Leveling" Math.
 *
 * Stage 1 — Slow Speech-Gated AGC Leveler (target -16 dBFS):
 *  - Measures running speech level; freezes gain whenever signal < -50 dBFS
 *    so room hiss and silent pauses are NEVER amplified.
 *  - Smoothly cuts loud shouting hosts down up to -12 dB (fast ~130ms attack)
 *    and boosts quiet remote guests up to +14 dB (smooth ~550ms release).
 *
 * Stage 2 — Vocal Mastering EQ + Fast Peak Protection + Brickwall Soft Limiter:
 *  - 80 Hz 2nd-order Butterworth high-pass filter (rumble / HVAC hum cut)
 *  - 200 Hz gentle vocal warmth (+1.5 dB, Q = 1.0)
 *  - 3.0 kHz vocal presence (+2.5 dB, Q = 0.85)
 *  - Fast peak protection + -1.0 dBFS tanh-blended brickwall limiter (0.89125 ceiling)
 */

export interface BiquadCoefficients {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

export const VOICE_BOOST_SPECS = {
  highPassHz: 80,
  highPassQ: 0.70710678,
  warmthHz: 200,
  warmthQ: 1.0,
  warmthGainDb: 1.5,
  presenceHz: 3000,
  presenceQ: 0.85,
  presenceGainDb: 2.5,
  targetSpeechDb: -16.0,
  gateFreezeDb: -50.0,
  maxCutDb: -12.0,
  maxBoostDb: 14.0,
  agcAttackMs: 130,
  agcReleaseMs: 550,
  peakThresholdDb: -6.0,
  peakRatio: 4.0,
  limiterKneeLinear: 0.75,
  limiterCeilingLinear: 0.89125, // -1.0 dBFS
} as const;

export function designHighPassBiquad(
  sampleRate: number,
  freqHz = VOICE_BOOST_SPECS.highPassHz,
  q = VOICE_BOOST_SPECS.highPassQ
): BiquadCoefficients {
  const fs = sampleRate >= 8000 && sampleRate <= 192000 ? sampleRate : 44100;
  const w0 = (2 * Math.PI * freqHz) / fs;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const alpha = sinw / (2 * q);
  const b0 = (1 + cosw) * 0.5;
  const b1 = -(1 + cosw);
  const b2 = (1 + cosw) * 0.5;
  const a0 = 1 + alpha;
  const a1 = -2 * cosw;
  const a2 = 1 - alpha;
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

export function designPeakingEqBiquad(
  sampleRate: number,
  freqHz: number,
  q: number,
  gainDb: number
): BiquadCoefficients {
  const fs = sampleRate >= 8000 && sampleRate <= 192000 ? sampleRate : 44100;
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * freqHz) / fs;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const alpha = sinw / (2 * q);
  const b0 = 1 + alpha * A;
  const b1 = -2 * cosw;
  const b2 = 1 - alpha * A;
  const a0 = 1 + alpha / A;
  const a1 = -2 * cosw;
  const a2 = 1 - alpha / A;
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

/**
 * Computes the steady-state Stage-1 bidirectional AGC target gain (in dB) for a speech RMS level.
 * Returns `null` when below the -50 dBFS speech gate (caller freezes current gain so room hiss
 * is never amplified).
 */
export function computeBidirectionalAgcTargetDb(speechRmsDb: number): number | null {
  if (!Number.isFinite(speechRmsDb) || speechRmsDb < VOICE_BOOST_SPECS.gateFreezeDb) {
    return null;
  }
  const errorDb = VOICE_BOOST_SPECS.targetSpeechDb - speechRmsDb;
  // Gentle 0.85 proportional slope keeps natural vocal expression while pulling quiet up & loud down
  const desiredDb = errorDb * 0.85;
  return Math.max(
    VOICE_BOOST_SPECS.maxCutDb,
    Math.min(VOICE_BOOST_SPECS.maxBoostDb, desiredDb)
  );
}

/**
 * Fast peak protection reduction in dB above -6 dBFS (4:1 ratio).
 */
export function computePeakProtectionDb(postAgcPeakDb: number): number {
  if (postAgcPeakDb <= VOICE_BOOST_SPECS.peakThresholdDb) return 0;
  const over = postAgcPeakDb - VOICE_BOOST_SPECS.peakThresholdDb;
  return -(over * (1 - 1 / VOICE_BOOST_SPECS.peakRatio));
}

/**
 * Smooth tanh-blended brickwall soft limiter strictly bounded at -1.0 dBFS (~0.89125 linear).
 */
export function applySoftLimiter(sample: number): number {
  const knee = VOICE_BOOST_SPECS.limiterKneeLinear;
  const ceiling = VOICE_BOOST_SPECS.limiterCeilingLinear;
  const headroom = ceiling - knee;
  const abs = Math.abs(sample);
  if (abs <= knee) return sample;
  const excess = (abs - knee) / headroom;
  const limited = knee + headroom * Math.tanh(excess);
  return sample >= 0 ? limited : -limited;
}

/**
 * Stateful 2-Stage Bidirectional Speech Leveler (pure TS reference matching the C CoreAudio tap
 * and used for deterministic unit tests + non-native fallback leveling).
 */
export class VoiceBoostLeveler {
  private agcGainDb = 0;
  private speechRmsDb = -20;
  private enabled = true;

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.reset();
    }
  }

  reset(): void {
    this.agcGainDb = 0;
    this.speechRmsDb = -20;
  }

  getCurrentGainDb(): number {
    return this.agcGainDb;
  }

  /**
   * Processes one audio frame RMS (`[0..1]`, `frameDurationMs` default 23ms for 1024@44.1kHz).
   * Returns both the full bidirectional gain (`agcGainDb`, `outputDb`) and a clamped [0.35..1.0]
   * fallback software player volume for runtimes without native DSP.
   */
  processRms(
    rms: number,
    frameDurationMs = 23
  ): {
    targetLinearGain: number;
    agcGainDb: number;
    outputDb: number;
    gated: boolean;
  } {
    const instDb = 20 * Math.log10(Math.max(rms, 1e-6));
    if (!this.enabled) {
      return {
        targetLinearGain: 1.0,
        agcGainDb: 0,
        outputDb: instDb,
        gated: false,
      };
    }

    const dtMs = Math.max(1, Math.min(200, frameDurationMs));
    const gated = instDb < VOICE_BOOST_SPECS.gateFreezeDb;

    if (!gated) {
      // Track speech RMS smoothly
      const rmsAlpha = 1 - Math.exp(-dtMs / 180);
      this.speechRmsDb += rmsAlpha * (instDb - this.speechRmsDb);

      const targetGainDb = computeBidirectionalAgcTargetDb(this.speechRmsDb);
      if (targetGainDb !== null) {
        // Fast attack when cutting loud speakers (~130ms), smooth release when boosting quiet (~550ms)
        const tauMs =
          targetGainDb < this.agcGainDb
            ? VOICE_BOOST_SPECS.agcAttackMs
            : VOICE_BOOST_SPECS.agcReleaseMs;
        const gainAlpha = 1 - Math.exp(-dtMs / tauMs);
        this.agcGainDb += gainAlpha * (targetGainDb - this.agcGainDb);
      }
    }

    const postAgcDb = instDb + this.agcGainDb;
    const peakCutDb = computePeakProtectionDb(postAgcDb);
    const effectiveGainDb = this.agcGainDb + peakCutDb;
    const outputLinear = applySoftLimiter(rms * Math.pow(10, effectiveGainDb / 20));
    const outputDb = 20 * Math.log10(Math.max(outputLinear, 1e-6));

    // Software fallback volume caps at 1.0 (tames loud voices cleanly when native DSP absent)
    const clampedFallbackVol = Math.max(
      0.35,
      Math.min(1.0, Math.pow(10, Math.min(0, effectiveGainDb) / 20))
    );

    return {
      targetLinearGain: clampedFallbackVol,
      agcGainDb: effectiveGainDb,
      outputDb,
      gated,
    };
  }
}

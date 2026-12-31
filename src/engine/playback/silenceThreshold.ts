/**
 * Adaptive silence threshold for Smart Speed (pure, no Expo imports).
 *
 * Learns two levels from the RMS frames of one episode, in dBFS:
 * - `floorDb`, the room tone: it falls fast and rises slowly, so a breath or a noise burst does
 *   not lift it. Only frames well below the speech level teach it.
 * - `speechDb`: it rises fast and falls slowly. Only frames well above the floor teach it.
 * Digital silence (below -80 dBFS) teaches neither level; it only ages the strong-speech evidence.
 *
 *   threshold = clamp(min(floor + floorMargin, speech - speechMargin), -72 dBFS, ceiling)
 *
 * The ceiling is the preset's `enterDb`, or higher in a noisy room (`NOISY_CEILING_MAX_DB`).
 */

export interface ThresholdLimits {
  /** Highest threshold allowed (dBFS). */
  enterDb: number;
  /** The threshold sits at most this far above the learned room tone. */
  floorMarginDb: number;
  /** The threshold sits at least this far below the learned speech level. */
  speechMarginDb: number;
}

export interface AdaptiveThresholdState {
  floorDb: number;
  speechDb: number;
  thresholdDb: number;
}

/** Typical room tone of a produced podcast; the floor starts here for each episode. */
const INITIAL_FLOOR_DB = -60;
/** Typical speech RMS of a loudness-normalized podcast. */
const INITIAL_SPEECH_DB = -20;
/** Lowest threshold: dither and codec noise stay below it after a digitally silent pause. */
const THRESHOLD_FLOOR_DB = -72;
/**
 * Frames below this are digital silence (inserted ads, gated audio, Android's 8-bit zero
 * frames). They would drag the floor under the real room tone, and that room tone would then
 * teach the speech level. They are still judged against the threshold, so they still trim.
 */
const DIGITAL_SILENCE_DB = -80;
/**
 * Only frames this far below the speech level teach the floor. Gating on the speech level,
 * not on the threshold, lets a floor that starts too low still rise to the real room tone.
 */
const FLOOR_CANDIDATE_GAP_DB = 20;
/** Only frames this far above the floor teach the speech level, so room tone cannot. */
const SPEECH_CANDIDATE_GAP_DB = 15;
/** A pause after noise sets the floor quickly; a breath cannot lift it. */
const FLOOR_FALL_TAU_MS = 250;
const FLOOR_RISE_TAU_MS = 6000;
/** A louder speaker is learned in about a second; a soft passage barely lowers the level. */
const SPEECH_RISE_TAU_MS = 1000;
const SPEECH_FALL_TAU_MS = 8000;
/** Only frames at or above DIGITAL_SILENCE_DB teach the floor, so it cannot go lower. */
const FLOOR_MIN_DB = DIGITAL_SILENCE_DB;
/** Allow learning background levels up to -32 dBFS so louder beds don't artificially inflate SNR. */
const FLOOR_MAX_DB = -32;
/**
 * Upper bound for noisy-room ceiling lift. Only applies when:
 * - learned room tone is at least `NOISY_FLOOR_MIN_DB` (-43 dBFS, consistent across all presets)
 * - genuine independent speech (strictly above `-32 dBFS` and not a floor candidate) has been
 *   observed for at least `NOISY_SPEECH_MIN_MS`
 * - observed SNR exceeds both `NOISY_SNR_MIN_DB` and `speechMarginDb + 2`
 * This keeps low-dynamic-range noise, music beds, and quiet guests protected by `enterDb`.
 */
const NOISY_CEILING_MAX_DB = -34;
const NOISY_FLOOR_MIN_DB = -43;
const NOISY_FLOOR_LIFT_MARGIN_DB = 2;
const NOISY_SNR_MIN_DB = 22;
const NOISY_SPEECH_MIN_DB = -32;
const NOISY_SPEECH_MIN_MS = 1000;
/** Expire noisy-room strong-speech evidence after sustained audio without qualifying speech. */
const NOISY_SPEECH_FRESH_MS = 6000;
/**
 * This much digital silence, in one pause or in short gaps, shows a gated recording: its pauses
 * are empty, so the levels under the host are a quiet guest, not room tone. No noisy-room lift
 * for `GATED_NO_LIFT_MS` after it.
 */
const GATED_SILENCE_MS = 200;
/** One frame counts for at most this, so a single zero after a meter outage proves nothing. */
const GATED_FRAME_MAX_MS = 100;
/** Sound forgets the gaps slowly (200 ms of gaps in 10 s), so short repeated gaps add up. */
const GATED_SILENCE_FORGET_RATE = 0.02;
const GATED_NO_LIFT_MS = 120_000;
/** In the noisy range the floor rises slower, so a quiet guest right after the host is no floor. */
const NOISY_FLOOR_RISE_TAU_MS = 8_000;
const SPEECH_MIN_DB = -50;
const SPEECH_MAX_DB = -6;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** One step of an exponential smoother, weighted by elapsed time so any callback rate works. */
function smoothToward(current: number, target: number, dtMs: number, tauMs: number): number {
  return current + (target - current) * (1 - Math.exp(-dtMs / tauMs));
}

export class AdaptiveThreshold {
  private floorDb = INITIAL_FLOOR_DB;
  private speechDb = INITIAL_SPEECH_DB;
  private hasLearnedFloor = false;
  private observedSpeechMs = 0;
  private msSinceStrongSpeech = Number.POSITIVE_INFINITY;
  private digitalSilenceMs = 0;
  private noLiftForMs = 0;

  reset(): void {
    this.floorDb = INITIAL_FLOOR_DB;
    this.speechDb = INITIAL_SPEECH_DB;
    this.hasLearnedFloor = false;
    this.observedSpeechMs = 0;
    this.msSinceStrongSpeech = Number.POSITIVE_INFINITY;
    this.digitalSilenceMs = 0;
    this.noLiftForMs = 0;
  }

  thresholdDb(limits: ThresholdLimits): number {
    const adaptive = Math.min(
      this.floorDb + limits.floorMarginDb,
      this.speechDb - limits.speechMarginDb
    );
    let ceilingDb = limits.enterDb;
    const minSnrDb = Math.max(NOISY_SNR_MIN_DB, limits.speechMarginDb + 2);
    const minLiftedMarginDb = Math.max(NOISY_SNR_MIN_DB, limits.speechMarginDb);
    if (
      this.noLiftForMs <= 0 &&
      this.hasLearnedFloor &&
      this.observedSpeechMs >= NOISY_SPEECH_MIN_MS &&
      this.msSinceStrongSpeech <= NOISY_SPEECH_FRESH_MS &&
      this.floorDb >= NOISY_FLOOR_MIN_DB &&
      this.speechDb - this.floorDb >= minSnrDb
    ) {
      const lifted = Math.min(
        NOISY_CEILING_MAX_DB,
        this.floorDb + Math.min(NOISY_FLOOR_LIFT_MARGIN_DB, limits.floorMarginDb),
        this.speechDb - minLiftedMarginDb
      );
      ceilingDb = Math.max(ceilingDb, lifted);
    }
    return clamp(adaptive, THRESHOLD_FLOOR_DB, ceilingDb);
  }

  state(limits: ThresholdLimits): AdaptiveThresholdState {
    return {
      floorDb: this.floorDb,
      speechDb: this.speechDb,
      thresholdDb: this.thresholdDb(limits),
    };
  }

  /**
   * Learns from one frame of `db` that lasted `dtMs`. A frame with no elapsed time teaches
   * nothing; a non-finite value is ignored, so it can never turn the levels into NaN.
   */
  learn(db: number, dtMs: number): void {
    const isUsable = Number.isFinite(dtMs) && dtMs > 0 && Number.isFinite(db);
    if (!isUsable) return;
    this.noLiftForMs = Math.max(0, this.noLiftForMs - dtMs);
    if (db < DIGITAL_SILENCE_DB) {
      this.ageStrongSpeech(dtMs);
      this.digitalSilenceMs += Math.min(dtMs, GATED_FRAME_MAX_MS);
      if (this.digitalSilenceMs >= GATED_SILENCE_MS) this.noLiftForMs = GATED_NO_LIFT_MS;
      return;
    }
    this.digitalSilenceMs = Math.max(0, this.digitalSilenceMs - dtMs * GATED_SILENCE_FORGET_RATE);
    // Classify against the levels before this frame, so a frame cannot qualify itself.
    const teachesFloor = db < this.speechDb - FLOOR_CANDIDATE_GAP_DB;
    const teachesSpeech = db > this.floorDb + SPEECH_CANDIDATE_GAP_DB;
    // Only genuinely loud, non-floor frames prove independent speech for noisy-room lift.
    const provesStrongSpeech =
      !teachesFloor && db >= NOISY_SPEECH_MIN_DB && db >= this.floorDb + NOISY_SNR_MIN_DB;
    if (teachesFloor) {
      const tauMs = db < this.floorDb ? FLOOR_FALL_TAU_MS : this.floorRiseTauMs();
      const next = smoothToward(this.floorDb, db, dtMs, tauMs);
      this.floorDb = clamp(next, FLOOR_MIN_DB, FLOOR_MAX_DB);
      this.hasLearnedFloor = true;
    }
    if (teachesSpeech) {
      const tauMs = db > this.speechDb ? SPEECH_RISE_TAU_MS : SPEECH_FALL_TAU_MS;
      const next = smoothToward(this.speechDb, db, dtMs, tauMs);
      this.speechDb = clamp(next, SPEECH_MIN_DB, SPEECH_MAX_DB);
    }
    if (provesStrongSpeech) {
      this.observedSpeechMs = Math.min(NOISY_SPEECH_MIN_MS, this.observedSpeechMs + dtMs);
      this.msSinceStrongSpeech = 0;
    } else {
      this.ageStrongSpeech(dtMs);
    }
  }

  private floorRiseTauMs(): number {
    return this.floorDb >= NOISY_FLOOR_MIN_DB ? NOISY_FLOOR_RISE_TAU_MS : FLOOR_RISE_TAU_MS;
  }

  /** Time without strong speech, digital silence included, ends the noisy-room lift. */
  private ageStrongSpeech(dtMs: number): void {
    this.msSinceStrongSpeech += dtMs;
    if (this.msSinceStrongSpeech > NOISY_SPEECH_FRESH_MS) this.observedSpeechMs = 0;
  }
}

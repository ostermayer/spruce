/**
 * Smart Speed: raises the playback rate during long pauses. It never seeks.
 *
 * Input is one RMS level per audio callback (the loudest channel, so a guest panned to one side
 * still counts). Each level is compared with an adaptive threshold (`silenceThreshold.ts`) that
 * the preset's `enterDb` (`smartSpeedProfiles.ts`) caps at the old fixed level.
 *
 * Trimming starts after `minSilenceHoldMs` at or below the threshold. It ends on the first frame
 * above it, on a level after a long gap, after `METER_STALL_MS` without a level, after
 * `MAX_BOOST_MS`, or when the player refuses the boost. An empty frame or a long gap ends a
 * silent run. After a wake the trimmer waits `wakeCooldownMs`, so the rate does not switch
 * between words.
 */

import { AUDIO_MAX_SPEED, AUDIO_MIN_SPEED, SmartSpeedLevel } from '../../models/types';
import { rmsToDbfs } from './pcmLevel';
import { AdaptiveThreshold, AdaptiveThresholdState } from './silenceThreshold';
import {
  computeTrimBoostRate,
  normalizeSmartSpeedLevel,
  SMART_SPEED_MIN_BOOST_STEP,
  smartSpeedProfile,
  SmartSpeedProfile,
} from './smartSpeedProfiles';

export interface SilenceSampleDecision {
  /** Playback rate to apply right now, or null if unchanged */
  nextRate: number | null;
  /** Always 0: Smart Speed changes the rate and never seeks */
  seekForwardSec: number;
  /** Whether we are currently trimming dead air */
  isTrimming: boolean;
  /** Incremental listening time saved by this frame (ms) */
  savedDeltaMs: number;
}

/** A longer gap (jitter, stall, throttled callbacks) counts as one frame of this length. */
const MAX_FRAME_GAP_MS = 200;
/** Only normal-cadence frames (50 ms iOS / 100 ms Android) receive the half-frame onset credit. */
const MAX_ONSET_CREDIT_DT_MS = 120;
/** A longer gap may hide speech: it ends a silent run or a boost. Wide for Visualizer jitter. */
const TRIM_LEVEL_GAP_MS = 500;
/** A boost this long ends, whatever the meter sends: a broken meter would keep speech fast. */
const MAX_BOOST_MS = 4000;
/** A boost ends after this long without a level: the meter stopped and speech would stay fast. */
export const METER_STALL_MS = 1000;
/** Smallest rate difference worth sending to the player on a wake. */
const MIN_RATE_CHANGE = 0.02;
/** A boost this small or smaller is not worth a rate change. */
const MIN_BOOST_STEP = SMART_SPEED_MIN_BOOST_STEP;

function decision(
  nextRate: number | null,
  isTrimming: boolean,
  savedDeltaMs: number
): SilenceSampleDecision {
  return { nextRate, seekForwardSec: 0, isTrimming, savedDeltaMs };
}

export class SilenceTrimmer {
  private enabled = false;
  private level: SmartSpeedLevel = 'gentle';
  private baseRate = 1.0;
  private appliedRate = 1.0;
  private isTrimming = false;
  /** Podcast media time (ms) of the current run of silent frames; null when no run is open. */
  private silentForMs: number | null = null;
  /** Consecutive silent frames in the current run; guards against single-frame triggers at high speed. */
  private silentFrameCount = 0;
  /** Time of the last frame of any kind: the clock that gives each frame its interval. */
  private lastFrameAtMs: number | null = null;
  /** Time of the last frame with a level. A meter sending only empty buffers has stalled. */
  private lastLevelAtMs: number | null = null;
  /** Remaining post-wake cooldown in podcast media time (ms); drains only while frames advance. */
  private cooldownRemainingMediaMs = 0;
  private boostStartedAtMs = 0;
  /**
   * Set when a boost starts, cleared by a level above the threshold or a new episode. A meter
   * that hears no speech (zeros, hiss, stalls) then boosts once, for at most `MAX_BOOST_MS`.
   */
  private needsSpeechBeforeBoost = false;
  private readonly threshold = new AdaptiveThreshold();

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.reset();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Unknown levels (old, synced or hand-edited settings) fall back to Gentle. */
  setLevel(level: SmartSpeedLevel): void {
    this.level = normalizeSmartSpeedLevel(level);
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

  /** The rate the player should have now: the boost while trimming, else the base rate. */
  getTargetRate(): number {
    return this.isTrimming ? this.appliedRate : this.baseRate;
  }

  /** Ends any boost and restarts silence timing; keeps the learned levels and the cooldown. */
  reset(): { restoreRate: number | null } {
    const needsRestore = this.isTrimming && Math.abs(this.appliedRate - this.baseRate) > 0.01;
    this.isTrimming = false;
    this.silentForMs = null;
    this.silentFrameCount = 0;
    this.lastFrameAtMs = null;
    this.lastLevelAtMs = null;
    this.appliedRate = this.baseRate;
    return { restoreRate: needsRestore ? this.baseRate : null };
  }

  /** Like `reset()`, and also clears the cooldown: a seek or a reload starts somewhere new. */
  resetForSeek(): { restoreRate: number | null } {
    this.cooldownRemainingMediaMs = 0;
    return this.reset();
  }

  /** Like `resetForSeek()`, and also forgets the levels learned from the previous episode. */
  resetForNewEpisode(): { restoreRate: number | null } {
    this.threshold.reset();
    this.needsSpeechBeforeBoost = false;
    return this.resetForSeek();
  }

  /** Learned levels and the threshold the next frame is judged against (tests, diagnostics). */
  debugState(): AdaptiveThresholdState {
    return this.threshold.state(this.profile());
  }

  /** Judges one frame. `rms` is null for an empty buffer; `nowMs` should be monotonic. */
  processRms(rms: number | null, nowMs = Date.now()): SilenceSampleDecision {
    if (!this.enabled || !Number.isFinite(nowMs)) return this.skipFrame();
    const dtMs = this.advanceClock(nowMs);
    if (rms === null || !Number.isFinite(rms)) return this.skipFrame();
    // Speech may have played unheard since the last level, so a sparse meter cannot hold a boost.
    const followsGap = this.lastLevelAtMs !== null && nowMs - this.lastLevelAtMs > TRIM_LEVEL_GAP_MS;
    this.lastLevelAtMs = nowMs;
    const profile = this.profile();
    const db = rmsToDbfs(rms);
    const activeRate = this.isTrimming ? this.appliedRate : this.baseRate;
    const mediaDtMs = dtMs * activeRate;
    // Judge this frame by what earlier frames taught, then learn from it in podcast media time.
    const thresholdDb = this.threshold.thresholdDb(profile);
    this.threshold.learn(db, mediaDtMs);
    const isSound = db > thresholdDb;
    if (isSound) this.needsSpeechBeforeBoost = false; // the meter hears speech
    if (!this.isTrimming) return this.watchForSilence(!isSound, dtMs, followsGap, nowMs, profile);
    return this.continueTrimming(
      isSound || followsGap || this.hasReachedCap(nowMs),
      followsGap,
      dtMs,
      nowMs
    );
  }

  /**
   * Ends a boost after `METER_STALL_MS` without a level; null when nothing changed.
   * Credits 0 saved ms: while the meter is stalled we cannot prove audio played boosted.
   */
  wakeForStall(nowMs: number): SilenceSampleDecision | null {
    return this.wakeWithoutLevelFor(METER_STALL_MS, nowMs);
  }

  /**
   * The player lost the boost. Ends it as a gap wake, so it is not applied again, when no level
   * came for `TRIM_LEVEL_GAP_MS` or it reached `MAX_BOOST_MS`; null when it may go on.
   * Credits 0 saved ms because the player was no longer playing at the boosted rate.
   */
  wakeForLostBoost(nowMs: number): SilenceSampleDecision | null {
    const afterMs = this.hasReachedCap(nowMs) ? 0 : TRIM_LEVEL_GAP_MS;
    return this.wakeWithoutLevelFor(afterMs, nowMs);
  }

  /** The player refused the boost: leave trimming as a wake does, with no time saved. */
  boostFailed(nowMs: number): void {
    if (!this.isTrimming) return;
    if (Number.isFinite(nowMs)) this.lastFrameAtMs = nowMs;
    this.wake(nowMs);
  }

  private profile(): SmartSpeedProfile {
    return smartSpeedProfile(this.level);
  }

  private hasReachedCap(nowMs: number): boolean {
    return this.isTrimming && nowMs - this.boostStartedAtMs >= MAX_BOOST_MS;
  }

  private wakeWithoutLevelFor(afterMs: number, nowMs: number): SilenceSampleDecision | null {
    const last = this.lastLevelAtMs;
    if (!this.isTrimming || last === null || !Number.isFinite(nowMs)) return null;
    const sinceLevelMs = nowMs - last;
    if (sinceLevelMs < afterMs) return null;
    // Clear pre-wake frame clock so the next sample does not drain pre-wake time from cooldown.
    this.lastFrameAtMs = null;
    return this.wake(nowMs);
  }

  /** An empty, broken or ignored frame ends a silent run, as a loud frame does. */
  private skipFrame(): SilenceSampleDecision {
    this.silentForMs = null;
    this.silentFrameCount = 0;
    return decision(null, this.isTrimming, 0);
  }

  /** Capped interval since the previous frame (0 for the first). A long gap ends the silent run. */
  private advanceClock(nowMs: number): number {
    const last = this.lastFrameAtMs;
    this.lastFrameAtMs = nowMs;
    if (last === null) return 0;
    const gapMs = Math.max(0, nowMs - last);
    // Speech may have played during a meter outage, so a silent run does not span it.
    if (gapMs > TRIM_LEVEL_GAP_MS) {
      this.silentForMs = null;
      this.silentFrameCount = 0;
    }
    return Math.min(MAX_FRAME_GAP_MS, gapMs);
  }

  /** While trimming, a frame above the threshold (or after a gap) restores the base rate. */
  private continueTrimming(
    isWake: boolean,
    followsGap: boolean,
    dtMs: number,
    nowMs: number
  ): SilenceSampleDecision {
    // A >500 ms gap means the meter stopped arriving: like wakeForStall, credit 0 saved ms.
    const savedDeltaMs = followsGap ? 0 : this.boostSavedMs(dtMs);
    if (!isWake) return decision(null, true, savedDeltaMs);
    return { ...this.wake(nowMs), savedDeltaMs };
  }

  /** Wall-clock time saved by playing `dtMs` at the boosted rate instead of the base rate. */
  private boostSavedMs(dtMs: number): number {
    if (dtMs <= 0 || this.appliedRate <= this.baseRate) return 0;
    return dtMs * (this.appliedRate / this.baseRate - 1);
  }

  private wake(nowMs: number): SilenceSampleDecision {
    this.isTrimming = false;
    this.silentForMs = null;
    this.silentFrameCount = 0;
    // A broken clock must not set the cooldown.
    if (Number.isFinite(nowMs)) {
      this.cooldownRemainingMediaMs = this.profile().wakeCooldownMs;
    }
    if (Math.abs(this.appliedRate - this.baseRate) <= MIN_RATE_CHANGE) {
      return decision(null, false, 0);
    }
    this.appliedRate = this.baseRate;
    return decision(this.baseRate, false, 0);
  }

  /** At the base rate: trim once media-time silence outlasts the hold, not right after a wake. */
  private watchForSilence(
    isSilent: boolean,
    dtMs: number,
    followsGap: boolean,
    nowMs: number,
    profile: SmartSpeedProfile
  ): SilenceSampleDecision {
    const mediaDtMs = dtMs * this.baseRate;
    let remainingMediaDtMs = mediaDtMs;
    if (this.cooldownRemainingMediaMs > 0) {
      // Cap to the active profile's cooldown (e.g. if switched Gentle -> Strong) and drain incrementally
      // using this interval's actual baseRate, never draining across pauses/rebuffers (dtMs === 0).
      const capped = Math.min(this.cooldownRemainingMediaMs, profile.wakeCooldownMs);
      this.cooldownRemainingMediaMs = Math.max(0, capped - mediaDtMs);
      if (this.cooldownRemainingMediaMs > 0) {
        this.silentForMs = null;
        this.silentFrameCount = 0;
        return decision(null, false, 0);
      }
      remainingMediaDtMs = Math.max(0, mediaDtMs - capped);
    }
    if (!isSilent || this.needsSpeechBeforeBoost) {
      this.silentForMs = null;
      this.silentFrameCount = 0;
      return decision(null, false, 0);
    }
    // Sum capped frame intervals in podcast media time so holds do not inflate at >1.0x speed.
    if (this.silentForMs === null) {
      // Unbiased half-frame onset credit on normal-cadence frames, capped to post-cooldown time.
      const onsetCreditMs =
        !followsGap && dtMs > 0 && dtMs <= MAX_ONSET_CREDIT_DT_MS && remainingMediaDtMs > 0
          ? remainingMediaDtMs * 0.5
          : 0;
      this.silentForMs = onsetCreditMs;
      this.silentFrameCount = 1;
    } else {
      this.silentForMs += remainingMediaDtMs;
      this.silentFrameCount += 1;
    }
    if (this.silentFrameCount < 2 || this.silentForMs < profile.minSilenceHoldMs) {
      return decision(null, false, 0);
    }
    return this.startTrimming(nowMs);
  }

  private startTrimming(nowMs: number): SilenceSampleDecision {
    const boost = computeTrimBoostRate(this.baseRate, this.level);
    if (boost <= this.appliedRate + MIN_BOOST_STEP) return decision(null, false, 0);
    this.isTrimming = true;
    this.boostStartedAtMs = nowMs;
    this.needsSpeechBeforeBoost = true;
    this.appliedRate = boost;
    return decision(boost, true, 0);
  }
}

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
import { AUDIO_UPDATE_INTERVAL_MS } from './playbackGuards';
import { rmsToDbfs } from './pcmLevel';
import { AdaptiveThreshold, AdaptiveThresholdState } from './silenceThreshold';
import {
  computeTrimBoostRate,
  normalizeSmartSpeedLevel,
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
/** A longer gap may hide speech: it ends a silent run or a boost. Wide for Visualizer jitter. */
const TRIM_LEVEL_GAP_MS = 500;
/** A boost this long ends, whatever the meter sends: a broken meter would keep speech fast. */
const MAX_BOOST_MS = 4000;
/** A boost ends after this long without a level: the meter stopped and speech would stay fast. */
export const METER_STALL_MS = 1000;
/** The stall check runs on status updates, so a stall is seen at most one interval late. */
const MAX_STALL_SAVED_MS = METER_STALL_MS + AUDIO_UPDATE_INTERVAL_MS;
/** Smallest rate difference worth sending to the player on a wake. */
const MIN_RATE_CHANGE = 0.02;
/** A boost this small or smaller is not worth a rate change. */
const MIN_BOOST_STEP = 0.05;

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
  /** Audio time of the current run of silent frames; null when no run is open. */
  private silentForMs: number | null = null;
  /** Time of the last frame of any kind: the clock that gives each frame its interval. */
  private lastFrameAtMs: number | null = null;
  /** Time of the last frame with a level. A meter sending only empty buffers has stalled. */
  private lastLevelAtMs: number | null = null;
  private lastWakeAtMs = -Infinity;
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
    this.lastFrameAtMs = null;
    this.lastLevelAtMs = null;
    this.appliedRate = this.baseRate;
    return { restoreRate: needsRestore ? this.baseRate : null };
  }

  /** Like `reset()`, and also clears the cooldown: a seek or a reload starts somewhere new. */
  resetForSeek(): { restoreRate: number | null } {
    this.lastWakeAtMs = -Infinity;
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
    // Judge this frame by what earlier frames taught, then learn from it.
    const thresholdDb = this.threshold.thresholdDb(profile);
    this.threshold.learn(db, dtMs);
    const isSound = db > thresholdDb;
    if (isSound) this.needsSpeechBeforeBoost = false; // the meter hears speech
    if (!this.isTrimming) return this.watchForSilence(!isSound, dtMs, nowMs, profile);
    return this.continueTrimming(isSound || followsGap || this.hasReachedCap(nowMs), dtMs, nowMs);
  }

  /** Ends a boost after `METER_STALL_MS` without a level; null when nothing changed. */
  wakeForStall(nowMs: number): SilenceSampleDecision | null {
    return this.wakeWithoutLevelFor(METER_STALL_MS, MAX_STALL_SAVED_MS, nowMs);
  }

  /**
   * The player lost the boost. Ends it as a gap wake, so it is not applied again, when no level
   * came for `TRIM_LEVEL_GAP_MS` or it reached `MAX_BOOST_MS`; null when it may go on.
   */
  wakeForLostBoost(nowMs: number): SilenceSampleDecision | null {
    const afterMs = this.hasReachedCap(nowMs) ? 0 : TRIM_LEVEL_GAP_MS;
    return this.wakeWithoutLevelFor(afterMs, MAX_FRAME_GAP_MS, nowMs);
  }

  /** The player refused the boost: leave trimming as a wake does, with no time saved. */
  boostFailed(nowMs: number): void {
    if (this.isTrimming) this.wake(nowMs);
  }

  private profile(): SmartSpeedProfile {
    return smartSpeedProfile(this.level);
  }

  private hasReachedCap(nowMs: number): boolean {
    return this.isTrimming && nowMs - this.boostStartedAtMs >= MAX_BOOST_MS;
  }

  private wakeWithoutLevelFor(
    afterMs: number,
    maxSavedMs: number,
    nowMs: number
  ): SilenceSampleDecision | null {
    const last = this.lastLevelAtMs;
    if (!this.isTrimming || last === null || !Number.isFinite(nowMs)) return null;
    const sinceLevelMs = nowMs - last;
    if (sinceLevelMs < afterMs) return null;
    // No frame counted the time since the last level, and it played boosted.
    const savedDeltaMs = this.boostSavedMs(Math.min(sinceLevelMs, maxSavedMs));
    return { ...this.wake(nowMs), savedDeltaMs };
  }

  /** An empty, broken or ignored frame ends a silent run, as a loud frame does. */
  private skipFrame(): SilenceSampleDecision {
    this.silentForMs = null;
    return decision(null, this.isTrimming, 0);
  }

  /** Capped interval since the previous frame (0 for the first). A long gap ends the silent run. */
  private advanceClock(nowMs: number): number {
    const last = this.lastFrameAtMs;
    this.lastFrameAtMs = nowMs;
    if (last === null) return 0;
    const gapMs = Math.max(0, nowMs - last);
    // Speech may have played during a meter outage, so a silent run does not span it.
    if (gapMs > TRIM_LEVEL_GAP_MS) this.silentForMs = null;
    return Math.min(MAX_FRAME_GAP_MS, gapMs);
  }

  /** While trimming, a frame above the threshold (or after a gap) restores the base rate. */
  private continueTrimming(isWake: boolean, dtMs: number, nowMs: number): SilenceSampleDecision {
    // The capped interval up to this frame played boosted, the wake frame's interval included.
    const savedDeltaMs = this.boostSavedMs(dtMs);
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
    // A broken clock must not set the cooldown: +Infinity would block trimming for good.
    if (Number.isFinite(nowMs)) this.lastWakeAtMs = nowMs;
    if (Math.abs(this.appliedRate - this.baseRate) <= MIN_RATE_CHANGE) {
      return decision(null, false, 0);
    }
    this.appliedRate = this.baseRate;
    return decision(this.baseRate, false, 0);
  }

  /** At the base rate: trim once silence outlasts the hold, but not right after a wake. */
  private watchForSilence(
    isSilent: boolean,
    dtMs: number,
    nowMs: number,
    profile: SmartSpeedProfile
  ): SilenceSampleDecision {
    const inCooldown = nowMs - this.lastWakeAtMs < profile.wakeCooldownMs;
    if (inCooldown || !isSilent || this.needsSpeechBeforeBoost) {
      this.silentForMs = null;
      return decision(null, false, 0);
    }
    // Sum capped frame intervals, not wall time, so a stall cannot fill the hold.
    this.silentForMs = this.silentForMs === null ? 0 : this.silentForMs + dtMs;
    if (this.silentForMs < profile.minSilenceHoldMs) return decision(null, false, 0);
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

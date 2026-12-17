/**
 * Unified Cross-Platform Audio & Video Playback Controller.
 * Built on Expo SDK 58 `expo-audio` AND singleton `expo-video` (`createVideoPlayer`).
 *
 * Features & Audit Hardening:
 *  - Single playback abstraction for BOTH audio and video episodes
 *  - Monotonic `sessionGeneration` token rejects stale events and superseded async loads
 *  - Real-time Overcast-style Smart Speed (Dead-Air / Silence Trimming): iOS reads levels from
 *    the patched `MTAudioProcessingTap` via PineSystemVolume `onSmartSpeedRms`; Android (and an
 *    unpatched iOS build) uses `setAudioSamplingEnabled` + `audioSampleUpdate`
 *  - Pending `seekTo` applied cleanly when `isLoaded === true`, and `pause()` cancels `pendingAutoPlay`
 *  - Origin-scoped Basic Auth (`buildScopedBasicAuthHeader`)
 *  - Lock-screen artwork & remote skip options across BOTH audio and video backends
 *  - Inline Player volume slider + Settings Volume Adjustment (`volumeFromAdjustment`)
 */

import { AppState, PermissionsAndroid, Platform } from 'react-native';
import {
  AudioPlayer,
  AudioSample,
  AudioStatus,
  createAudioPlayer,
  setAudioModeAsync,
} from 'expo-audio';
import { createVideoPlayer, VideoPlayer } from 'expo-video';
import {
  addSmartSpeedRmsListener,
  configureSpokenAudioSession,
  deactivateAudioSession,
  isNativeVoiceBoostSupported,
  notePlaybackSessionClaim,
  setNativeSmartSpeedSamplingEnabled,
  setNativeVoiceBoostActive,
  setNativeVoiceBoostEnabled,
  setNativeVoiceBoostTarget,
} from '../../../modules/pine-system-volume';
import {
  AUDIO_MAX_SPEED,
  AUDIO_MIN_SPEED,
  Episode,
  MediaType,
  Podcast,
  SmartSpeedLevel,
  VIDEO_MAX_SPEED,
} from '../../models/types';
import {
  buildScopedBasicAuthHeader,
  volumeFromAdjustment,
} from '../utils/formatters';
import { localFileExists } from '../downloads/downloadManager';
import { resolveEpisodeArtwork } from '../utils/artwork';
import { computePcmRms } from './pcmLevel';
import { SilenceTrimmer } from './silenceTrimmer';
import {
  acceptVideoEvent,
  AUDIO_UPDATE_INTERVAL_MS,
  computeNativeSmartSpeedSamplingWanted,
  computeSamplingWanted,
  computeVideoTimeUpdateInterval,
  createIdleSessionDeactivator,
  fallbackLevelerVolume,
  FINISH_IDLE_DEACTIVATE_MS,
  isSameVideoSource,
  isStaleAudioStatus,
  PAUSE_IDLE_DEACTIVATE_MS,
  videoVoiceBoostActive,
} from './playbackGuards';
import { POSITION_JUMP_MS } from './heldEnd';
import { isLocalPlaybackSource } from './playbackTransitions';
import {
  AudioAccessResult,
  getSmartSpeedAudioAccess,
  noteSmartSpeedAudioAccess,
  smartSpeedActive,
} from './smartSpeedAccess';
import { VoiceBoostLeveler } from './voiceBoost';
import { createLoadStartGuard, LateStartCorrection } from './loadStartGuard';
import type { StartCheck } from './startPosition';

/** iOS: stop waiting for expo-video's sourceChange after this long (an unexpected uri form). */
const VIDEO_SWAP_FALLBACK_MS = 1500;

/** Monotonic time for Smart Speed: a wall-clock step must not block its stall check or cooldown. */
function smartSpeedNowMs(): number {
  return performance.now();
}

/** A reported player rate this close to the expected one needs no correction. */
const RATE_MATCH_TOLERANCE = 0.01;
/** While a rate change stays refused, meter frames retry it at most this often. */
const RATE_RETRY_INTERVAL_MS = 250;

/** Where the last loaded status put playback, and how fast it was moving then. */
interface StatusPosition {
  positionMs: number;
  atMs: number;
  /** 0 while paused or buffering. */
  rate: number;
}

export interface PlaybackStatusCallbackPayload {
  generation: number;
  episodeId: string;
  mediaType: MediaType;
  positionMs: number;
  durationMs: number;
  isPlaying: boolean;
  isBuffering: boolean;
  isLoaded: boolean;
  didJustFinish: boolean;
  effectivePlaybackRate: number;
  error: string | null;
}

/** Android's answer to a permission request, in the switch's terms. */
function toAudioAccessResult(status: string): AudioAccessResult {
  if (status === PermissionsAndroid.RESULTS.GRANTED) return 'granted';
  if (status === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) return 'blocked';
  return 'denied';
}

/** A player's length in seconds as ms; 0 while unknown (NaN, Infinity or none). */
function msOf(durationSec: number | null | undefined): number {
  return typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
    ? Math.round(durationSec * 1000)
    : 0;
}

export interface LoadResult {
  generation: number;
  effectiveRate: number;
  superseded: boolean;
  /** True when this load plays the downloaded file rather than a remote stream. */
  playingLocal: boolean;
}

class PinePlaybackController {
  private audioPlayer: AudioPlayer | null = null;
  private audioStatusSub: { remove: () => void } | null = null;
  private audioSampleSub: { remove: () => void } | null = null;

  private videoPlayer: VideoPlayer | null = null;
  private videoSubs: { remove: () => void }[] = [];
  /** Generation whose replaceAsync resolved; older video events are dropped. */
  private videoSourceGen = 0;
  /** Generation current when expo-video reported the expected new item (iOS swaps after resolving). */
  private videoSwapGen = 0;
  private expectedVideoUri: string | null = null;
  private emitVideoStatusNow: (() => void) | null = null;
  /** The fallback leveler changed the volume and must undo it when it stops. */
  private fallbackLevelerEngaged = false;
  /** iOS patched tap: Smart Speed levels arrive here instead of through audioSampleUpdate. */
  private smartSpeedMeterSub: { remove: () => void } | null = null;
  /** The player refused a rate change, so its rate is unknown; play(), statuses and frames fix it. */
  private pendingBaseRate = false;
  private lastRateRetryAtMs = -Infinity;
  /** A rebuffer pauses Smart Speed until a status shows playback again (loaded, not buffering). */
  private smartSpeedAwaitsPlayback = false;
  /**
   * A rate was written, and no playing status has shown the expected rate since. iOS only caches
   * a rate write while AVPlayer waits, and resumes at the old rate, so statuses check every
   * write, with Smart Speed on or off.
   */
  private rateUnconfirmed = false;
  private lastStatusPosition: StatusPosition | null = null;
  /** The player whose audio session Android Voice Boost is attached to. */
  private voiceBoostTarget: AudioPlayer | VideoPlayer | null = null;

  private activeBackend: MediaType = 'audio';
  private activeEpisodeId: string | null = null;
  private loadingEpisodeId: string | null = null;
  private generation = 0;
  private pendingSeekMs: number | null = null;
  private pendingSeekGen = 0;
  /** The load's checked start: never played past the end the player measures. */
  private startGuard = createLoadStartGuard();
  private pendingAutoPlay = false;
  private pendingVideoPlaybackRate: number | null = null;
  private seekCancelled = false;
  /** The listener wants playback running; a seek during rebuffering must not pause it. */
  private intendsToPlay = false;
  private appliedAudioRateForGen = 0;

  private audioModeConfigured = false;
  private onStatusCallback: ((status: PlaybackStatusCallbackPayload) => void) | null =
    null;
  private onSmartSpeedCallback: ((savedDeltaMs: number, isTrimming: boolean) => void) | null =
    null;

  private baseVolume = volumeFromAdjustment(0);
  private lastVolume = volumeFromAdjustment(0);
  /** Sleep-timer fade (1 = no fade); the fallback leveler must respect it. */
  private fadeFactor = 1;
  private silenceTrimmer = new SilenceTrimmer();
  private voiceBoostLeveler = new VoiceBoostLeveler();
  private voiceBoostEnabled = true;
  private lastNativeVoiceBoostActive: boolean | null = null;
  private lastNativeSmartSpeedSampling: boolean | null = null;
  private lastVideoTimeUpdateInterval: number | null = null;
  private videoHasMediaItem = false;
  private appInBackground = AppState.currentState === 'background';
  private lastAudioPlaying = false;
  private lastVideoPlaying = false;
  private samplingActive = false;
  /** Android's open permission dialog, if any; a trip to the background marks it. */
  private permissionRequest: { crossedBackground: boolean } | null = null;

  private readonly idleSessionDeactivator = createIdleSessionDeactivator({
    canDeactivate: () =>
      !this.intendsToPlay &&
      !this.audioPlayer?.playing &&
      !this.videoPlayer?.playing,
    deactivate: () => {
      if (Platform.OS === 'ios') {
        deactivateAudioSession();
      }
    },
  });

  private syncNativeSmartSpeedSampling(isPlayingOverride?: boolean): void {
    const wanted = computeNativeSmartSpeedSamplingWanted({
      backend: this.activeBackend,
      hasActiveEpisode: this.activeEpisodeId !== null,
      isPlaying: isPlayingOverride ?? Boolean(this.audioPlayer?.playing),
      smartSpeedEnabled: this.silenceTrimmer.isEnabled(),
    });
    if (this.lastNativeSmartSpeedSampling === wanted) return;
    this.lastNativeSmartSpeedSampling = wanted;
    setNativeSmartSpeedSamplingEnabled(wanted);
  }

  private syncVideoTimeUpdateInterval(isPlayingOverride?: boolean): void {
    const vp = this.videoPlayer;
    if (!vp) return;
    const nextInterval = computeVideoTimeUpdateInterval({
      backend: this.activeBackend,
      hasActiveEpisode: this.activeEpisodeId !== null,
      isPlaying: isPlayingOverride ?? Boolean(vp.playing),
      inBackground: this.appInBackground,
    });
    if (this.lastVideoTimeUpdateInterval === nextInterval) return;
    this.lastVideoTimeUpdateInterval = nextInterval;
    try {
      vp.timeUpdateEventInterval = nextInterval;
    } catch {
      // ignore
    }
  }

  private clearVideoMediaItem(vp: VideoPlayer, force = false): void {
    this.expectedVideoUri = null;
    this.videoSourceGen = 0;
    this.videoSwapGen = 0;
    this.lastVideoPlaying = false;
    this.syncVideoTimeUpdateInterval(false);
    try {
      vp.pause();
    } catch {
      // ignore
    }
    try {
      vp.showNowPlayingNotification = false;
    } catch {
      // ignore
    }
    if (!force && !this.videoHasMediaItem) return;
    this.videoHasMediaItem = false;
    try {
      const pending = vp.replaceAsync(null);
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {});
      }
    } catch {
      // ignore
    }
  }

  private emitAudioStatusNow(): void {
    if (this.activeBackend !== 'audio' || !this.activeEpisodeId || !this.audioPlayer) {
      return;
    }
    try {
      const status = this.audioPlayer.currentStatus;
      if (!status) return;
      if (
        this.appliedAudioRateForGen !== this.generation &&
        isStaleAudioStatus(status, () => Boolean(this.audioPlayer?.currentStatus?.isLoaded))
      ) {
        return;
      }
      this.onStatusCallback?.({
        generation: this.generation,
        episodeId: this.activeEpisodeId,
        mediaType: 'audio',
        positionMs: Math.round((status.currentTime || 0) * 1000),
        durationMs: Math.round((status.duration || 0) * 1000),
        isPlaying: Boolean(status.playing),
        isBuffering: Boolean(status.isBuffering),
        isLoaded: Boolean(status.isLoaded),
        didJustFinish: false,
        effectivePlaybackRate: this.silenceTrimmer.getBaseRate(),
        error: status.error ?? null,
      });
    } catch {
      // ignore
    }
  }

  setAppInBackground(inBackground: boolean): void {
    const wasInBackground = this.appInBackground;
    this.appInBackground = inBackground;
    if (inBackground && this.permissionRequest) this.permissionRequest.crossedBackground = true;
    this.syncVideoTimeUpdateInterval();
    if (!inBackground && wasInBackground) {
      if (this.activeBackend === 'video') {
        this.emitVideoStatusNow?.();
      } else if (this.activeBackend === 'audio') {
        this.emitAudioStatusNow();
      }
      this.refreshAudioAccessIfUsed();
    }
  }

  private syncNativeVoiceBoostActive(active: boolean): void {
    if (this.lastNativeVoiceBoostActive === active) return;
    this.lastNativeVoiceBoostActive = active;
    setNativeVoiceBoostActive(active);
  }

  /** Android attaches Voice Boost to this player's own audio session, never the output mix. */
  private targetVoiceBoost(player: AudioPlayer | VideoPlayer): void {
    if (this.voiceBoostTarget === player) return;
    this.voiceBoostTarget = player;
    setNativeVoiceBoostTarget(player);
  }

  /**
   * Checks (never asks) whether Android lets Spruce read the playing audio; true on iOS.
   * A grant starts sampling on the playing episode at once.
   */
  async checkSmartSpeedAccess(): Promise<boolean> {
    if (Platform.OS !== 'android') return true;
    let granted: boolean;
    try {
      granted = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
    } catch {
      // No answer: keep what is known, so an unknown state checks again at the next status.
      return false;
    }
    noteSmartSpeedAudioAccess(granted);
    if (granted) this.syncNativeSampling();
    return granted;
  }

  /**
   * Checks access again (never asks). Android can allow it outside Spruce: system Settings,
   * split screen, or voice search's own microphone question.
   */
  refreshAudioAccess(): void {
    this.checkSmartSpeedAccess().catch(() => {});
  }

  /**
   * Checks again (never asks) while anything could read samples on Android: Smart Speed, or
   * Voice Boost, whose fallback leveler samples where native effects fail. That is known only
   * while playing, so any Voice Boost counts, paused or not started. The app calls this on a
   * return to the foreground and when its window regains focus (split screen).
   */
  refreshAudioAccessIfUsed(): void {
    if (Platform.OS !== 'android') return;
    if (this.silenceTrimmer.isEnabled() || this.voiceBoostEnabled) this.refreshAudioAccess();
  }

  /** Smart Speed can work: on, and on Android allowed to read the audio. */
  private smartSpeedWorks(): boolean {
    return smartSpeedActive({
      setting: this.silenceTrimmer.isEnabled(),
      platform: Platform.OS,
      audioAccess: getSmartSpeedAudioAccess(),
    });
  }

  async ensureAudioMode(): Promise<void> {
    if (this.audioModeConfigured) return;
    try {
      await setAudioModeAsync({
        playsInSilentMode: true,
        shouldPlayInBackground: true,
        interruptionMode: 'doNotMix',
        allowsRecording: false,
        shouldRouteThroughEarpiece: false,
      });
      configureSpokenAudioSession();
      setNativeVoiceBoostEnabled(this.voiceBoostEnabled);
      this.syncNativeSmartSpeedSampling();
      this.audioModeConfigured = true;
    } catch {
      // May fail in non-native test environments
    }
  }

  setStatusListener(cb: (status: PlaybackStatusCallbackPayload) => void): void {
    this.onStatusCallback = cb;
  }

  setSmartSpeedListener(
    cb: (savedDeltaMs: number, isTrimming: boolean) => void
  ): void {
    this.onSmartSpeedCallback = cb;
  }

  getActiveVideoPlayer(): VideoPlayer | null {
    return this.activeBackend === 'video' ? this.videoPlayer : null;
  }

  getGeneration(): number {
    return this.generation;
  }

  /** The episode the player holds now: a load in flight already owns it. */
  getActiveEpisodeId(): string | null {
    return this.activeEpisodeId;
  }

  /** Returns the episode currently loading or actively owned by this controller. */
  getCurrentOrLoadingEpisodeId(): string | null {
    return this.loadingEpisodeId ?? this.activeEpisodeId;
  }

  /**
   * Turns expo-audio's sample tap on or off from the live player state. The overrides carry a
   * state the native getters may not show yet (a play or pause that was just requested).
   */
  private syncNativeSampling(overrides: { isLoaded?: boolean; isPlaying?: boolean } = {}): void {
    const player = this.audioPlayer;
    if (!player) return;
    const canSample =
      Boolean(player.isAudioSamplingSupported) &&
      computeSamplingWanted({
        platform: Platform.OS,
        backend: this.activeBackend,
        hasActiveEpisode: this.activeEpisodeId !== null,
        isLoaded: overrides.isLoaded ?? Boolean(player.isLoaded),
        isPlaying: overrides.isPlaying ?? Boolean(player.playing),
        smartSpeed: this.silenceTrimmer.isEnabled(),
        voiceBoost: this.voiceBoostEnabled,
        nativeVoiceBoostSupported: isNativeVoiceBoostSupported(),
      });
    const access = getSmartSpeedAudioAccess();
    if (canSample && Platform.OS === 'android' && access !== true) {
      // Android expo-audio Visualizer silently no-ops without RECORD_AUDIO: NEVER cache
      // samplingActive = true until the permission is confirmed. A known answer waits for the
      // next check (app active, the switch), so statuses do not check on every tick.
      if (this.samplingActive) {
        this.samplingActive = false;
        try {
          player.setAudioSamplingEnabled(false);
        } catch {
          // ignore
        }
      }
      if (access === null) this.refreshAudioAccess();
      return;
    }
    if (canSample === this.samplingActive) return;
    this.samplingActive = canSample;
    try {
      player.setAudioSamplingEnabled(canSample);
    } catch {
      this.samplingActive = false;
    }
  }

  setVoiceBoost(enabled: boolean): void {
    this.voiceBoostEnabled = enabled;
    this.voiceBoostLeveler.setEnabled(enabled);
    setNativeVoiceBoostEnabled(enabled);
    const isCurrentlyPlaying =
      this.activeBackend === 'video'
        ? Boolean(this.videoPlayer?.playing)
        : Boolean(this.audioPlayer?.playing);
    this.syncNativeVoiceBoostActive(enabled && isCurrentlyPlaying);
    if (!enabled) {
      // The fallback leveler may have lowered the volume. Native support can change with the
      // call above, so undo it unconditionally, and keep any sleep-timer fade.
      this.fallbackLevelerEngaged = false;
      this.setVolume(fallbackLevelerVolume(this.baseVolume, 1, this.fadeFactor));
    }
    this.syncNativeSampling();
    // Like Smart Speed: access allowed while Voice Boost was off reaches its fallback leveler.
    if (enabled) this.refreshAudioAccessIfUsed();
  }

  setSmartSpeedLevel(level: SmartSpeedLevel): void {
    const previous = this.silenceTrimmer.getLevel();
    this.silenceTrimmer.setLevel(level);
    // The old preset's boost must not outlive it. reset() keeps the learned levels.
    if (this.silenceTrimmer.getLevel() !== previous) this.endSmartSpeedBoost();
  }

  setSmartSpeed(enabled: boolean): void {
    const prevTrimming = this.silenceTrimmer.getIsTrimming();
    this.silenceTrimmer.setEnabled(enabled);
    this.syncNativeSmartSpeedSampling();
    if (!enabled) {
      this.syncNativeSampling();
      if (prevTrimming && this.activeBackend === 'audio') this.applyExpectedAudioRate();
      this.onSmartSpeedCallback?.(0, false);
      return;
    }
    if (Platform.OS === 'android') {
      // Only check here: initialize(), the headless task and settings writes call this.
      this.refreshAudioAccess();
      return;
    }
    this.syncNativeSampling();
  }

  /**
   * Asks Android for the access Smart Speed needs. Only the Smart Speed switch calls this, after
   * its own explanation (so no rationale here); one request at a time, only while on screen.
   * The switch reads the saved setting first: the trimmer here can lag behind it.
   */
  async requestSmartSpeedPermission(): Promise<AudioAccessResult> {
    if (Platform.OS !== 'android') return 'granted';
    if (this.permissionRequest || AppState.currentState !== 'active') return 'denied';
    const request = { crossedBackground: false };
    this.permissionRequest = request;
    try {
      const status = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
      // A dropped request's late answer must not overwrite a newer one.
      if (this.permissionRequest !== request) return 'denied';
      const result = toAudioAccessResult(status);
      noteSmartSpeedAudioAccess(result === 'granted');
      if (result === 'granted') this.syncNativeSampling();
      return result;
    } catch {
      return 'denied';
    } finally {
      if (this.permissionRequest === request) this.permissionRequest = null;
    }
  }

  /**
   * Drops a request that was open across a trip to the background. Call it only on a switch
   * tap: Android's dialog stays on top of Spruce while it is open, so a tap means Android
   * destroyed the activity with it, and its answer never comes. True when one was dropped.
   */
  dropStrandedPermissionRequest(): boolean {
    const stranded =
      this.permissionRequest?.crossedBackground === true && AppState.currentState === 'active';
    if (stranded) this.permissionRequest = null;
    return stranded;
  }

  private ensureAudioPlayer(): AudioPlayer {
    if (!this.audioPlayer) {
      this.audioPlayer = createAudioPlayer(null, {
        updateInterval: AUDIO_UPDATE_INTERVAL_MS,
        // iOS keeps AVAudioSession active across brief pauses (15-90s) for instant AirPods/Lock
        // Screen resume, then idleSessionDeactivator deactivates after PAUSE_IDLE_DEACTIVATE_MS.
        // Android abandons audio focus immediately on pause/finish while MediaSession stays resumable.
        keepAudioSessionActive: Platform.OS === 'ios',
        allowsExternalPlayback: true,
      });
      this.audioPlayer.shouldCorrectPitch = true;

      this.audioStatusSub = this.audioPlayer.addListener(
        'playbackStatusUpdate',
        (status: AudioStatus) => {
          if (this.activeBackend !== 'audio' || !this.activeEpisodeId) return;
          // Until this generation's item is ready, a "loaded" status was built for the outgoing item.
          if (
            this.appliedAudioRateForGen !== this.generation &&
            isStaleAudioStatus(status, () => Boolean(this.audioPlayer?.currentStatus?.isLoaded))
          ) {
            return;
          }
          this.releaseFallbackLeveler();

          // Bridge calls happen only on transitions; iOS keeps its tap through pauses.
          const isEffectivelyPlaying =
            status.playing && !status.didJustFinish && !status.error;
          this.syncNativeSampling({ isLoaded: status.isLoaded, isPlaying: isEffectivelyPlaying });
          this.syncNativeSmartSpeedSampling(isEffectivelyPlaying);
          this.syncNativeVoiceBoostActive(this.voiceBoostEnabled && isEffectivelyPlaying);
          if (isEffectivelyPlaying) {
            this.intendsToPlay = true;
            this.idleSessionDeactivator.cancel();
          } else if (status.error) {
            this.intendsToPlay = false;
            this.idleSessionDeactivator.schedule(FINISH_IDLE_DEACTIVATE_MS);
          } else if (
            this.lastAudioPlaying &&
            status.isLoaded &&
            !status.isBuffering &&
            !status.didJustFinish
          ) {
            // External pause (AirPods / Lock Screen / Bluetooth disconnect)
            this.intendsToPlay = false;
            this.idleSessionDeactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
          }
          this.lastAudioPlaying = isEffectivelyPlaying;
          this.syncSmartSpeedWithStatus(status, isEffectivelyPlaying);

          // Re-apply playback rate once per generation after native preparation completes
          // so AVPlayer / ExoPlayer never reset speed set before loading finished!
          // Uses 'medium' (AVAudioTimePitchAlgorithm.timeDomain on iOS) for natural spoken-voice clarity!
          // The expected rate keeps a boost that started before this status.
          if (
            status.isLoaded &&
            this.appliedAudioRateForGen !== this.generation &&
            this.audioPlayer
          ) {
            this.appliedAudioRateForGen = this.generation;
            try {
              this.audioPlayer.shouldCorrectPitch = true;
            } catch {
              // ignore
            }
            this.applyExpectedAudioRate();
          }

          // Apply deferred seek once the stream is actually loaded
          if (
            status.isLoaded &&
            this.pendingSeekMs !== null &&
            this.pendingSeekGen === this.generation
          ) {
            const shouldPlay = this.pendingAutoPlay && !this.seekCancelled;
            const seekTarget = this.startGuard.seekTarget(
              this.generation,
              this.pendingSeekMs,
              msOf(status.duration),
              shouldPlay
            );
            const expectedGen = this.generation;
            this.pendingSeekMs = null;
            this.pendingAutoPlay = false;
            this.seekCancelled = false;
            this.audioPlayer
              ?.seekTo(seekTarget / 1000)
              .then(() => {
                if (this.generation !== expectedGen || this.seekCancelled) return;
                if (shouldPlay) {
                  configureSpokenAudioSession();
                  this.idleSessionDeactivator.cancel();
                  this.startAudioPlayback();
                  this.syncNativeSmartSpeedSampling(true);
                }
              })
              .catch(() => {
                if (this.generation !== expectedGen || this.seekCancelled) return;
                if (shouldPlay) {
                  configureSpokenAudioSession();
                  this.idleSessionDeactivator.cancel();
                  this.startAudioPlayback();
                  this.syncNativeSmartSpeedSampling(true);
                }
              });
            return;
          }

          // A start seek made before the length was known may sit at the end: move it back
          // before this status (often the finish there) reaches the store.
          const late = this.startGuard.afterStatus(this.generation, msOf(status.duration));
          if (late) {
            this.applyLateStart(late);
            return;
          }

          const didJustFinish =
            status.didJustFinish && this.appliedAudioRateForGen === this.generation;
          if (didJustFinish) {
            this.intendsToPlay = false;
            this.lastAudioPlaying = false;
            this.syncNativeSmartSpeedSampling(false);
            this.idleSessionDeactivator.schedule(FINISH_IDLE_DEACTIVATE_MS);
          }

          this.onStatusCallback?.({
            generation: this.generation,
            episodeId: this.activeEpisodeId,
            mediaType: 'audio',
            positionMs: Math.round((status.currentTime || 0) * 1000),
            durationMs: Math.round((status.duration || 0) * 1000),
            isPlaying: status.playing,
            isBuffering: status.isBuffering,
            isLoaded: status.isLoaded,
            didJustFinish,
            effectivePlaybackRate: this.silenceTrimmer.getBaseRate(),
            error: status.error,
          });
        }
      );

      this.audioSampleSub = this.audioPlayer.addListener(
        'audioSampleUpdate',
        (sample: AudioSample) => this.handleAudioSample(sample)
      );
      this.smartSpeedMeterSub = addSmartSpeedRmsListener((rms) => this.applySmartSpeedRms(rms));
    }
    return this.audioPlayer;
  }

  private isAudioPlaying(): boolean {
    return this.activeBackend === 'audio' && Boolean(this.audioPlayer?.playing);
  }

  private handleAudioSample(sample: AudioSample): void {
    if (!this.audioPlayer || !this.isAudioPlaying()) return;
    const runSmartSpeed = this.silenceTrimmer.isEnabled() && this.smartSpeedMeterSub === null;
    const runFallbackLeveler = this.voiceBoostEnabled && !isNativeVoiceBoostSupported();
    if (!runSmartSpeed && !runFallbackLeveler) return;

    const rms = computePcmRms(sample.channels);
    if (runFallbackLeveler && rms !== null) {
      const { targetLinearGain } = this.voiceBoostLeveler.processRms(rms);
      const targetVol = fallbackLevelerVolume(this.baseVolume, targetLinearGain, this.fadeFactor);
      if (Math.abs(targetVol - this.lastVolume) >= 0.02) {
        this.audioPlayer.volume = targetVol;
        this.lastVolume = targetVol;
        this.fallbackLevelerEngaged = true;
      }
    }
    // An empty buffer still reaches Smart Speed: it ends a silent run.
    if (runSmartSpeed) this.applySmartSpeedRms(rms);
  }

  /**
   * Undoes the fallback leveler's volume once it stops: Voice Boost turned off, or Android
   * attached the native effects late (its session id arrives after the player is created).
   */
  private releaseFallbackLeveler(): void {
    if (!this.fallbackLevelerEngaged) return;
    if (this.voiceBoostEnabled && !isNativeVoiceBoostSupported()) return;
    this.fallbackLevelerEngaged = false;
    this.voiceBoostLeveler.reset();
    this.setVolume(fallbackLevelerVolume(this.baseVolume, 1, this.fadeFactor));
  }

  /** Feeds one loudest-channel RMS level (null: empty buffer) to Smart Speed, from either source. */
  private applySmartSpeedRms(rms: number | null): void {
    if (!this.audioPlayer || !this.silenceTrimmer.isEnabled() || !this.isAudioPlaying()) return;
    // Frames during a rebuffer (zeros from a stalled Visualizer) must not build a silent run.
    if (this.smartSpeedAwaitsPlayback) return;
    const nowMs = smartSpeedNowMs();
    this.retryRefusedRate(nowMs);
    const { nextRate, isTrimming, savedDeltaMs } = this.silenceTrimmer.processRms(rms, nowMs);
    // A refused boost ends the trim in applyExpectedAudioRate: none happened, so none is counted.
    if (nextRate !== null && !this.applyExpectedAudioRate(nowMs) && isTrimming) return;
    if (savedDeltaMs > 0 || nextRate !== null) {
      this.onSmartSpeedCallback?.(savedDeltaMs, isTrimming);
    }
  }

  /**
   * Keeps Smart Speed in step with a player status. A paused, finished or failed item ends the
   * boost and the silent run (the same predicate as the sampling). So does a rebuffer: Android
   * reports `playing` while it buffers, and nothing plays then. Frames wait for real playback.
   * So does a position jump: the audio after it has nothing to do with the silence before.
   */
  private syncSmartSpeedWithStatus(status: AudioStatus, isEffectivelyPlaying: boolean): void {
    const isStalled = status.isBuffering || !status.isLoaded;
    const isAdvancing = isEffectivelyPlaying && !isStalled;
    const hasJumped = this.notePositionJump(status, isAdvancing);
    const wasAwaitingPlayback = this.smartSpeedAwaitsPlayback;
    if (isStalled) this.smartSpeedAwaitsPlayback = true;
    else if (isEffectivelyPlaying) this.smartSpeedAwaitsPlayback = false;
    if (!isAdvancing) {
      this.endBoostForStatus();
      return;
    }
    // One rate call at most: a restore that worked sets the expected rate.
    if (hasJumped && this.endBoostForStatus()) return;
    // With Smart Speed off, statuses leave the rate alone, as before Smart Speed: an external
    // controller (Android Auto, a media key, Siri) may set it. A refused change still retries,
    // and every rate write is checked until a playing status shows it.
    // Smart Speed that cannot work (Android without audio access) leaves the rate alone too.
    const ownsRate = this.smartSpeedWorks() || this.pendingBaseRate || this.rateUnconfirmed;
    if (wasAwaitingPlayback) {
      // iOS writes the rate only while playing, and AVPlayer resumes at its requested rate,
      // which can be an old boost. Once per rebuffer; the first loaded status re-applies below.
      // Later statuses confirm the write.
      const reappliesBelow = status.isLoaded && this.appliedAudioRateForGen !== this.generation;
      if (ownsRate && !reappliesBelow) this.applyExpectedAudioRate();
      return;
    }
    // First the stall check: a boost it ends must not be applied again by the reconcile.
    this.wakeSmartSpeedIfMeterStalled();
    if (ownsRate) this.reconcileAudioRate(status.playbackRate);
  }

  /** Ends any boost and the silent run; keeps the cooldown. True when it restored the rate. */
  private endBoostForStatus(): boolean {
    const { restoreRate } = this.silenceTrimmer.reset();
    if (restoreRate === null) return false;
    this.onSmartSpeedCallback?.(0, false);
    return this.applyExpectedAudioRate();
  }

  /**
   * Records this status's position and reports a jump: a loaded status more than
   * `POSITION_JUMP_MS` from where the last one said playback would be. A lock-screen skip or
   * scrub seeks the native player directly, without `seekToMs()`.
   */
  private notePositionJump(status: AudioStatus, isAdvancing: boolean): boolean {
    const previous = this.lastStatusPosition;
    const positionMs = status.currentTime * 1000;
    if (!status.isLoaded || !Number.isFinite(positionMs)) {
      this.lastStatusPosition = null;
      return false;
    }
    const nowMs = smartSpeedNowMs();
    const reportedRate = status.playbackRate;
    const rate = Number.isFinite(reportedRate) && reportedRate > 0
      ? reportedRate
      : this.silenceTrimmer.getTargetRate();
    this.lastStatusPosition = { positionMs, atMs: nowMs, rate: isAdvancing ? rate : 0 };
    if (previous === null) return false;
    const expectedMs = previous.positionMs + (nowMs - previous.atMs) * previous.rate;
    return Math.abs(positionMs - expectedMs) > POSITION_JUMP_MS;
  }

  /**
   * Ends a Smart Speed boost when levels stop while audio plays (iOS tap gone after a route
   * change, Android Visualizer released). Runs on status updates: they keep arriving in the
   * background, where JS timers do not run on Android.
   */
  private wakeSmartSpeedIfMeterStalled(): void {
    const decision = this.silenceTrimmer.wakeForStall(smartSpeedNowMs());
    if (decision === null) return;
    if (decision.nextRate !== null) this.applyExpectedAudioRate();
    this.onSmartSpeedCallback?.(decision.savedDeltaMs, false);
  }

  /**
   * Ends any Smart Speed boost on the player. `seek` also clears the post-wake cooldown (a new
   * position); `episode` also forgets the learned levels.
   */
  private endSmartSpeedBoost(scope: 'timing' | 'seek' | 'episode' = 'timing'): void {
    const trimmer = this.silenceTrimmer;
    const { restoreRate } =
      scope === 'episode'
        ? trimmer.resetForNewEpisode()
        : scope === 'seek'
          ? trimmer.resetForSeek()
          : trimmer.reset();
    if (restoreRate !== null) this.applyExpectedAudioRate();
    this.onSmartSpeedCallback?.(0, false);
  }

  /**
   * Sets the rate the audio player should have now: the boost while trimming, else the base
   * rate. This is the only audio rate write (speed setting, preset, boost, restore, load), and
   * the next playing status that shows the rate confirms it. A refused boost ends the trim.
   * Any refusal is retried, or speech could stay fast.
   */
  private applyExpectedAudioRate(nowMs = smartSpeedNowMs()): boolean {
    if (!this.audioPlayer) return false;
    try {
      this.audioPlayer.setPlaybackRate(this.silenceTrimmer.getTargetRate(), 'medium');
      this.rateUnconfirmed = true;
      this.pendingBaseRate = false;
      return true;
    } catch {
      if (this.silenceTrimmer.getIsTrimming()) {
        this.silenceTrimmer.boostFailed(nowMs);
        this.onSmartSpeedCallback?.(0, false);
      }
      this.pendingBaseRate = true;
      return false;
    }
  }

  /**
   * Puts the expected rate back when a status shows another one: a refused change, a write
   * that iOS cached while it waited, or an iOS media-services reset that restored an old boost.
   * Without a reported rate, retries a refusal.
   */
  private reconcileAudioRate(reportedRate: number | undefined): void {
    const isReported = typeof reportedRate === 'number' && Number.isFinite(reportedRate);
    const isOff = isReported ? this.differsFromTargetRate(reportedRate) : this.pendingBaseRate;
    if (isOff) this.correctAudioRate();
    else if (isReported) this.confirmAudioRate();
  }

  /**
   * A status at the expected rate settles a refusal and, once no boost runs, a write. It may have
   * been queued before the write, so the live player decides: it must play at the expected rate.
   * Read only here, while a flag is set: Android reads these properties on the main thread.
   */
  private confirmAudioRate(): void {
    const confirmsWrite = this.rateUnconfirmed && !this.silenceTrimmer.getIsTrimming();
    if (!this.pendingBaseRate && !confirmsWrite) return;
    const liveRate = this.liveAudioRate();
    if (liveRate === null) return; // waiting, paused or unreadable: a later status decides
    if (this.differsFromTargetRate(liveRate)) {
      this.correctAudioRate();
      return;
    }
    this.pendingBaseRate = false;
    if (confirmsWrite) this.rateUnconfirmed = false;
  }

  /**
   * The rate the audio player plays at now; null unless it plays. iOS `playing` is false while
   * AVPlayer waits, and `playbackRate` is the real rate only while it plays.
   */
  private liveAudioRate(): number | null {
    try {
      if (!this.audioPlayer?.playing) return null;
      const rate = this.audioPlayer.playbackRate;
      return Number.isFinite(rate) ? rate : null;
    } catch {
      return null;
    }
  }

  private differsFromTargetRate(rate: number): boolean {
    return Math.abs(rate - this.silenceTrimmer.getTargetRate()) > RATE_MATCH_TOLERANCE;
  }

  /** Applies the expected rate, unless the lost boost it would apply ends instead. */
  private correctAudioRate(): void {
    if (!this.endLostBoost()) this.applyExpectedAudioRate();
  }

  /**
   * The player lost a boost (whatever rate it reports). Ends it, as a gap wake does, instead of
   * applying it again, when no level came for `TRIM_LEVEL_GAP_MS` (the meter may have stopped
   * on speech) or it reached `MAX_BOOST_MS`. True when it ended one.
   */
  private endLostBoost(): boolean {
    const decision = this.silenceTrimmer.wakeForLostBoost(smartSpeedNowMs());
    if (decision === null) return false;
    if (decision.nextRate !== null) this.applyExpectedAudioRate();
    this.onSmartSpeedCallback?.(decision.savedDeltaMs, false);
    return true;
  }

  /** Retries a refused rate on the meter's clock, so a refused restore lasts about 250 ms. */
  private retryRefusedRate(nowMs: number): void {
    if (!this.pendingBaseRate || this.silenceTrimmer.getIsTrimming()) return;
    if (nowMs - this.lastRateRetryAtMs < RATE_RETRY_INTERVAL_MS) return;
    this.lastRateRetryAtMs = nowMs;
    this.applyExpectedAudioRate(nowMs);
  }

  /** Every native audio play goes through here: a refused restore must not resume at a boost. */
  private startAudioPlayback(): void {
    if (!this.audioPlayer) return;
    if (this.pendingBaseRate) this.applyExpectedAudioRate();
    this.audioPlayer.play();
  }

  private ensureVideoPlayer(): VideoPlayer {
    if (!this.videoPlayer) {
      const vp = createVideoPlayer(null);
      vp.preservesPitch = true;
      vp.allowsExternalPlayback = true;
      vp.staysActiveInBackground = true;
      vp.showNowPlayingNotification = true;
      vp.timeUpdateEventInterval = 0;
      this.lastVideoTimeUpdateInterval = 0;
      this.videoPlayer = vp;

      const emitVideoStatus = (didJustFinish = false, errorMsg: string | null = null) => {
        if (this.activeBackend !== 'video' || !this.activeEpisodeId || !this.videoPlayer) {
          return;
        }
        // Events before the new item is in the player describe the outgoing video.
        const gate = {
          generation: this.generation,
          sourceGeneration: this.videoSourceGen,
          swapGeneration: this.videoSwapGen,
          waitsForItemSwap: Platform.OS === 'ios',
        };
        if (!acceptVideoEvent(gate)) return;
        const videoPlayingNow =
          Boolean(this.videoPlayer.playing) && !didJustFinish && errorMsg === null;
        this.syncVideoTimeUpdateInterval(videoPlayingNow);
        if (videoPlayingNow) {
          this.intendsToPlay = true;
          this.idleSessionDeactivator.cancel();
        } else if (didJustFinish || errorMsg !== null) {
          this.intendsToPlay = false;
          this.idleSessionDeactivator.schedule(FINISH_IDLE_DEACTIVATE_MS);
        } else if (this.lastVideoPlaying && this.videoPlayer.status !== 'loading') {
          this.intendsToPlay = false;
          this.idleSessionDeactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
        }
        this.lastVideoPlaying = videoPlayingNow;
        // expo-video handles notification, lock-screen and Bluetooth pauses natively.
        this.syncNativeVoiceBoostActive(
          videoVoiceBoostActive({
            voiceBoostEnabled: this.voiceBoostEnabled,
            isPlaying: this.videoPlayer.playing,
            finished: didJustFinish,
            failed: errorMsg !== null,
          })
        );
        const isLoaded = this.videoPlayer.status === 'readyToPlay';

        if (
          isLoaded &&
          this.pendingSeekMs !== null &&
          this.pendingSeekGen === this.generation
        ) {
          const shouldPlay = this.pendingAutoPlay && !this.seekCancelled;
          const seekTarget = this.startGuard.seekTarget(
            this.generation,
            this.pendingSeekMs,
            msOf(this.videoPlayer.duration),
            shouldPlay
          );
          this.pendingSeekMs = null;
          this.pendingAutoPlay = false;
          try {
            this.videoPlayer.currentTime = seekTarget / 1000;
          } catch {
            // ignore
          }
          if (shouldPlay) {
            this.idleSessionDeactivator.cancel();
            this.videoPlayer.play();
            this.syncVideoTimeUpdateInterval(true);
            if (this.pendingVideoPlaybackRate !== null) {
              this.videoPlayer.preservesPitch = true;
              this.videoPlayer.playbackRate = this.pendingVideoPlaybackRate;
              this.pendingVideoPlaybackRate = null;
            }
          } else {
            this.videoPlayer.pause();
            this.lastVideoPlaying = false;
            this.syncVideoTimeUpdateInterval(false);
            this.idleSessionDeactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
          }
          return;
        }

        const late = this.startGuard.afterStatus(this.generation, msOf(this.videoPlayer.duration));
        if (late) {
          this.applyLateStart(late);
          return;
        }

        this.onStatusCallback?.({
          generation: this.generation,
          episodeId: this.activeEpisodeId,
          mediaType: 'video',
          positionMs: Math.round((this.videoPlayer.currentTime || 0) * 1000),
          durationMs: Math.round((this.videoPlayer.duration || 0) * 1000),
          isPlaying: this.videoPlayer.playing,
          isBuffering: this.videoPlayer.status === 'loading',
          isLoaded,
          didJustFinish,
          effectivePlaybackRate: this.videoPlayer.playbackRate || 1.0,
          error: errorMsg,
        });
      };

      this.videoSubs.push(
        vp.addListener('timeUpdate', () => emitVideoStatus(false)),
        vp.addListener('playingChange', () => emitVideoStatus(false)),
        vp.addListener('statusChange', ({ status, error }) => {
          emitVideoStatus(
            false,
            status === 'error' ? error?.message ?? 'Video playback error' : null
          );
        }),
        vp.addListener('playToEnd', () => emitVideoStatus(true)),
        vp.addListener('sourceChange', ({ source }) => {
          // A late swap of an earlier video must not open the gate for the current one.
          if (isSameVideoSource(this.expectedVideoUri, source)) this.videoSwapGen = this.generation;
        })
      );
      this.emitVideoStatusNow = () => emitVideoStatus(false);
    }
    return this.videoPlayer;
  }

  async loadAndPlay(params: {
    episode: Episode;
    podcast: Podcast | undefined;
    feedPassword?: string;
    startPositionMs: number;
    playbackRate: number;
    skipForwardSeconds: number;
    skipBackwardSeconds: number;
    autoPlay: boolean;
    showLockScreenArtwork?: boolean;
    remoteMediaSkip?: boolean;
    volumeAdjustment?: number;
    smartSpeed?: boolean;
    smartSpeedLevel?: SmartSpeedLevel;
    voiceBoost?: boolean;
    overrideMediaUrl?: string;
    overrideMediaType?: MediaType;
    /** The start to check once the player measures the stream (`startCheckFor`). */
    startCheck?: StartCheck | null;
  }): Promise<LoadResult> {
    const gen = ++this.generation;
    this.startGuard.begin(gen, params.startCheck ?? null);
    this.loadingEpisodeId = params.episode.id;
    this.seekCancelled = false;
    this.idleSessionDeactivator.cancel();
    try {
      await this.ensureAudioMode();
    } catch (err) {
      if (this.generation === gen) this.loadingEpisodeId = null;
      throw err;
    }
    if (this.generation !== gen) {
      return {
        generation: gen,
        effectiveRate: params.playbackRate,
        superseded: true,
        playingLocal: false,
      };
    }
    const effectiveAutoPlay = params.autoPlay && !this.seekCancelled;
    this.intendsToPlay = effectiveAutoPlay;
    // Before the episode id changes, and before setEnabled(false) could swallow the restore.
    // A reload of the same episode (download or stream-cache handoff, headless resume) keeps
    // the learned levels.
    this.endSmartSpeedBoost(this.activeEpisodeId !== params.episode.id ? 'episode' : 'seek');
    this.lastStatusPosition = null;
    this.smartSpeedAwaitsPlayback = false;
    this.rateUnconfirmed = false;
    this.activeEpisodeId = params.episode.id;
    this.loadingEpisodeId = null;
    if (params.volumeAdjustment !== undefined) {
      this.baseVolume = volumeFromAdjustment(params.volumeAdjustment);
    }
    if (params.smartSpeed !== undefined) {
      this.silenceTrimmer.setEnabled(params.smartSpeed);
    }
    if (params.smartSpeedLevel !== undefined) {
      this.silenceTrimmer.setLevel(params.smartSpeedLevel);
    }
    if (params.voiceBoost !== undefined) {
      this.voiceBoostEnabled = params.voiceBoost;
      this.voiceBoostLeveler.setEnabled(params.voiceBoost);
      setNativeVoiceBoostEnabled(params.voiceBoost);
    }
    // A show's own Voice Boost or Smart Speed may start sampling: an old denial checks again.
    if (getSmartSpeedAudioAccess() !== true) this.refreshAudioAccessIfUsed();
    this.voiceBoostLeveler.reset();
    this.pendingVideoPlaybackRate = null;
    this.lastVolume = this.baseVolume;

    const effectiveMediaType: MediaType =
      params.overrideMediaType ?? params.episode.mediaType;
    const useLocal = isLocalPlaybackSource({
      downloadStatus: params.episode.downloadStatus,
      localFileExists: localFileExists(params.episode.localFileUri),
      overrideMediaUrl: params.overrideMediaUrl,
    });

    const uri =
      params.overrideMediaUrl ??
      (useLocal ? params.episode.localFileUri! : params.episode.mediaUrl);
    const headers: Record<string, string> = {};
    if (!useLocal) {
      const auth = buildScopedBasicAuthHeader(
        uri,
        params.podcast?.feedUrl,
        params.podcast?.settings.username,
        params.feedPassword
      );
      if (auth) headers.Authorization = auth;
    }

    const showArtwork = params.showLockScreenArtwork !== false;
    const artworkUrl = showArtwork
      ? resolveEpisodeArtwork(params.episode, params.podcast)
      : undefined;
    const remoteSkip = params.remoteMediaSkip !== false;

    if (effectiveMediaType === 'video') {
      if (this.audioPlayer) {
        this.audioPlayer.pause();
        this.lastAudioPlaying = false;
        try {
          this.audioPlayer.clearLockScreenControls();
        } catch {
          // ignore
        }
      }
      this.activeBackend = 'video';
      this.syncNativeSampling();
      this.syncNativeSmartSpeedSampling(false);
      const vp = this.ensureVideoPlayer();
      this.targetVoiceBoost(vp);
      vp.pause();
      this.lastVideoPlaying = false;
      this.syncVideoTimeUpdateInterval(false);
      vp.volume = this.baseVolume;
      vp.showNowPlayingNotification = true;
      const clampedRate = Math.min(
        VIDEO_MAX_SPEED,
        Math.max(AUDIO_MIN_SPEED, params.playbackRate)
      );
      vp.preservesPitch = true;

      this.pendingSeekMs = params.startPositionMs > 0 ? params.startPositionMs : null;
      this.pendingSeekGen = gen;
      this.pendingAutoPlay = effectiveAutoPlay;

      const sourceMime = (
        params.overrideMediaUrl
          ? params.episode.alternateMimeType ?? ''
          : params.episode.mimeType
      ).toLowerCase();
      const contentType =
        sourceMime === 'application/x-mpegurl' ||
        sourceMime === 'application/vnd.apple.mpegurl' ||
        /\.m3u8(\?|$)/i.test(uri)
          ? ('hls' as const)
          : sourceMime === 'application/dash+xml' || /\.mpd(\?|$)/i.test(uri)
            ? ('dash' as const)
            : ('auto' as const);

      this.expectedVideoUri = uri;
      this.videoHasMediaItem = true;
      try {
        await vp.replaceAsync({
          uri,
          contentType,
          headers: Object.keys(headers).length > 0 ? headers : undefined,
          metadata: {
            title: params.episode.title,
            artist: params.podcast?.title || 'Spruce',
            artwork: artworkUrl,
          },
        });
      } catch (err) {
        this.abandonFailedLoad(gen);
        throw err;
      }

      if (this.generation !== gen) {
        if (this.activeEpisodeId === null || this.activeBackend !== 'video') {
          this.clearVideoMediaItem(vp, true);
        }
        return { generation: gen, effectiveRate: clampedRate, superseded: true, playingLocal: false };
      }
      this.videoSourceGen = gen;
      this.armVideoSwapFallback(gen);

      // Defer setting vp.playbackRate until play() — on iOS AVPlayer, setting playbackRate > 0 triggers playback!
      vp.preservesPitch = true;
      this.pendingVideoPlaybackRate = clampedRate;

      if (this.pendingSeekMs !== null && vp.status === 'readyToPlay') {
        const target = this.startGuard.seekTarget(gen, this.pendingSeekMs, msOf(vp.duration), this.pendingAutoPlay);
        vp.currentTime = target / 1000;
        this.pendingSeekMs = null;
      }
      if (this.pendingAutoPlay && this.pendingSeekMs === null && !this.seekCancelled) {
        notePlaybackSessionClaim();
        this.idleSessionDeactivator.cancel();
        vp.play();
        this.syncVideoTimeUpdateInterval(true);
        vp.playbackRate = clampedRate;
        this.pendingVideoPlaybackRate = null;
        this.syncNativeVoiceBoostActive(this.voiceBoostEnabled);
        this.pendingAutoPlay = false;
      } else {
        vp.pause();
        this.lastVideoPlaying = false;
        this.syncVideoTimeUpdateInterval(false);
        this.syncNativeVoiceBoostActive(false);
        if (!this.pendingAutoPlay) {
          this.idleSessionDeactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
        }
      }

      return { generation: gen, effectiveRate: clampedRate, superseded: false, playingLocal: useLocal };
    }

    // Audio backend path — ensure iOS AVAudioSession stays in .spokenAudio mode for speech clarity
    if (effectiveAutoPlay) {
      configureSpokenAudioSession();
    }
    if (this.videoPlayer) {
      this.clearVideoMediaItem(this.videoPlayer);
    }
    this.activeBackend = 'audio';
    this.syncNativeSmartSpeedSampling(false);
    const player = this.ensureAudioPlayer();
    this.targetVoiceBoost(player);
    player.volume = this.baseVolume;

    const clampedRate = Math.min(
      AUDIO_MAX_SPEED,
      Math.max(AUDIO_MIN_SPEED, params.playbackRate)
    );
    this.silenceTrimmer.setBaseRate(clampedRate);
    this.pendingSeekMs = params.startPositionMs > 0 ? params.startPositionMs : null;
    this.pendingSeekGen = gen;
    this.pendingAutoPlay = effectiveAutoPlay;
    this.appliedAudioRateForGen = 0;

    const source =
      Object.keys(headers).length > 0
        ? { uri, headers, name: params.episode.title }
        : { uri, name: params.episode.title };

    // Pause before replace() so iOS expo-audio never captures wasPlaying=true and auto-resumes over pause/seek!
    try {
      player.pause();
    } catch {
      // ignore
    }
    try {
      player.replace(source);
    } catch (err) {
      this.abandonFailedLoad(gen);
      throw err;
    }
    this.applyPlaybackRate(clampedRate);

    try {
      player.setActiveForLockScreen(
        true,
        {
          title: params.episode.title,
          artist: params.podcast?.author || params.podcast?.title || 'Spruce',
          albumTitle: params.podcast?.title || 'Spruce',
          artworkUrl,
        },
        {
          showSeekForward: remoteSkip,
          showSeekBackward: remoteSkip,
          showNextTrack: false,
          showPreviousTrack: false,
          seekForwardIntervalSeconds: params.skipForwardSeconds,
          seekBackwardIntervalSeconds: params.skipBackwardSeconds,
        }
      );
    } catch {
      // Ignore in non-native environments
    }

    if (player.isLoaded) {
      if (this.pendingSeekMs !== null) {
        const target = this.startGuard.seekTarget(gen, this.pendingSeekMs, msOf(player.duration), this.pendingAutoPlay);
        this.pendingSeekMs = null;
        try {
          await player.seekTo(target / 1000);
        } catch {
          // ignore
        }
        if (this.generation !== gen) {
          return { generation: gen, effectiveRate: clampedRate, superseded: true, playingLocal: false };
        }
      }
      if (this.pendingAutoPlay) {
        this.pendingAutoPlay = false;
        this.idleSessionDeactivator.cancel();
        this.startAudioPlayback();
        this.syncNativeSampling({ isPlaying: true });
        this.syncNativeSmartSpeedSampling(true);
      } else {
        this.lastAudioPlaying = false;
        this.syncNativeSampling({ isPlaying: false });
        this.syncNativeSmartSpeedSampling(false);
        this.idleSessionDeactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
      }
    } else if (this.pendingAutoPlay && this.pendingSeekMs === null) {
      this.pendingAutoPlay = false;
      this.idleSessionDeactivator.cancel();
      this.startAudioPlayback();
      this.syncNativeSampling({ isPlaying: true });
      this.syncNativeSmartSpeedSampling(true);
    } else {
      this.lastAudioPlaying = false;
      this.syncNativeSampling({ isPlaying: false });
      this.syncNativeSmartSpeedSampling(false);
      if (!this.pendingAutoPlay) {
        this.idleSessionDeactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
      }
    }

    return { generation: gen, effectiveRate: clampedRate, superseded: false, playingLocal: useLocal };
  }

  /** If expo-video never reports the expected swap, stop dropping the new video's events. */
  private armVideoSwapFallback(gen: number): void {
    if (Platform.OS !== 'ios' || this.videoSwapGen === gen) return;
    setTimeout(() => {
      if (this.generation !== gen || this.videoSwapGen === gen) return;
      this.videoSwapGen = gen;
      this.emitVideoStatusNow?.();
    }, VIDEO_SWAP_FALLBACK_MS);
  }

  /** A failed replace must not leave the controller owning an episode the store never loaded. */
  private abandonFailedLoad(gen: number): void {
    if (this.generation !== gen) return;
    this.generation++;
    this.activeEpisodeId = null;
    this.loadingEpisodeId = null;
    this.pendingSeekMs = null;
    this.startGuard.cancel();
    this.pendingAutoPlay = false;
    this.intendsToPlay = false;
    this.lastAudioPlaying = false;
    this.lastVideoPlaying = false;
    try {
      if (this.activeBackend === 'video' && this.videoPlayer) {
        this.clearVideoMediaItem(this.videoPlayer, true);
      } else {
        this.audioPlayer?.pause();
      }
    } catch {
      // ignore
    }
    // Later player events are ignored (no active episode), so release native processing now.
    this.syncNativeSampling();
    this.syncNativeSmartSpeedSampling(false);
    this.syncNativeVoiceBoostActive(false);
    this.idleSessionDeactivator.deactivateNow();
  }

  private fadedBaseVolume(): number {
    return this.baseVolume * this.fadeFactor;
  }

  play(): void {
    this.intendsToPlay = true;
    // A new Play supersedes an earlier Pause, so a deferred seek may resume playback again.
    this.seekCancelled = false;
    this.idleSessionDeactivator.cancel();
    const targetVolume = this.fadedBaseVolume();
    if (this.activeBackend === 'video') {
      if (!this.videoPlayer) return;
      if (this.lastVolume < targetVolume) {
        this.videoPlayer.volume = targetVolume;
        this.lastVolume = targetVolume;
      }
      notePlaybackSessionClaim();
      this.videoPlayer.play();
      this.syncVideoTimeUpdateInterval(true);
      this.syncNativeSmartSpeedSampling(false);
      if (this.pendingVideoPlaybackRate !== null) {
        this.videoPlayer.preservesPitch = true;
        this.videoPlayer.playbackRate = this.pendingVideoPlaybackRate;
        this.pendingVideoPlaybackRate = null;
      }
      this.syncNativeVoiceBoostActive(this.voiceBoostEnabled);
      return;
    }
    if (!this.audioPlayer) return;
    configureSpokenAudioSession();
    if (this.lastVolume < targetVolume) {
      this.audioPlayer.volume = targetVolume;
      this.lastVolume = targetVolume;
    }
    this.startAudioPlayback();
    this.syncNativeVoiceBoostActive(this.voiceBoostEnabled);
    this.syncNativeSampling({ isPlaying: true });
    this.syncNativeSmartSpeedSampling(true);
  }

  pause(options?: { deactivateImmediately?: boolean }): void {
    // Always cancel pending autoplay & in-flight seek autoplay so a loading track never starts after Pause!
    this.pendingAutoPlay = false;
    this.intendsToPlay = false;
    this.seekCancelled = true;
    this.lastAudioPlaying = false;
    this.lastVideoPlaying = false;
    // iOS keeps the tap (and its Voice Boost AGC) through a pause; Android stops its Visualizer.
    this.syncNativeSampling({ isPlaying: false });
    this.syncNativeSmartSpeedSampling(false);
    this.syncNativeVoiceBoostActive(false);
    this.syncVideoTimeUpdateInterval(false);
    this.endSmartSpeedBoost();
    if (this.activeBackend === 'video') {
      this.videoPlayer?.pause();
    } else {
      this.audioPlayer?.pause();
    }
    if (options?.deactivateImmediately) {
      this.idleSessionDeactivator.deactivateNow();
    } else {
      this.idleSessionDeactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
    }
  }

  stopAndClear(): void {
    // Before the episode is cleared: status updates without one skip every later recovery.
    this.endSmartSpeedBoost();
    this.smartSpeedAwaitsPlayback = false;
    this.rateUnconfirmed = false;
    this.generation++;
    this.activeEpisodeId = null;
    this.loadingEpisodeId = null;
    this.pendingSeekMs = null;
    this.startGuard.cancel();
    this.pendingAutoPlay = false;
    this.intendsToPlay = false;
    this.lastAudioPlaying = false;
    this.lastVideoPlaying = false;
    this.pendingVideoPlaybackRate = null;
    this.syncNativeSampling();
    this.syncNativeSmartSpeedSampling(false);
    this.syncNativeVoiceBoostActive(false);
    this.voiceBoostLeveler.reset();
    this.audioPlayer?.pause();
    if (this.videoPlayer) {
      this.clearVideoMediaItem(this.videoPlayer);
    }
    try {
      this.audioPlayer?.clearLockScreenControls();
    } catch {
      // ignore
    }
    this.idleSessionDeactivator.deactivateNow();
  }

  /**
   * Seeks the player. True once the player took the seek, or keeps it for when it has loaded;
   * false when there is no player or the native seek failed. A failed native seek answers
   * false rather than rejecting, so a caller that only seeks needs no catch, and one that
   * tracks its seek (`seekPlayer`) reads the answer.
   */
  async seekToMs(positionMs: number): Promise<boolean> {
    // The caller chose this place: the load's start check no longer applies.
    this.startGuard.cancel();
    const clampedSec = Math.max(0, positionMs / 1000);
    const { restoreRate } = this.silenceTrimmer.resetForSeek();
    this.onSmartSpeedCallback?.(0, false);
    if (restoreRate !== null && this.activeBackend === 'audio') this.applyExpectedAudioRate();
    // A seek of our own is no jump to detect: the next status starts a new position baseline.
    this.lastStatusPosition = null;
    if (this.activeBackend === 'video') {
      if (!this.videoPlayer) return false;
      if (this.videoPlayer.status !== 'readyToPlay') {
        // expo-video reports 'loading' while rebuffering: keep playing after the deferred seek.
        this.deferSeek(positionMs);
        return true;
      }
      this.pendingSeekMs = null;
      try {
        this.videoPlayer.currentTime = clampedSec;
        return true;
      } catch {
        return false;
      }
    }
    if (!this.audioPlayer) return false;
    if (!this.audioPlayer.isLoaded) {
      this.deferSeek(positionMs);
      return true;
    }
    this.pendingSeekMs = null;
    try {
      await this.audioPlayer.seekTo(clampedSec);
      return true;
    } catch {
      return false;
    }
  }

  /** Moves a start that sat past the measured end back, and plays on when the load meant to. */
  private applyLateStart(late: LateStartCorrection): void {
    const gen = this.generation;
    const play = late.play && !this.seekCancelled;
    const resume = () => {
      if (play && this.generation === gen && !this.seekCancelled) this.play();
    };
    if (this.activeBackend === 'video') {
      if (this.videoPlayer) this.videoPlayer.currentTime = late.startMs / 1000;
      resume();
      return;
    }
    this.audioPlayer?.seekTo(late.startMs / 1000).catch(() => {}).then(resume);
  }

  /**
   * Where load `gen` started instead of its checked start, once; undefined when it kept it.
   * The store asks with each status it accepts: a status before it committed the load would lose it.
   */
  takeStartCorrection(gen: number): number | undefined {
    return this.startGuard.takeReport(gen);
  }

  /** Keeps a seek for when the player has loaded, and plays on after it if it was playing. */
  private deferSeek(positionMs: number): void {
    this.pendingSeekMs = Math.max(0, positionMs);
    this.pendingSeekGen = this.generation;
    this.pendingAutoPlay ||= this.intendsToPlay && !this.seekCancelled;
  }

  applyPlaybackRate(rate: number): number {
    if (this.activeBackend === 'video') {
      const clamped = Math.min(VIDEO_MAX_SPEED, Math.max(AUDIO_MIN_SPEED, rate));
      if (this.videoPlayer) {
        this.videoPlayer.preservesPitch = true;
        if (this.videoPlayer.playing) {
          this.videoPlayer.playbackRate = clamped;
          this.pendingVideoPlaybackRate = null;
        } else {
          this.pendingVideoPlaybackRate = clamped;
        }
      }
      return clamped;
    }
    const clamped = Math.min(AUDIO_MAX_SPEED, Math.max(AUDIO_MIN_SPEED, rate));
    this.silenceTrimmer.setBaseRate(clamped);
    this.silenceTrimmer.reset();
    this.onSmartSpeedCallback?.(0, false);
    if (this.audioPlayer) {
      this.audioPlayer.shouldCorrectPitch = true;
      // A refusal is retried on the next status, or a boost could stay on.
      this.applyExpectedAudioRate();
    }
    return clamped;
  }

  setVolumeAdjustment(adjustment: number): void {
    this.baseVolume = volumeFromAdjustment(adjustment);
    this.setVolume(this.baseVolume);
  }

  setUserVolume(volume: number): void {
    const clamped = Math.min(1, Math.max(0, volume));
    this.baseVolume = clamped;
    this.setVolume(clamped);
  }

  getBaseVolume(): number {
    return this.baseVolume;
  }

  restoreBaseVolume(): void {
    this.fadeFactor = 1;
    this.setVolume(this.baseVolume);
  }

  /** Sleep-timer fade: 1 = full volume. Also scales the fallback voice leveler. */
  setFadeFactor(factor: number): void {
    this.fadeFactor = Math.min(1, Math.max(0, factor));
    this.setVolume(fallbackLevelerVolume(this.baseVolume, 1, this.fadeFactor));
  }

  setVolume(volume: number): void {
    const v = Math.min(1, Math.max(0, volume));
    this.lastVolume = v;
    if (this.videoPlayer) this.videoPlayer.volume = v;
    if (this.audioPlayer) this.audioPlayer.volume = v;
  }

  updateLockScreenOptions(
    episode: Episode,
    podcast: Podcast | undefined,
    skipForwardSeconds: number,
    skipBackwardSeconds: number,
    options?: {
      showLockScreenArtwork?: boolean;
      remoteMediaSkip?: boolean;
    }
  ): void {
    const showArtwork = options?.showLockScreenArtwork !== false;
    const remoteSkip = options?.remoteMediaSkip !== false;
    const artworkUrl = showArtwork
      ? resolveEpisodeArtwork(episode, podcast)
      : undefined;

    if (this.activeBackend === 'video') {
      if (this.videoPlayer) {
        try {
          this.videoPlayer.showNowPlayingNotification = remoteSkip || showArtwork;
        } catch {
          // ignore
        }
      }
      return;
    }

    if (!this.audioPlayer) return;
    try {
      this.audioPlayer.setActiveForLockScreen(
        true,
        {
          title: episode.title,
          artist: podcast?.author || podcast?.title || 'Spruce',
          albumTitle: podcast?.title || 'Spruce',
          artworkUrl,
        },
        {
          showSeekForward: remoteSkip,
          showSeekBackward: remoteSkip,
          showNextTrack: false,
          showPreviousTrack: false,
          seekForwardIntervalSeconds: skipForwardSeconds,
          seekBackwardIntervalSeconds: skipBackwardSeconds,
        }
      );
    } catch {
      // ignore
    }
  }

  dispose(): void {
    this.stopAndClear();
    this.audioStatusSub?.remove();
    this.audioStatusSub = null;
    this.audioSampleSub?.remove();
    this.audioSampleSub = null;
    this.smartSpeedMeterSub?.remove();
    this.smartSpeedMeterSub = null;
    this.voiceBoostTarget = null;
    if (this.audioPlayer) {
      try {
        this.audioPlayer.remove();
      } catch {
        // ignore
      }
      this.audioPlayer = null;
    }
    for (const s of this.videoSubs) s.remove();
    this.videoSubs = [];
    this.emitVideoStatusNow = null;
    if (this.videoPlayer) {
      try {
        this.videoPlayer.release();
      } catch {
        // ignore
      }
      this.videoPlayer = null;
    }
  }
}

export const audioController = new PinePlaybackController();

/**
 * Pure chapter navigation helpers (re-exported from `chapterNavigation.ts`).
 */
export {
  findActiveChapterIndex,
  findActiveChapterIndex as getActiveChapterIndex,
  findActiveTimestampIndex,
  getNextChapter,
  getPreviousChapter,
  sortChaptersByStart,
} from './chapterNavigation';

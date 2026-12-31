/**
 * Unified Cross-Platform Audio & Video Playback Controller.
 * Built on Expo SDK 58 `expo-audio` and `expo-video` (`createVideoPlayer`).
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
 *  - Settings Volume Adjustment (`volumeFromAdjustment`); the phone's buttons set the volume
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
import { SoundWait } from './soundWait';
import {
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
import { FeedVideoRedirects, FeedVideoStart, VIDEO_START_ERROR } from './feedVideoStart';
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

// Keyframes can be several seconds apart. Do not keep seeking back to the same frame.
const VIDEO_SEEK_TOLERANCE_MS = 4_000;
const VIDEO_SEEK_SETTLE_MS = 3_000;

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
  /** A listener can seek or pause the incoming video before the store commits it. */
  videoPositionMs?: number;
  paused?: boolean;
  /** True when this load plays the downloaded file rather than a remote stream. */
  playingLocal: boolean;
}

class PinePlaybackController {
  private audioPlayer: AudioPlayer | null = null;
  private audioStatusSub: { remove: () => void } | null = null;
  private audioSampleSub: { remove: () => void } | null = null;

  private videoPlayer: VideoPlayer | null = null;
  private videoSubs: { remove: () => void }[] = [];
  private videoStart: FeedVideoStart | null = null;
  private readonly redirects = new FeedVideoRedirects();
  private onVideoReload?: (generation: number) => void;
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
  private onAwaitingSound: ((episodeId: string | null) => void) | null = null;
  private readonly soundWait = new SoundWait(
    (episodeId) => this.onAwaitingSound?.(episodeId),
    () => this.isAudioPlaying()
  );
  /** The load whose start seek is under way. */
  private startSeekGen: number | null = null;
  private onSmartSpeedCallback: ((savedDeltaMs: number, isTrimming: boolean) => void) | null =
    null;

  private baseVolume = volumeFromAdjustment(0);
  private lastVolume = volumeFromAdjustment(0);
  /** Sleep-timer fade (1 = no fade); the fallback leveler must respect it. */
  private fadeFactor = 1;
  private silenceTrimmer = new SilenceTrimmer();
  private voiceBoostLeveler = new VoiceBoostLeveler();
  private lastLevelerSampleAtMs: number | null = null;
  private voiceBoostEnabled = true;
  private lastNativeVoiceBoostActive: boolean | null = null;
  private lastNativeSmartSpeedSampling: boolean | null = null;
  private lastVideoTimeUpdateInterval: number | null = null;
  private videoHasMediaItem = false;
  private appInBackground = AppState.currentState === 'background';
  private lastAudioPlaying = false;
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

  private videoSnapshot: { version: number; player: VideoPlayer | null } = { version: 0, player: null };
  private readonly videoListeners = new Set<() => void>();
  private nativePlayPolicy?: () => Promise<boolean> | undefined;
  private nativePlayAttempt = 0;

  readonly getVideoSnapshot = () => this.videoSnapshot;

  readonly subscribeVideo = (notify: () => void) => {
    this.videoListeners.add(notify);
    return () => { this.videoListeners.delete(notify); };
  };

  private publishVideo(player: VideoPlayer | null): void {
    this.videoSnapshot = { version: this.videoSnapshot.version + 1, player };
    for (const notify of this.videoListeners) notify();
  }

  setNativePlayPolicy(check: () => Promise<boolean> | undefined): void {
    this.nativePlayPolicy = check;
  }

  /** The OS has already sent Play. Stop it synchronously while Wi-Fi Only is checked. */
  private checkNativePlay(pause: () => void): boolean {
    const check = this.nativePlayPolicy?.();
    if (!check) return false;
    const gen = this.generation;
    const attempt = ++this.nativePlayAttempt;
    pause();
    void check.catch(() => false).then((allowed) => {
      if (this.generation !== gen || attempt !== this.nativePlayAttempt) return;
      if (allowed) this.play();
      else this.pause();
    });
    return true;
  }

  isOpeningVideo(): boolean {
    return Boolean(this.videoStart && !this.videoStart.sourceGeneration);
  }

  needsVideoReload(): boolean {
    return this.videoStart?.failed === true;
  }

  /** Whether feed video has proven sustained playback for `generation` (e.g. iOS metadata-start). */
  hasConfirmedVideoStart(generation: number): boolean {
    const session = this.videoStart;
    return Boolean(
      session &&
      this.isCurrentVideo(session) &&
      !session.failed &&
      session.generation === generation &&
      session.started
    );
  }

  private isCurrentVideo(session: FeedVideoStart): boolean {
    return this.videoStart === session && session.generation === this.generation && !session.signal.aborted;
  }

  private watchVideoStart(session: FeedVideoStart): void {
    session.watch(() => {
      const episodeId = this.activeEpisodeId;
      if (!this.isCurrentVideo(session) || !episodeId || !session.wantsPlay || session.started) return;
      session.failed = true;
      this.redirects.clear();
      this.pause();
      if (this.videoPlayer) this.clearVideoMediaItem(this.videoPlayer);
      this.onStatusCallback?.({
        generation: session.generation, episodeId, positionMs: session.positionMs, mediaType: 'video',
        durationMs: 0, effectivePlaybackRate: this.videoPlayer?.playbackRate || 1,
        isPlaying: false, isBuffering: false, isLoaded: false, didJustFinish: false,
        error: VIDEO_START_ERROR,
      });
    });
  }

  private clearVideoMediaItem(vp: VideoPlayer, force = false): void {
    this.detachVideoEvents();
    this.publishVideo(null);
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
      if (!this.loadingEpisodeId) this.updateSoundWait(status, true);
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

  setVideoReloadListener(callback: (generation: number) => void): void {
    this.onVideoReload = callback;
  }

  isOpeningRemoteVideo(): boolean {
    return Boolean(this.videoStart?.streaming && !this.videoStart.sourceGeneration);
  }

  /** Display only: the audio episode whose sound the listener waits for, or null (`soundWait.ts`). */
  setAwaitingSoundListener(cb: (episodeId: string | null) => void): void {
    this.onAwaitingSound = cb;
  }

  setSmartSpeedListener(
    cb: (savedDeltaMs: number, isTrimming: boolean) => void
  ): void {
    this.onSmartSpeedCallback = cb;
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
      this.lastLevelerSampleAtMs = null;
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
          if (this.activeBackend !== 'audio' || !this.activeEpisodeId || this.loadingEpisodeId) return;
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
          if (isEffectivelyPlaying && !this.intendsToPlay && !this.lastAudioPlaying &&
              this.audioPlayer && this.checkNativePlay(() => this.audioPlayer?.pause())) return;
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
          this.updateSoundWait(status);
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
            this.startSeekGen = expectedGen;
            this.audioPlayer
              ?.seekTo(seekTarget / 1000)
              .finally(() => this.endStartSeek(expectedGen))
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
      const nowMs = smartSpeedNowMs();
      const prevMs = this.lastLevelerSampleAtMs;
      this.lastLevelerSampleAtMs = nowMs;
      const gapMs = prevMs !== null ? nowMs - prevMs : NaN;
      const levelerDtMs =
        Number.isFinite(gapMs) && gapMs >= 0 && gapMs <= 500 ? Math.max(1, gapMs) : 23;
      const { targetLinearGain } = this.voiceBoostLeveler.processRms(rms, levelerDtMs);
      const targetVol = fallbackLevelerVolume(this.baseVolume, targetLinearGain, this.fadeFactor);
      if (Math.abs(targetVol - this.lastVolume) >= 0.008) {
        this.audioPlayer.volume = targetVol;
        this.lastVolume = targetVol;
        this.fallbackLevelerEngaged = true;
      }
    } else if (!runFallbackLeveler) {
      this.lastLevelerSampleAtMs = null;
    }
    // An empty buffer still reaches Smart Speed: it ends a silent run.
    if (runSmartSpeed) this.applySmartSpeedRms(rms);
  }

  /**
   * Undoes the fallback leveler's volume once it stops: Voice Boost turned off, or Android
   * attached the native effects late (its session id arrives after the player is created).
   */
  private releaseFallbackLeveler(): void {
    if (this.voiceBoostEnabled && !isNativeVoiceBoostSupported()) return;
    this.lastLevelerSampleAtMs = null;
    if (!this.fallbackLevelerEngaged) return;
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
      this.lastLevelerSampleAtMs = null;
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
    try {
      this.audioPlayer.play();
    } catch (error) {
      this.soundWait.pause();
      throw error;
    }
    this.soundWait.playStarted();
  }

  /** Until the start seek lands, a player that says it plays (a second tap) is still silent. */
  private updateSoundWait(status: AudioStatus, isLive = false): void {
    const seeks = this.pendingSeekMs !== null || this.startSeekGen === this.generation;
    const isSilentPlay = seeks && status.playing;
    this.soundWait.onStatus(isSilentPlay ? { ...status, isBuffering: true } : status, isLive);
  }

  private endStartSeek(gen: number): void {
    if (this.startSeekGen === gen) this.startSeekGen = null;
  }

  /** Keep one native player, media session and Android service binding across item changes. */
  private createSessionPlayer(session: FeedVideoStart): VideoPlayer {
    this.detachVideoEvents();
    const replacingItem = this.videoHasMediaItem;
    const vp = this.videoPlayer ?? createVideoPlayer(null);
    if (!this.videoPlayer) {
      vp.preservesPitch = true;
      vp.allowsExternalPlayback = true;
      vp.staysActiveInBackground = true;
      vp.timeUpdateEventInterval = 0;
      this.lastVideoTimeUpdateInterval = 0;
      this.videoPlayer = vp;
    } else {
      vp.pause();
      this.syncVideoTimeUpdateInterval(false);
    }
    if (!vp.showNowPlayingNotification) vp.showNowPlayingNotification = true;

    const current = () => this.isCurrentVideo(session) && vp === this.videoPlayer && !session.failed;
    const emit = (event?: { tick?: boolean; finished?: boolean; error?: string; playing?: boolean }) => {
      if (!current() || !this.activeEpisodeId || !session.sourceGeneration || (!session.ready && !event?.error)) return;
      const finished = Boolean(event?.finished);
      const error = event?.error ?? null;
      const durationMs = session.ready ? msOf(vp.duration) || session.metadataMs : 0;
      // A checked link can land past the real end before its duration is known.
      const late = !error && this.startGuard.afterStatus(session.generation, durationMs);
      if (late) {
        session.setSeekTarget(late.startMs);
        session.playSent = false;
        // Play or Pause may have arrived since the original seek was checked.
        session.wantsPlay = (session.wantsPlay || late.play) && !this.seekCancelled;
        if (!session.wantsPlay && vp.playing) vp.pause();
        this.advanceVideoStart(session, vp);
        return;
      }

      // AVPlayer and ExoPlayer also report playing=false during buffer starvation.
      const waiting = vp.status === 'loading' && session.wantsPlay && session.playSent;
      if (error || finished || (event?.playing === false && !waiting)) {
        session.stopWatch();
        session.wantsPlay = session.playSent = this.intendsToPlay = false;
        this.seekCancelled = true;
        if (error) {
          session.failed = true;
          this.redirects.clear();
          this.clearVideoMediaItem(vp);
        }
        this.idleSessionDeactivator.schedule(error || finished ? FINISH_IDLE_DEACTIVATE_MS : PAUSE_IDLE_DEACTIVATE_MS);
      }
      if (!finished && !error) this.advanceVideoStart(session, vp, event?.tick);
      const playing = session.wantsPlay && (event?.playing ?? vp.playing);
      if (event?.tick && playing) {
        session.sample(vp.currentTime, vp.playbackRate);
        this.watchVideoStart(session);
      }
      this.syncVideoTimeUpdateInterval(playing || waiting);
      this.syncNativeVoiceBoostActive(videoVoiceBoostActive({
        voiceBoostEnabled: this.voiceBoostEnabled, isPlaying: playing, finished, failed: Boolean(error),
      }));
      const measured = !error && !session.seekPending && (session.measured || finished);
      if (measured && Number.isFinite(vp.currentTime)) session.positionMs = msOf(vp.currentTime);
      this.onStatusCallback?.({
        generation: session.generation,
        episodeId: this.activeEpisodeId,
        mediaType: 'video',
        positionMs: session.positionMs,
        durationMs,
        isPlaying: playing,
        isBuffering: session.wantsPlay && (vp.status === 'loading' || session.seekPending),
        isLoaded: vp.status === 'readyToPlay' && measured,
        didJustFinish: finished,
        effectivePlaybackRate: vp.playbackRate || 1,
        error,
      });
    };

    const confirmItem = (source: unknown) => {
      if (!current() || session.swapGeneration || !isSameVideoSource(session.uri, source)) return;
      session.swapGeneration = session.generation;
      if (session.ready && session.waitsForItemSwap) {
        this.publishVideo(vp);
        emit();
      }
    };

    // Waiting for Wi-Fi approval or metadata may require a temporary pause.
    // Its asynchronous echo must not cancel the listener's Play.
    let pauseEcho = false;
    const holdPlay = () => {
      pauseEcho = true;
      vp.pause();
    };
    this.videoSubs.push(
      vp.addListener('timeUpdate', () => emit({ tick: true })),
      vp.addListener('playingChange', ({ isPlaying }) => {
        if (!current()) return;
        const held = pauseEcho;
        pauseEcho = false;
        if (held && !isPlaying) return;
        if (!session.ready) {
          if (isPlaying) return holdPlay();
          if (session.swapGeneration) {
            session.wantsPlay = this.intendsToPlay = false;
            this.seekCancelled = true;
          }
          return;
        }
        if (isPlaying && !session.wantsPlay) {
          if (session.streaming && this.checkNativePlay(holdPlay)) return;
          // Native controls must also wait for the initial seek and apply the chosen rate.
          this.play();
        }
        // Native Play can race autoplay while the saved seek still needs metadata.
        if (isPlaying && !session.playSent) return holdPlay();
        emit({ playing: isPlaying });
      }),
      vp.addListener('statusChange', ({ status, error }) => {
        if (status === 'error' && current() && session.uri) {
          // A status has no item id. Until the swap it can still describe the old item.
          if (replacingItem && !session.ready && !session.swapGeneration) return;
          session.loadError = error?.message ?? 'Video playback error';
          emit({ error: session.loadError });
        } else emit();
      }),
      vp.addListener('playToEnd', () => emit({ finished: true })),
      vp.addListener('sourceChange', ({ source }) => confirmItem(source)),
      vp.addListener('sourceLoad', ({ videoSource, duration }) => {
        if (!current() || !isSameVideoSource(session.uri, videoSource)) return;
        session.metadataMs = msOf(duration) || session.metadataMs;
        // Matching item metadata also confirms a swap if sourceChange is missing.
        if (session.ready) emit();
        else confirmItem(videoSource);
      })
    );
    this.emitVideoStatusNow = () => emit();
    return vp;
  }

  /** Send one seek per target. Only an ignored metadata seek gets a second chance at readiness. */
  private advanceVideoStart(session: FeedVideoStart, vp: VideoPlayer, tick = false): boolean {
    if (!session.ready || vp.status === 'error') return false;
    this.watchVideoStart(session);
    if (session.seekPending) {
      const ready = vp.status === 'readyToPlay';
      const duration = ready ? msOf(vp.duration) || session.metadataMs : session.metadataMs;
      const landed = Math.abs(vp.currentTime * 1000 - session.positionMs) <= VIDEO_SEEK_TOLERANCE_MS;
      if (session.seekPhase !== 'waiting' && landed && (tick || ready)) {
        session.seekPending = false;
        session.measured = true;
      } else if (session.seekPhase === 'refused') {
        return false;
      } else if (session.seekPhase === 'ready') {
        // A slow or refused scrub cannot pin an established stream to a fabricated time.
        if (session.started && tick && performance.now() - session.seekAt >= VIDEO_SEEK_SETTLE_MS) {
          session.seekPending = false;
          session.measured = true;
        }
      } else if (ready || (duration && session.seekPhase === 'waiting' && !session.started)) {
        const checked = this.startGuard.seekTarget(session.generation, session.positionMs, duration, session.wantsPlay);
        session.positionMs = duration > 0 ? Math.min(checked, duration) : checked;
        session.seekPhase = ready ? 'ready' : 'metadata';
        session.seekAt = performance.now();
        session.seekFromSeconds = vp.currentTime;
        try {
          vp.currentTime = session.positionMs / 1000;
        } catch {
          if (ready) {
            // A failed initial resume must not start over at zero. Keep the
            // saved target until a new seek or the startup deadline.
            session.seekPhase = 'refused';
            session.seekPending = !session.started;
            session.measured = session.started;
            return false;
          }
          return true;
        }
      }
    }
    // During a rebuffer the player may need Play to reach readiness for a user seek.
    if (!session.wantsPlay || session.playSent ||
        (session.seekPending && session.seekPhase === 'waiting' && !session.canResume)) return true;
    session.playSent = session.canResume = true;
    notePlaybackSessionClaim();
    this.idleSessionDeactivator.cancel();
    if (!vp.playing) vp.play();
    this.syncVideoTimeUpdateInterval(true);
    if (this.pendingVideoPlaybackRate !== null) {
      vp.preservesPitch = true;
      vp.playbackRate = this.pendingVideoPlaybackRate;
      this.pendingVideoPlaybackRate = null;
    }
    this.syncNativeVoiceBoostActive(this.voiceBoostEnabled);
    return true;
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
    /** Recheck the request and Wi-Fi policy at the native handoff, after any redirects. */
    beforeStream?: () => Promise<boolean>;
    /** The start to check once the player measures the stream (`startCheckFor`). */
    startCheck?: StartCheck | null;
  }): Promise<LoadResult> {
    const gen = ++this.generation;
    this.videoStart?.cancel();
    const session = (params.overrideMediaType ?? params.episode.mediaType) === 'video'
      ? new FeedVideoStart(gen, Platform.OS === 'ios', params.startPositionMs, params.autoPlay) : null;
    this.videoStart = session;
    const superseded = { generation: gen, effectiveRate: params.playbackRate, superseded: true, playingLocal: false };
    this.startGuard.begin(gen, params.startCheck ?? null);
    this.loadingEpisodeId = params.episode.id;
    this.soundWait.clear();
    this.seekCancelled = false;
    this.idleSessionDeactivator.cancel();
    try {
      const mode = this.ensureAudioMode();
      if (session) await session.open(mode);
      else await mode;
    } catch (err) {
      if (session) this.abandonFailedLoad(gen);
      else if (this.generation === gen) this.loadingEpisodeId = null;
      throw err;
    }
    if (this.generation !== gen) {
      return superseded;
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
    if (!session) this.soundWait.load(params.episode.id, effectiveAutoPlay);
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
    this.lastLevelerSampleAtMs = null;
    this.pendingVideoPlaybackRate = null;
    this.lastVolume = this.baseVolume;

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

    if (session) {
      if (this.audioPlayer) {
        this.audioPlayer.pause();
        this.lastAudioPlaying = false;
        try {
          this.audioPlayer.clearLockScreenControls();
        } catch {
          // ignore
        }
      }
      this.loadingEpisodeId = null;
      this.activeBackend = 'video';
      this.syncNativeSampling();
      this.syncNativeSmartSpeedSampling(false);
      const vp = this.createSessionPlayer(session);
      this.targetVoiceBoost(vp);
      this.syncNativeVoiceBoostActive(false);
      vp.volume = this.baseVolume;
      const clampedRate = Math.min(VIDEO_MAX_SPEED, Math.max(AUDIO_MIN_SPEED, params.playbackRate));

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

      session.streaming = !useLocal && /^https?:\/\//i.test(uri);
      const open = async () => {
        const gate = params.beforeStream;
        const resolveRedirect = session.streaming && contentType === 'auto' && !params.feedPassword && !headers.Authorization;
        if (session.streaming && gate && !(await gate())) return false;
        if (!this.isCurrentVideo(session)) return false;
        const destination = resolveRedirect ? await this.redirects.resolve(uri, params.podcast, session.signal) : undefined;
        if (!this.isCurrentVideo(session)) return false;
        if (resolveRedirect && gate && !(await gate())) return false;
        if (!this.isCurrentVideo(session)) return false;
        session.uri = destination?.uri ?? uri;
        this.videoHasMediaItem = true;
        await vp.replaceAsync({
          uri: session.uri,
          contentType,
          headers: Object.keys(headers).length > 0 ? headers : undefined,
          metadata: {
            title: params.episode.title,
            artist: params.podcast?.title || 'Spruce',
            artwork: artworkUrl,
          },
        });
        if (session.loadError) throw new Error(session.loadError);
        return true;
      };

      try {
        if (!(await session.open(open()))) {
          this.abandonFailedLoad(gen);
          return superseded;
        }
      } catch (err) {
        if (!this.isCurrentVideo(session)) return superseded;
        this.redirects.clear();
        this.abandonFailedLoad(gen);
        throw err;
      }
      if (!this.isCurrentVideo(session)) return superseded;
      session.sourceGeneration = gen;
      if (session.ready) this.publishVideo(vp);
      // AVPlayer starts playing if assigned a positive rate, so apply it only at Play.
      this.pendingVideoPlaybackRate = clampedRate;
      this.watchVideoStart(session);
      this.advanceVideoStart(session, vp);
      if (!session.wantsPlay) this.idleSessionDeactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);

      return {
        generation: gen, effectiveRate: clampedRate, superseded: false, playingLocal: useLocal,
        videoPositionMs: session.positionMs, paused: !session.wantsPlay,
      };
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
      if (!useLocal && params.beforeStream && !(await params.beforeStream())) {
        this.abandonFailedLoad(gen);
        return superseded;
      }
      if (this.generation !== gen) return superseded;
      this.loadingEpisodeId = null;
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
        this.startSeekGen = gen;
        try {
          await player.seekTo(target / 1000);
        } catch {
          // ignore
        }
        this.endStartSeek(gen);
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

  /** A failed replace must not leave the controller owning an episode the store never loaded. */
  private abandonFailedLoad(gen: number): void {
    if (this.generation !== gen) return;
    this.generation++;
    this.videoStart?.cancel();
    this.videoStart = null;
    this.activeEpisodeId = null;
    this.soundWait.clear();
    this.loadingEpisodeId = null;
    this.pendingSeekMs = null;
    this.startGuard.cancel();
    this.pendingAutoPlay = false;
    this.intendsToPlay = false;
    this.lastAudioPlaying = false;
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
      const session = this.videoStart;
      if (!session || !this.isCurrentVideo(session)) return;
      if (this.needsVideoReload()) {
        this.onVideoReload?.(session.generation);
        return;
      }
      if (!session.wantsPlay) {
        session.restart();
        // Paused native controls can seek without a single timeUpdate.
        if (session.seekPending && session.seekPhase === 'ready') {
          const seconds = this.videoPlayer.currentTime;
          if (Number.isFinite(seconds) && seconds > 0 && seconds !== session.seekFromSeconds) {
            session.seekPending = false;
            session.measured = true;
            session.positionMs = msOf(seconds);
          }
        }
      }
      session.wantsPlay = true;
      if (session.sourceGeneration) this.watchVideoStart(session);
      this.advanceVideoStart(session, this.videoPlayer);
      return;
    }
    if (!this.audioPlayer) return;
    this.soundWait.play();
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
    this.nativePlayAttempt++;
    this.soundWait.pause();
    const session = this.videoStart;
    if (session) {
      session.stopWatch();
      session.wantsPlay = session.playSent = false;
    }
    // Always cancel pending autoplay & in-flight seek autoplay so a loading track never starts after Pause!
    this.pendingAutoPlay = false;
    this.intendsToPlay = false;
    this.seekCancelled = true;
    this.lastAudioPlaying = false;
    // iOS keeps the tap (and its Voice Boost AGC) through a pause; Android stops its Visualizer.
    this.syncNativeSampling({ isPlaying: false });
    this.syncNativeSmartSpeedSampling(false);
    this.syncNativeVoiceBoostActive(false);
    this.syncVideoTimeUpdateInterval(false);
    this.lastLevelerSampleAtMs = null;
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
    this.videoStart?.cancel();
    this.videoStart = null;
    this.activeEpisodeId = null;
    this.soundWait.clear();
    this.loadingEpisodeId = null;
    this.pendingSeekMs = null;
    this.startGuard.cancel();
    this.pendingAutoPlay = false;
    this.intendsToPlay = false;
    this.lastAudioPlaying = false;
    this.pendingVideoPlaybackRate = null;
    this.syncNativeSampling();
    this.syncNativeSmartSpeedSampling(false);
    this.syncNativeVoiceBoostActive(false);
    this.voiceBoostLeveler.reset();
    this.lastLevelerSampleAtMs = null;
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
  async seekToMs(positionMs: number, generation = this.generation): Promise<boolean> {
    if (generation !== this.generation) return false;
    // The caller chose this place: the load's start check no longer applies.
    this.startGuard.cancel();
    const clampedSec = Math.max(0, positionMs / 1000);
    const { restoreRate } = this.silenceTrimmer.resetForSeek();
    this.onSmartSpeedCallback?.(0, false);
    if (restoreRate !== null && this.activeBackend === 'audio') this.applyExpectedAudioRate();
    // A seek of our own is no jump to detect: the next status starts a new position baseline.
    this.lastStatusPosition = null;
    if (this.videoStart) {
      const session = this.videoStart;
      if (!this.isCurrentVideo(session) || session.failed) return false;
      session.setSeekTarget(Math.max(0, positionMs));
      session.restart();
      this.watchVideoStart(session);
      if (this.videoPlayer && session.ready) return this.advanceVideoStart(session, this.videoPlayer);
      return true;
    }
    if (this.activeBackend === 'video') return false;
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
        if (this.videoPlayer.playing && this.videoStart?.ready && this.videoStart.wantsPlay) {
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
    const vp = this.videoPlayer;
    this.videoPlayer = null;
    // The singleton lives across swaps. Only final controller disposal releases it.
    if (vp) {
      const release = () => {
        try { vp.release(); } catch { /* already released by the runtime */ }
      };
      if (this.videoListeners.size && typeof requestAnimationFrame === 'function') requestAnimationFrame(release);
      else release();
    }
    this.redirects.clear();
  }

  private detachVideoEvents(): void {
    for (const s of this.videoSubs) s.remove();
    this.videoSubs = [];
    this.emitVideoStatusNow = null;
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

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
import { computePcmRms, SilenceTrimmer } from './silenceTrimmer';
import {
  acceptVideoEvent,
  computeSamplingWanted,
  fallbackLevelerVolume,
  isSameVideoSource,
  isStaleAudioStatus,
  videoVoiceBoostActive,
} from './playbackGuards';
import {
  isLocalPlaybackSource,
  shouldPromptForSmartSpeedPermission,
} from './playbackTransitions';
import { VoiceBoostLeveler } from './voiceBoost';

/** iOS: stop waiting for expo-video's sourceChange after this long (an unexpected uri form). */
const VIDEO_SWAP_FALLBACK_MS = 1500;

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
  /** The player whose audio session Android Voice Boost is attached to. */
  private voiceBoostTarget: AudioPlayer | VideoPlayer | null = null;

  private activeBackend: MediaType = 'audio';
  private activeEpisodeId: string | null = null;
  private generation = 0;
  private pendingSeekMs: number | null = null;
  private pendingSeekGen = 0;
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
  private samplingActive = false;
  private androidRecordAudioGranted: boolean | null = null;
  private androidRecordAudioRequestInFlight = false;
  private androidRecordAudioPrompted = false;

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

  private async ensureAndroidSmartSpeedPermission(
    requestIfMissing: boolean
  ): Promise<boolean> {
    if (Platform.OS !== 'android') return true;
    try {
      const hasPerm = await PermissionsAndroid.check(
        PermissionsAndroid.PERMISSIONS.RECORD_AUDIO
      );
      if (hasPerm) {
        this.androidRecordAudioGranted = true;
        return true;
      }
      if (!requestIfMissing) {
        this.androidRecordAudioGranted = false;
        return false;
      }
      if (this.androidRecordAudioRequestInFlight) return false;
      this.androidRecordAudioRequestInFlight = true;
      try {
        const res = await PermissionsAndroid.request(
          PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
          {
            title: 'Allow Smart Speed Silence Detection',
            message:
              "Android requires audio visualizer permission for Smart Speed to detect dead air locally. Nothing is recorded or uploaded.",
            buttonPositive: 'Allow',
            buttonNegative: 'Not Now',
          }
        );
        const granted = res === PermissionsAndroid.RESULTS.GRANTED;
        this.androidRecordAudioGranted = granted;
        return granted;
      } finally {
        this.androidRecordAudioRequestInFlight = false;
      }
    } catch {
      this.androidRecordAudioGranted = false;
      return false;
    }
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
      setNativeSmartSpeedSamplingEnabled(this.silenceTrimmer.isEnabled());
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
    if (canSample && Platform.OS === 'android' && this.androidRecordAudioGranted !== true) {
      // Android expo-audio Visualizer silently no-ops without RECORD_AUDIO; check asynchronously
      // and NEVER cache samplingActive = true until permission is confirmed!
      if (this.samplingActive) {
        this.samplingActive = false;
        try {
          player.setAudioSamplingEnabled(false);
        } catch {
          // ignore
        }
      }
      this.ensureAndroidSmartSpeedPermission(false)
        .then((granted) => {
          if (granted) this.syncNativeSampling();
        })
        .catch(() => {});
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
  }

  setSmartSpeedLevel(level: SmartSpeedLevel): void {
    this.silenceTrimmer.setLevel(level);
  }

  setSmartSpeed(enabled: boolean): void {
    const prevTrimming = this.silenceTrimmer.getIsTrimming();
    this.silenceTrimmer.setEnabled(enabled);
    setNativeSmartSpeedSamplingEnabled(enabled);
    if (!enabled) {
      this.syncNativeSampling();
      if (prevTrimming && this.activeBackend === 'audio' && this.audioPlayer) {
        try {
          this.audioPlayer.setPlaybackRate(this.silenceTrimmer.getBaseRate(), 'medium');
        } catch {
          // ignore
        }
      }
      this.onSmartSpeedCallback?.(0, false);
      return;
    }
    if (Platform.OS === 'android') {
      // Only check here: initialize() and the headless task call this, and must never prompt.
      this.ensureAndroidSmartSpeedPermission(false)
        .then((granted) => this.resumeSamplingIfGranted(granted))
        .catch(() => {});
      return;
    }
    this.syncNativeSampling();
  }

  private resumeSamplingIfGranted(granted: boolean): void {
    if (
      granted &&
      this.silenceTrimmer.isEnabled() &&
      this.activeBackend === 'audio' &&
      this.audioPlayer?.playing &&
      this.audioPlayer?.isLoaded
    ) {
      this.syncNativeSampling();
    }
  }

  /**
   * Asks for the Android permission Smart Speed needs, at most once per app run and only
   * while the app is on screen (Smart Speed toggle or a foreground Play).
   */
  async requestSmartSpeedPermission(): Promise<boolean> {
    if (Platform.OS !== 'android' || !this.silenceTrimmer.isEnabled()) return true;
    const granted = await this.ensureAndroidSmartSpeedPermission(false);
    const prompt = shouldPromptForSmartSpeedPermission({
      granted,
      alreadyPrompted: this.androidRecordAudioPrompted,
      appIsActive: AppState.currentState === 'active',
    });
    if (!prompt) return granted;
    this.androidRecordAudioPrompted = true;
    const result = await this.ensureAndroidSmartSpeedPermission(true);
    this.resumeSamplingIfGranted(result);
    return result;
  }

  private ensureAudioPlayer(): AudioPlayer {
    if (!this.audioPlayer) {
      this.audioPlayer = createAudioPlayer(null, {
        updateInterval: 250,
        keepAudioSessionActive: true,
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
          this.syncNativeSampling({ isLoaded: status.isLoaded, isPlaying: status.playing });
          this.syncNativeVoiceBoostActive(this.voiceBoostEnabled && status.playing);
          if (!status.playing) {
            const { restoreRate } = this.silenceTrimmer.reset();
            if (restoreRate !== null && this.audioPlayer) {
              try {
                this.audioPlayer.setPlaybackRate(restoreRate, 'medium');
              } catch {
                // ignore
              }
              this.onSmartSpeedCallback?.(0, false);
            }
          }

          // Re-apply playback rate once per generation after native preparation completes
          // so AVPlayer / ExoPlayer never reset speed set before loading finished!
          // Uses 'medium' (AVAudioTimePitchAlgorithm.timeDomain on iOS) for natural spoken-voice clarity!
          if (
            status.isLoaded &&
            this.appliedAudioRateForGen !== this.generation &&
            this.audioPlayer
          ) {
            this.appliedAudioRateForGen = this.generation;
            try {
              this.audioPlayer.shouldCorrectPitch = true;
              this.audioPlayer.setPlaybackRate(this.silenceTrimmer.getBaseRate(), 'medium');
            } catch {
              // ignore
            }
          }

          // Apply deferred seek once the stream is actually loaded
          if (
            status.isLoaded &&
            this.pendingSeekMs !== null &&
            this.pendingSeekGen === this.generation
          ) {
            const seekTarget = this.pendingSeekMs;
            const shouldPlay = this.pendingAutoPlay && !this.seekCancelled;
            const expectedGen = this.generation;
            this.pendingSeekMs = null;
            this.pendingAutoPlay = false;
            this.seekCancelled = false;
            this.audioPlayer
              ?.seekTo(seekTarget / 1000)
              .then(() => {
                if (this.generation !== expectedGen || this.seekCancelled) return;
                if (shouldPlay) this.audioPlayer?.play();
              })
              .catch(() => {
                if (this.generation !== expectedGen || this.seekCancelled) return;
                if (shouldPlay) this.audioPlayer?.play();
              });
            return;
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
            didJustFinish:
              status.didJustFinish && this.appliedAudioRateForGen === this.generation,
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
    if (rms === null) return;

    if (runFallbackLeveler) {
      const { targetLinearGain } = this.voiceBoostLeveler.processRms(rms);
      const targetVol = fallbackLevelerVolume(this.baseVolume, targetLinearGain, this.fadeFactor);
      if (Math.abs(targetVol - this.lastVolume) >= 0.02) {
        this.audioPlayer.volume = targetVol;
        this.lastVolume = targetVol;
        this.fallbackLevelerEngaged = true;
      }
    }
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

  /** Feeds one loudest-channel RMS level to Smart Speed, from either sample source. */
  private applySmartSpeedRms(rms: number): void {
    if (!this.audioPlayer || !this.silenceTrimmer.isEnabled() || !this.isAudioPlaying()) return;
    const decision = this.silenceTrimmer.processRms(rms);
    if (decision.nextRate !== null) {
      try {
        this.audioPlayer.setPlaybackRate(decision.nextRate, 'medium');
      } catch {
        // ignore
      }
    }
    if (decision.savedDeltaMs > 0 || decision.nextRate !== null) {
      this.onSmartSpeedCallback?.(decision.savedDeltaMs, decision.isTrimming);
    }
  }

  private ensureVideoPlayer(): VideoPlayer {
    if (!this.videoPlayer) {
      const vp = createVideoPlayer(null);
      vp.preservesPitch = true;
      vp.allowsExternalPlayback = true;
      vp.staysActiveInBackground = true;
      vp.showNowPlayingNotification = true;
      vp.timeUpdateEventInterval = 0.25;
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
          const seekTarget = this.pendingSeekMs;
          const shouldPlay = this.pendingAutoPlay && !this.seekCancelled;
          this.pendingSeekMs = null;
          this.pendingAutoPlay = false;
          try {
            this.videoPlayer.currentTime = seekTarget / 1000;
          } catch {
            // ignore
          }
          if (shouldPlay) {
            this.videoPlayer.play();
            if (this.pendingVideoPlaybackRate !== null) {
              this.videoPlayer.preservesPitch = true;
              this.videoPlayer.playbackRate = this.pendingVideoPlaybackRate;
              this.pendingVideoPlaybackRate = null;
            }
          } else {
            this.videoPlayer.pause();
          }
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
  }): Promise<LoadResult> {
    const gen = ++this.generation;
    this.seekCancelled = false;
    await this.ensureAudioMode();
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
    this.activeEpisodeId = params.episode.id;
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
    this.silenceTrimmer.reset();
    this.onSmartSpeedCallback?.(0, false);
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
        try {
          this.audioPlayer.clearLockScreenControls();
        } catch {
          // ignore
        }
      }
      this.activeBackend = 'video';
      this.syncNativeSampling();
      const vp = this.ensureVideoPlayer();
      this.targetVoiceBoost(vp);
      vp.pause();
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
          try {
            vp.pause();
          } catch {
            // ignore
          }
        }
        return { generation: gen, effectiveRate: clampedRate, superseded: true, playingLocal: false };
      }
      this.videoSourceGen = gen;
      this.armVideoSwapFallback(gen);

      // Defer setting vp.playbackRate until play() — on iOS AVPlayer, setting playbackRate > 0 triggers playback!
      vp.preservesPitch = true;
      this.pendingVideoPlaybackRate = clampedRate;

      if (this.pendingSeekMs !== null && vp.status === 'readyToPlay') {
        vp.currentTime = this.pendingSeekMs / 1000;
        this.pendingSeekMs = null;
      }
      if (this.pendingAutoPlay && this.pendingSeekMs === null && !this.seekCancelled) {
        notePlaybackSessionClaim();
        vp.play();
        vp.playbackRate = clampedRate;
        this.pendingVideoPlaybackRate = null;
        this.syncNativeVoiceBoostActive(this.voiceBoostEnabled);
        this.pendingAutoPlay = false;
      } else {
        vp.pause();
        this.syncNativeVoiceBoostActive(false);
      }

      return { generation: gen, effectiveRate: clampedRate, superseded: false, playingLocal: useLocal };
    }

    // Audio backend path — ensure iOS AVAudioSession stays in .spokenAudio mode for speech clarity
    configureSpokenAudioSession();
    if (this.videoPlayer) {
      this.videoPlayer.pause();
      try {
        this.videoPlayer.showNowPlayingNotification = false;
      } catch {
        // ignore
      }
    }
    this.activeBackend = 'audio';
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
        const target = this.pendingSeekMs;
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
        player.play();
        this.syncNativeSampling({ isPlaying: true });
      }
    } else if (this.pendingAutoPlay && this.pendingSeekMs === null) {
      this.pendingAutoPlay = false;
      player.play();
      this.syncNativeSampling({ isPlaying: true });
    } else {
      this.syncNativeSampling({ isPlaying: false });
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
    this.pendingSeekMs = null;
    this.pendingAutoPlay = false;
    this.intendsToPlay = false;
    try {
      if (this.activeBackend === 'video') this.videoPlayer?.pause();
      else this.audioPlayer?.pause();
    } catch {
      // ignore
    }
    // Later player events are ignored (no active episode), so release native processing now.
    this.syncNativeSampling();
    this.syncNativeVoiceBoostActive(false);
  }

  private fadedBaseVolume(): number {
    return this.baseVolume * this.fadeFactor;
  }

  play(): void {
    this.intendsToPlay = true;
    // A new Play supersedes an earlier Pause, so a deferred seek may resume playback again.
    this.seekCancelled = false;
    const targetVolume = this.fadedBaseVolume();
    if (this.activeBackend === 'video') {
      if (!this.videoPlayer) return;
      if (this.lastVolume < targetVolume) {
        this.videoPlayer.volume = targetVolume;
        this.lastVolume = targetVolume;
      }
      notePlaybackSessionClaim();
      this.videoPlayer.play();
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
    this.audioPlayer.play();
    this.syncNativeVoiceBoostActive(this.voiceBoostEnabled);
    this.syncNativeSampling({ isPlaying: true });
  }

  pause(): void {
    // Always cancel pending autoplay & in-flight seek autoplay so a loading track never starts after Pause!
    this.pendingAutoPlay = false;
    this.intendsToPlay = false;
    this.seekCancelled = true;
    // iOS keeps the tap (and its Voice Boost AGC) through a pause; Android stops its Visualizer.
    this.syncNativeSampling({ isPlaying: false });
    this.syncNativeVoiceBoostActive(false);
    const { restoreRate } = this.silenceTrimmer.reset();
    this.onSmartSpeedCallback?.(0, false);
    if (restoreRate !== null && this.audioPlayer) {
      try {
        this.audioPlayer.setPlaybackRate(restoreRate, 'medium');
      } catch {
        // ignore
      }
    }
    if (this.activeBackend === 'video') {
      this.videoPlayer?.pause();
    } else {
      this.audioPlayer?.pause();
    }
  }

  stopAndClear(): void {
    this.generation++;
    this.activeEpisodeId = null;
    this.pendingSeekMs = null;
    this.pendingAutoPlay = false;
    this.intendsToPlay = false;
    this.pendingVideoPlaybackRate = null;
    this.syncNativeSampling();
    this.syncNativeVoiceBoostActive(false);
    this.silenceTrimmer.reset();
    this.onSmartSpeedCallback?.(0, false);
    this.voiceBoostLeveler.reset();
    this.audioPlayer?.pause();
    if (this.videoPlayer) {
      this.videoPlayer.pause();
      try {
        this.videoPlayer.showNowPlayingNotification = false;
      } catch {
        // ignore
      }
    }
    try {
      this.audioPlayer?.clearLockScreenControls();
    } catch {
      // ignore
    }
  }

  async seekToMs(positionMs: number): Promise<void> {
    const clampedSec = Math.max(0, positionMs / 1000);
    const { restoreRate } = this.silenceTrimmer.reset();
    this.onSmartSpeedCallback?.(0, false);
    if (restoreRate !== null && this.activeBackend === 'audio' && this.audioPlayer) {
      try {
        this.audioPlayer.setPlaybackRate(restoreRate, 'medium');
      } catch {
        // ignore
      }
    }
    if (this.activeBackend === 'video') {
      if (!this.videoPlayer) return;
      if (this.videoPlayer.status !== 'readyToPlay') {
        // expo-video reports 'loading' while rebuffering: keep playing after the deferred seek.
        this.pendingSeekMs = Math.max(0, positionMs);
        this.pendingSeekGen = this.generation;
        this.pendingAutoPlay ||= this.intendsToPlay && !this.seekCancelled;
        return;
      }
      this.pendingSeekMs = null;
      try {
        this.videoPlayer.currentTime = clampedSec;
      } catch {
        // ignore
      }
      return;
    }
    if (!this.audioPlayer) return;
    if (!this.audioPlayer.isLoaded) {
      this.pendingSeekMs = Math.max(0, positionMs);
      this.pendingSeekGen = this.generation;
      this.pendingAutoPlay ||= this.intendsToPlay && !this.seekCancelled;
      return;
    }
    this.pendingSeekMs = null;
    try {
      await this.audioPlayer.seekTo(clampedSec);
    } catch {
      // ignore transient seek errors
    }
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
      try {
        this.audioPlayer.setPlaybackRate(clamped, 'medium');
      } catch {
        // ignore
      }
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

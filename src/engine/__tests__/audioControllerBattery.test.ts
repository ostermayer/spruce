import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import {
  DEFAULT_PODCAST_SETTINGS,
  type Episode,
  type Podcast,
} from '../../models/types';
import { canSeekInPlace } from '../playback/pendingPlays';

interface FakeAudioPlayer {
  options: Record<string, unknown>;
  isLoaded: boolean;
  playing: boolean;
  isAudioSamplingSupported: boolean;
  shouldCorrectPitch: boolean;
  volume: number;
  currentTime: number;
  duration: number;
  /**
   * As iOS reports it: the rate the player plays at while playing, else the last rate written.
   * Setting it changes both (a change outside the app).
   */
  playbackRate: number;
  /** While true, setPlaybackRate throws, as a native player can. */
  refusesRate: boolean;
  /** The next this many setPlaybackRate calls throw. */
  refusesNextRates: number;
  /** iOS AVPlayer waits to play (a rebuffer): `playing` reads false, and rate writes are cached. */
  waiting: boolean;
  rateCalls: number[];
  /** The rate at each play() call. */
  ratesAtPlay: number[];
  currentStatus: Record<string, unknown>;
  listeners: Map<string, Set<(payload: unknown) => void>>;
  samplingCalls: boolean[];
  playCalls: number;
  pauseCalls: number;
  clearLockScreenCalls: number;
  addListener: (event: string, cb: (payload: unknown) => void) => { remove: () => void };
  emit: (event: string, payload: unknown) => void;
  play: () => void;
  pause: () => void;
  replace: (source: unknown) => void;
  seekTo: (sec: number) => Promise<void>;
  setPlaybackRate: (rate: number, quality?: string) => void;
  setAudioSamplingEnabled: (enabled: boolean) => void;
  setActiveForLockScreen: (...args: unknown[]) => void;
  clearLockScreenControls: () => void;
  remove: () => void;
}

interface FakeVideoPlayer {
  playing: boolean;
  status: string;
  currentTime: number;
  duration: number;
  playbackRate: number;
  preservesPitch: boolean;
  allowsExternalPlayback: boolean;
  staysActiveInBackground: boolean;
  showNowPlayingNotification: boolean;
  volume: number;
  timeUpdateEventInterval: number;
  intervalHistory: number[];
  replaceAsyncCalls: unknown[];
  listeners: Map<string, Set<(payload: unknown) => void>>;
  addListener: (event: string, cb: (payload: unknown) => void) => { remove: () => void };
  emit: (event: string, payload?: unknown) => void;
  play: () => void;
  pause: () => void;
  replaceAsync: (source: unknown) => Promise<void>;
  release: () => void;
}

const REPO_ROOT = fs.existsSync(path.join(process.cwd(), 'src', 'engine', 'playback', 'audioController.ts'))
  ? process.cwd()
  : path.resolve(__dirname, '..', '..', '..');
const AUDIO_CONTROLLER_PATH = path.join(REPO_ROOT, 'src', 'engine', 'playback', 'audioController.ts');

/** Android's RECORD_AUDIO as the fake sees it; tests change it between steps. */
interface FakeAudioAccess {
  granted: boolean;
  /** What the next request answers (React Native's PermissionsAndroid.RESULTS values). */
  requestStatus: string;
  requests: number;
  checks: number;
  /** While true, a check throws, as a native bridge call can. */
  checkThrows?: boolean;
  /** While true, a request waits for the test (its dialog is up, or lost with the activity). */
  holdRequests?: boolean;
  /** The answers of held requests, oldest first. */
  heldRequests?: ((status: string) => void)[];
}

function createHarness(
  platformOS: 'ios' | 'android' = 'ios',
  access: FakeAudioAccess = { granted: true, requestStatus: 'granted', requests: 0, checks: 0 },
  nativeVoiceBoostSupported = true
) {
  const smartSpeedSamplingCalls: boolean[] = [];
  const appState = { currentState: 'active' };
  /** Android knows native Voice Boost support only while playing; tests change it. */
  const native = { voiceBoostSupported: nativeVoiceBoostSupported };
  /** Smart Speed's monotonic clock (`performance.now()` in the controller). */
  const clock = { nowMs: 1000 };
  let smartSpeedRmsListener: ((rms: number) => void) | null = null;
  let deactivateAudioSessionCalls = 0;
  let configureSpokenCalls = 0;
  let fakeAudioPlayer: FakeAudioPlayer | null = null;
  let fakeVideoPlayer: FakeVideoPlayer | null = null;

  const makeAudioPlayer = (options: Record<string, unknown>): FakeAudioPlayer => {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    // The position moves with the clock while playing, at the player's rate.
    let anchorSec = 10;
    let anchorAtMs = clock.nowMs;
    const reanchor = () => {
      anchorSec = player.currentTime;
      anchorAtMs = clock.nowMs;
    };
    // iOS: `playing` is timeControlStatus == .playing. A rate write reaches AVPlayer (ref.rate)
    // only while it plays; otherwise it is cached (currentRate), and play() plays at it.
    let isPlayRequested = false;
    let isWaiting = false;
    let playerRate = 1;
    let cachedRate = 1;
    const player: FakeAudioPlayer = {
      options,
      isLoaded: true,
      get playing() {
        return isPlayRequested && !isWaiting;
      },
      set playing(value: boolean) {
        reanchor();
        isPlayRequested = value;
      },
      get waiting() {
        return isWaiting;
      },
      set waiting(value: boolean) {
        reanchor();
        isWaiting = value;
      },
      isAudioSamplingSupported: true,
      shouldCorrectPitch: true,
      volume: 1,
      get currentTime() {
        const playedSec = player.playing ? ((clock.nowMs - anchorAtMs) / 1000) * playerRate : 0;
        return anchorSec + playedSec;
      },
      set currentTime(sec: number) {
        anchorSec = sec;
        anchorAtMs = clock.nowMs;
      },
      duration: 600,
      get playbackRate() {
        return player.playing ? playerRate : cachedRate;
      },
      set playbackRate(rate: number) {
        playerRate = rate;
        cachedRate = rate;
      },
      refusesRate: false,
      refusesNextRates: 0,
      rateCalls: [],
      ratesAtPlay: [],
      get currentStatus() {
        return {
          currentTime: player.currentTime,
          duration: player.duration,
          playing: player.playing,
          isBuffering: false,
          isLoaded: player.isLoaded,
          didJustFinish: false,
          playbackRate: player.playbackRate,
          error: null,
        };
      },
      listeners,
      samplingCalls: [],
      playCalls: 0,
      pauseCalls: 0,
      clearLockScreenCalls: 0,
      addListener(event, cb) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(cb);
        return { remove: () => set?.delete(cb) };
      },
      emit(event, payload) {
        listeners.get(event)?.forEach((cb) => cb(payload));
      },
      play() {
        reanchor();
        isPlayRequested = true;
        playerRate = cachedRate;
        player.playCalls += 1;
        player.ratesAtPlay.push(playerRate);
      },
      pause() {
        reanchor();
        isPlayRequested = false;
        player.pauseCalls += 1;
      },
      replace() {},
      async seekTo(sec) {
        player.currentTime = sec;
      },
      setPlaybackRate(rate) {
        player.rateCalls.push(rate);
        if (player.refusesNextRates > 0) {
          player.refusesNextRates -= 1;
          throw new Error('rate refused once');
        }
        if (player.refusesRate) throw new Error('rate refused');
        cachedRate = rate;
        if (!player.playing) return;
        reanchor();
        playerRate = rate;
      },
      setAudioSamplingEnabled(enabled) {
        player.samplingCalls.push(enabled);
      },
      setActiveForLockScreen() {},
      clearLockScreenControls() {
        player.clearLockScreenCalls += 1;
      },
      remove() {},
    };
    fakeAudioPlayer = player;
    return player;
  };

  const makeVideoPlayer = (): FakeVideoPlayer => {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    let interval = 0;
    const vp: FakeVideoPlayer = {
      playing: false,
      status: 'readyToPlay',
      currentTime: 42,
      duration: 1800,
      playbackRate: 1,
      preservesPitch: true,
      allowsExternalPlayback: true,
      staysActiveInBackground: true,
      showNowPlayingNotification: false,
      volume: 1,
      get timeUpdateEventInterval() {
        return interval;
      },
      set timeUpdateEventInterval(val: number) {
        interval = val;
        vp.intervalHistory.push(val);
      },
      intervalHistory: [],
      replaceAsyncCalls: [],
      listeners,
      addListener(event, cb) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(cb);
        return { remove: () => set?.delete(cb) };
      },
      emit(event, payload) {
        listeners.get(event)?.forEach((cb) => cb(payload));
      },
      play() {
        vp.playing = true;
      },
      pause() {
        vp.playing = false;
      },
      async replaceAsync(source) {
        vp.replaceAsyncCalls.push(source);
      },
      release() {},
    };
    fakeVideoPlayer = vp;
    return vp;
  };

  const tsCache = new Map<string, unknown>();
  const loadTsModule = (filePath: string): unknown => {
    if (tsCache.has(filePath)) return tsCache.get(filePath);
    const source = fs.readFileSync(filePath, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: filePath,
    });
    const mod = new Module(filePath);
    mod.filename = filePath;
    tsCache.set(filePath, mod.exports);

    const localRequire = (request: string): unknown => {
      if (request === 'react-native') {
        return {
          AppState: appState,
          PermissionsAndroid: {
            PERMISSIONS: { RECORD_AUDIO: 'RECORD_AUDIO' },
            RESULTS: { GRANTED: 'granted', DENIED: 'denied', NEVER_ASK_AGAIN: 'never_ask_again' },
            check: async () => {
              access.checks += 1;
              if (access.checkThrows) throw new Error('bridge');
              return access.granted;
            },
            request: async () => {
              access.requests += 1;
              if (access.holdRequests) {
                return new Promise<string>((answer) => {
                  access.heldRequests = [...(access.heldRequests ?? []), answer];
                });
              }
              if (access.requestStatus === 'granted') access.granted = true;
              return access.requestStatus;
            },
          },
          Platform: { OS: platformOS },
        };
      }
      if (request === 'expo-audio') {
        return {
          createAudioPlayer: (_src: unknown, opts: Record<string, unknown>) =>
            makeAudioPlayer(opts),
          setAudioModeAsync: async () => {},
        };
      }
      if (request === 'expo-video') {
        return {
          createVideoPlayer: () => makeVideoPlayer(),
        };
      }
      if (request === '../../../modules/pine-system-volume') {
        return {
          // As on device: only the iOS tap has a meter; Android sends audioSampleUpdate.
          addSmartSpeedRmsListener: (cb: (rms: number) => void) => {
            if (platformOS === 'android') return null;
            smartSpeedRmsListener = cb;
            return { remove: () => (smartSpeedRmsListener = null) };
          },
          configureSpokenAudioSession: () => {
            configureSpokenCalls += 1;
            return true;
          },
          deactivateAudioSession: () => {
            deactivateAudioSessionCalls += 1;
            return true;
          },
          isNativeVoiceBoostSupported: () => native.voiceBoostSupported,
          notePlaybackSessionClaim: () => {},
          setNativeSmartSpeedSamplingEnabled: (enabled: boolean) => {
            smartSpeedSamplingCalls.push(enabled);
            return true;
          },
          setNativeVoiceBoostActive: () => true,
          setNativeVoiceBoostEnabled: () => true,
          setNativeVoiceBoostTarget: () => {},
        };
      }
      if (request === '../downloads/downloadManager') {
        return { localFileExists: () => false };
      }

      if (request.startsWith('.')) {
        const resolvedBase = path.resolve(path.dirname(filePath), request);
        const tsCandidate = `${resolvedBase}.ts`;
        if (fs.existsSync(tsCandidate)) {
          return loadTsModule(tsCandidate);
        }
      }
      return Module.createRequire(filePath)(request);
    };

    const fn = new Function(
      'exports',
      'require',
      'module',
      '__filename',
      '__dirname',
      'performance',
      transpiled.outputText
    );
    const fakePerformance = { now: () => clock.nowMs };
    fn(mod.exports, localRequire, mod, filePath, path.dirname(filePath), fakePerformance);
    tsCache.set(filePath, mod.exports);
    return mod.exports;
  };

  const exportsObj = loadTsModule(AUDIO_CONTROLLER_PATH) as {
    audioController: {
      ensureAudioMode: () => Promise<void>;
      setSmartSpeed: (enabled: boolean) => void;
      requestSmartSpeedPermission: () => Promise<string>;
      refreshAudioAccess: () => void;
      refreshAudioAccessIfUsed: () => void;
      dropStrandedPermissionRequest: () => boolean;
      setVoiceBoost: (enabled: boolean) => void;
      setStatusListener: (cb: (status: Record<string, unknown>) => void) => void;
      setAppInBackground: (inBackground: boolean) => void;
      loadAndPlay: (params: Record<string, unknown>) => Promise<{ generation: number }>;
      play: () => void;
      pause: (opts?: { deactivateImmediately?: boolean }) => void;
      stopAndClear: () => void;
      dispose: () => void;
      setSmartSpeedListener: (cb: (savedDeltaMs: number, isTrimming: boolean) => void) => void;
      applyPlaybackRate: (rate: number) => number;
      seekToMs: (positionMs: number) => Promise<boolean>;
      getGeneration: () => number;
      getActiveEpisodeId: () => string | null;
      takeStartCorrection: (gen: number) => number | undefined;
    };
  };

  /** One Smart Speed level, from the platform's own source, one frame after the last. */
  const emitLevel = (rms: number, frameMs = 50): void => {
    clock.nowMs += frameMs;
    if (platformOS === 'ios') {
      smartSpeedRmsListener?.(rms);
      return;
    }
    fakeAudioPlayer?.emit('audioSampleUpdate', {
      channels: [{ frames: new Array(64).fill(rms) }],
      timestamp: clock.nowMs / 1000,
    });
  };

  return {
    controller: exportsObj.audioController,
    appState,
    native,
    getAudioPlayer: () => fakeAudioPlayer,
    getVideoPlayer: () => fakeVideoPlayer,
    clock,
    emitLevel,
    smartSpeedSamplingCalls,
    getDeactivateCalls: () => deactivateAudioSessionCalls,
    getConfigureSpokenCalls: () => configureSpokenCalls,
  };
}

function makePodcast(): Podcast {
  return {
    id: 'pod_1',
    feedUrl: 'https://example.com/feed.xml',
    title: 'Spruce Show',
    author: 'Host',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    lastRefreshedAt: 0,
    subscribedAt: 0,
    updatedAt: 1000,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
  };
}

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'ep_audio',
    podcastId: 'pod_1',
    guid: 'g_1',
    title: 'Episode 1',
    description: '',
    pubDate: 1_800_000_000_000,
    durationMs: 600_000,
    positionMs: 0,
    mediaUrl: 'https://cdn.example.com/ep1.mp3',
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: 5_000_000,
    isPlayed: false,
    isStarred: false,
    downloadStatus: 'not_downloaded',
    downloadProgress: 0,
    chapters: [],
    bookmarks: [],
    addedAt: 1_800_000_000_000,
    ...overrides,
  };
}

describe('audioController battery optimizations', () => {
  it('configures 500ms audio updateInterval and platform-specific keepAudioSessionActive', async () => {
    const ios = createHarness('ios');
    await ios.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: false,
    });
    assert.equal(ios.getAudioPlayer()?.options.updateInterval, 500);
    assert.equal(ios.getAudioPlayer()?.options.keepAudioSessionActive, true);
    ios.controller.dispose();

    const android = createHarness('android');
    await android.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: false,
    });
    assert.equal(android.getAudioPlayer()?.options.updateInterval, 500);
    assert.equal(android.getAudioPlayer()?.options.keepAudioSessionActive, false);
    android.controller.dispose();
  });

  it('gates PineSmartSpeedMeter sampling strictly on smartSpeed && audio && playing across all transitions', async () => {
    const h = createHarness('ios');
    h.controller.setSmartSpeed(true);
    // Not playing yet: must stay false
    assert.deepEqual(h.smartSpeedSamplingCalls, [false]);

    await h.controller.ensureAudioMode();
    assert.deepEqual(h.smartSpeedSamplingCalls, [false]);

    // loadAndPlay audio with smartSpeed: true + autoPlay: true -> turns ON
    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: true,
    });
    assert.equal(h.smartSpeedSamplingCalls.at(-1), true);

    // Pause -> turns OFF
    h.controller.pause();
    assert.equal(h.smartSpeedSamplingCalls.at(-1), false);

    // Play -> turns ON
    h.controller.play();
    assert.equal(h.smartSpeedSamplingCalls.at(-1), true);

    // loadAndPlay with per-show smartSpeed: false -> turns OFF even while auto-playing
    await h.controller.loadAndPlay({
      episode: makeEpisode({ id: 'ep_audio_2' }),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: false,
    });
    assert.equal(h.smartSpeedSamplingCalls.at(-1), false);

    // Enable smartSpeed live while playing -> turns ON
    h.controller.setSmartSpeed(true);
    assert.equal(h.smartSpeedSamplingCalls.at(-1), true);

    // Playback finish -> turns OFF
    const ap = h.getAudioPlayer()!;
    ap.emit('playbackStatusUpdate', {
      currentTime: 600,
      duration: 600,
      playing: true,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: false,
      error: null,
    });
    ap.playing = false;
    ap.emit('playbackStatusUpdate', {
      currentTime: 600,
      duration: 600,
      playing: false,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: true,
      error: null,
    });
    assert.equal(h.smartSpeedSamplingCalls.at(-1), false);

    // Play then switch to video -> turns OFF
    h.controller.play();
    assert.equal(h.smartSpeedSamplingCalls.at(-1), true);
    await h.controller.loadAndPlay({
      episode: makeEpisode({
        id: 'ep_video',
        mediaType: 'video',
        mediaUrl: 'https://cdn.example.com/ep.mp4',
        mimeType: 'video/mp4',
      }),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: true,
    });
    assert.equal(h.smartSpeedSamplingCalls.at(-1), false);

    h.controller.dispose();
  });

  it('throttles video timeUpdateEventInterval to 1s in background/PiP, stops on pause/switch, and releases video media on switch/stop', async () => {
    const h = createHarness('android');
    const statuses: Record<string, unknown>[] = [];
    h.controller.setStatusListener((st) => statuses.push(st));

    await h.controller.loadAndPlay({
      episode: makeEpisode({
        id: 'ep_video',
        mediaType: 'video',
        mediaUrl: 'https://cdn.example.com/ep.mp4',
        mimeType: 'video/mp4',
      }),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
    });
    const vp = h.getVideoPlayer()!;
    assert.equal(vp.timeUpdateEventInterval, 0.5);

    // Background / PiP -> throttles to 1.0s while STILL emitting status so sleep timer & Smart Skip run
    h.controller.setAppInBackground(true);
    assert.equal(vp.timeUpdateEventInterval, 1.0);
    const beforeBgTick = statuses.length;
    vp.currentTime = 55;
    vp.emit('timeUpdate');
    assert.equal(statuses.length, beforeBgTick + 1);
    assert.equal(statuses.at(-1)?.positionMs, 55_000);

    // Foreground resume -> restores 0.5s AND snaps UI immediately to live position
    vp.currentTime = 77;
    h.controller.setAppInBackground(false);
    assert.equal(vp.timeUpdateEventInterval, 0.5);
    assert.equal(statuses.length, beforeBgTick + 2);
    assert.equal(statuses.at(-1)?.positionMs, 77_000);

    // Pause -> interval drops to 0
    h.controller.pause();
    assert.equal(vp.timeUpdateEventInterval, 0);

    // Play -> restores 0.5
    h.controller.play();
    assert.equal(vp.timeUpdateEventInterval, 0.5);

    // Switch back to audio -> interval 0 AND replaceAsync(null) frees decoder
    await h.controller.loadAndPlay({
      episode: makeEpisode({ id: 'ep_audio' }),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
    });
    assert.equal(vp.timeUpdateEventInterval, 0);
    assert.equal(vp.replaceAsyncCalls.at(-1), null);

    // Load video again then stopAndClear -> interval 0 AND replaceAsync(null)
    await h.controller.loadAndPlay({
      episode: makeEpisode({
        id: 'ep_video_2',
        mediaType: 'video',
        mediaUrl: 'https://cdn.example.com/ep2.mp4',
        mimeType: 'video/mp4',
      }),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
    });
    assert.equal(vp.timeUpdateEventInterval, 0.5);
    h.controller.stopAndClear();
    assert.equal(vp.timeUpdateEventInterval, 0);
    assert.equal(vp.replaceAsyncCalls.at(-1), null);

    h.controller.dispose();
  });

  it('deactivates iOS AVAudioSession immediately on stopAndClear and pause({ deactivateImmediately: true })', async () => {
    const h = createHarness('ios');
    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
    });
    assert.equal(h.getDeactivateCalls(), 0);

    // Normal pause does NOT deactivate immediately (keeps AirPods/Lock Screen resume alive for 120s)
    h.controller.pause();
    assert.equal(h.getDeactivateCalls(), 0);

    // Explicit immediate pause (e.g. sleep timer) deactivates right away
    h.controller.play();
    h.controller.pause({ deactivateImmediately: true });
    assert.equal(h.getDeactivateCalls(), 1);

    // stopAndClear deactivates right away
    h.controller.play();
    h.controller.stopAndClear();
    assert.equal(h.getDeactivateCalls(), 2);

    h.controller.dispose();
  });

  it('deactivates iOS AVAudioSession after 120s pause, 3s finish, and cancels on resume or auto-advance', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const h = createHarness('ios');

    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
    });
    const ap = h.getAudioPlayer()!;

    // Initial unloaded non-playing status during stream start must NOT trigger deactivation
    ap.isLoaded = false;
    ap.playing = false;
    ap.emit('playbackStatusUpdate', {
      currentTime: 0,
      duration: 0,
      playing: false,
      isBuffering: false,
      isLoaded: false,
      didJustFinish: false,
      error: null,
    });
    t.mock.timers.tick(130_000);
    assert.equal(h.getDeactivateCalls(), 0);

    // Native confirms loaded + playing
    ap.isLoaded = true;
    ap.playing = true;
    ap.emit('playbackStatusUpdate', {
      currentTime: 5,
      duration: 600,
      playing: true,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: false,
      error: null,
    });

    // External pause (AirPods / Lock Screen): stays active at 90s, deactivates at 120s
    ap.playing = false;
    ap.emit('playbackStatusUpdate', {
      currentTime: 10,
      duration: 600,
      playing: false,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: false,
      error: null,
    });
    t.mock.timers.tick(90_000);
    assert.equal(h.getDeactivateCalls(), 0);
    t.mock.timers.tick(30_000);
    assert.equal(h.getDeactivateCalls(), 1);

    // Resume then brief pause (60s) then resume -> no deactivation
    ap.playing = true;
    ap.emit('playbackStatusUpdate', {
      currentTime: 11,
      duration: 600,
      playing: true,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: false,
      error: null,
    });
    h.controller.pause();
    t.mock.timers.tick(60_000);
    assert.equal(h.getDeactivateCalls(), 1);
    h.controller.play();
    t.mock.timers.tick(120_000);
    assert.equal(h.getDeactivateCalls(), 1);

    // Episode finishes without advancing -> deactivates in 3s
    ap.playing = false;
    ap.emit('playbackStatusUpdate', {
      currentTime: 600,
      duration: 600,
      playing: false,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: true,
      error: null,
    });
    t.mock.timers.tick(2_999);
    assert.equal(h.getDeactivateCalls(), 1);
    t.mock.timers.tick(1);
    assert.equal(h.getDeactivateCalls(), 2);

    // Episode finishes AND advances via loadAndPlay within 3s -> cancels deactivation
    ap.playing = true;
    ap.emit('playbackStatusUpdate', {
      currentTime: 599,
      duration: 600,
      playing: true,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: false,
      error: null,
    });
    ap.playing = false;
    ap.emit('playbackStatusUpdate', {
      currentTime: 600,
      duration: 600,
      playing: false,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: true,
      error: null,
    });
    t.mock.timers.tick(500);
    await h.controller.loadAndPlay({
      episode: makeEpisode({ id: 'ep_next' }),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
    });
    t.mock.timers.tick(5_000);
    assert.equal(h.getDeactivateCalls(), 2);

    h.controller.dispose();
  });
});

describe('audioController Smart Speed keeps the player at the expected rate', () => {
  const GENTLE_BOOST = 1.45;
  const SPEECH_RMS = 0.1; // -20 dBFS
  const SILENCE_RMS = 1e-5; // -100 dBFS: below every threshold, but not exact zeros

  async function startSmartSpeedEpisode(platformOS: 'ios' | 'android' = 'ios') {
    const h = createHarness(platformOS);
    const events: [number, boolean][] = [];
    h.controller.setSmartSpeedListener((savedDeltaMs, isTrimming) =>
      events.push([savedDeltaMs, isTrimming])
    );
    h.controller.setSmartSpeed(true);
    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: true,
    });
    return { h, ap: h.getAudioPlayer()!, events };
  }

  function emitStatus(ap: FakeAudioPlayer, overrides: Record<string, unknown> = {}): void {
    ap.emit('playbackStatusUpdate', { ...ap.currentStatus, ...overrides });
  }

  /** Feeds silence until Gentle boosts (550 ms hold at 50 ms frames). */
  function boostWithSilence(h: ReturnType<typeof createHarness>, ap: FakeAudioPlayer): void {
    for (let i = 0; i < 30 && ap.playbackRate !== GENTLE_BOOST; i++) h.emitLevel(SILENCE_RMS);
    assert.equal(ap.playbackRate, GENTLE_BOOST);
  }

  function savedMs(events: [number, boolean][]): number {
    return events.reduce((sum, [savedDeltaMs]) => sum + savedDeltaMs, 0);
  }

  it('retries a manual rate change the player refused', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    ap.refusesRate = true;
    h.controller.applyPlaybackRate(1.5);
    assert.equal(ap.playbackRate, 1);

    ap.refusesRate = false;
    emitStatus(ap);
    assert.equal(ap.playbackRate, 1.5);
    h.controller.dispose();
  });

  it('applies the base rate before play() when the restore at pause was refused', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    ap.refusesRate = true;
    h.controller.pause();
    assert.equal(ap.playbackRate, GENTLE_BOOST);

    ap.refusesRate = false;
    h.controller.play();
    assert.equal(ap.ratesAtPlay.at(-1), 1);
    h.controller.dispose();
  });

  it('keeps a boost that started before the first loaded status', async () => {
    const { h, ap, events } = await startSmartSpeedEpisode();
    boostWithSilence(h, ap);
    emitStatus(ap); // the once-per-load rate re-apply
    assert.equal(ap.playbackRate, GENTLE_BOOST);
    assert.deepEqual(events.at(-1), [0, true]);

    h.emitLevel(SPEECH_RMS);
    assert.equal(ap.playbackRate, 1, 'the trim still ends on speech');
    h.controller.dispose();
  });

  it('corrects a status that reports a rate other than the expected one', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    h.emitLevel(SPEECH_RMS);
    assert.equal(ap.playbackRate, 1);

    // An iOS media-services reset puts the old boost back behind the controller's back.
    ap.playbackRate = GENTLE_BOOST;
    emitStatus(ap);
    assert.equal(ap.playbackRate, 1);

    // While trimming, the boost is the expected rate.
    boostWithSilence(h, ap);
    ap.playbackRate = 1;
    emitStatus(ap);
    assert.equal(ap.playbackRate, GENTLE_BOOST);
    h.controller.dispose();
  });

  it('ends the boost on stopAndClear()', async () => {
    const { h, ap, events } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    h.controller.stopAndClear();
    assert.equal(ap.playbackRate, 1);
    assert.deepEqual(events.at(-1), [0, false]);
    h.controller.dispose();
  });

  it('ends the boost while Android buffers with playing set, and counts no saved time', async () => {
    const { h, ap, events } = await startSmartSpeedEpisode('android');
    emitStatus(ap);
    boostWithSilence(h, ap);
    const savedBeforeMs = savedMs(events);

    // ExoPlayer rebuffers: the status still says playing, but nothing plays.
    emitStatus(ap, { isBuffering: true, isLoaded: false });
    assert.equal(ap.playbackRate, 1);
    assert.deepEqual(events.at(-1), [0, false]);

    h.clock.nowMs += 3000;
    emitStatus(ap, { isBuffering: true, isLoaded: false });
    emitStatus(ap);
    assert.equal(ap.playbackRate, 1, 'playback resumes at the base rate');
    assert.equal(savedMs(events), savedBeforeMs);
    h.controller.dispose();
  });

  it('restarts the hold after a short rebuffer inside a pause', async () => {
    const { h, ap } = await startSmartSpeedEpisode('android');
    emitStatus(ap);
    for (let i = 0; i < 6; i++) h.emitLevel(SILENCE_RMS); // 250 ms of Gentle's 550 ms hold
    emitStatus(ap, { isBuffering: true, isLoaded: false });
    h.emitLevel(SILENCE_RMS, 45); // a 90 ms rebuffer: these frames wait for playback
    h.emitLevel(SILENCE_RMS, 45);
    emitStatus(ap);

    let frames = 0;
    while (ap.playbackRate !== GENTLE_BOOST && frames < 40) {
      h.emitLevel(SILENCE_RMS);
      frames += 1;
    }
    assert.equal(frames, 12, 'a full 550 ms hold after the rebuffer');
    h.controller.dispose();
  });

  it('makes no rate change and counts no time during a long rebuffer', async () => {
    const { h, ap, events } = await startSmartSpeedEpisode('android');
    emitStatus(ap);
    h.emitLevel(SPEECH_RMS);
    const callsBefore = ap.rateCalls.length;
    const savedBeforeMs = savedMs(events);

    // 10 s of rebuffering, with near-zero frames from the stalled Visualizer.
    for (let t = 0; t < 10_000; t += 50) {
      if (t % 500 === 0) emitStatus(ap, { isBuffering: true, isLoaded: false });
      h.emitLevel(SILENCE_RMS);
    }
    assert.deepEqual(ap.rateCalls.slice(callsBefore), []);
    assert.equal(savedMs(events), savedBeforeMs);

    emitStatus(ap);
    boostWithSilence(h, ap); // Smart Speed works again once playback resumes
    h.controller.dispose();
  });

  it('checks for a stalled meter before it corrects the rate', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    ap.playbackRate = 1; // the player lost the boost
    h.clock.nowMs += 1100; // and the meter stopped
    const callsBefore = ap.rateCalls.length;
    emitStatus(ap);
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [1], 'no expired boost applied again');
    h.controller.dispose();
  });

  it('retries a refused restore on meter frames, at most every 250 ms', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    ap.refusesRate = true;
    h.emitLevel(SPEECH_RMS); // the wake's restore is refused
    const callsAfterWake = ap.rateCalls.length;
    for (let i = 0; i < 20; i++) h.emitLevel(SPEECH_RMS); // 1 s of frames
    assert.equal(ap.rateCalls.length - callsAfterWake, 4);

    ap.refusesRate = false;
    for (let i = 0; i < 5; i++) h.emitLevel(SPEECH_RMS);
    assert.equal(ap.playbackRate, 1, 'base rate back within 250 ms');
    h.controller.dispose();
  });

  it('applies the expected rate before the deferred-seek autoplay', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    ap.refusesRate = true;
    ap.isLoaded = false;
    await h.controller.loadAndPlay({
      episode: makeEpisode({ id: 'ep_audio_2' }),
      podcast: makePodcast(),
      startPositionMs: 30_000,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: true,
    });
    ap.isLoaded = true;
    emitStatus(ap, { playing: false }); // loaded: the deferred seek starts; its rate re-apply is refused
    assert.equal(ap.playbackRate, GENTLE_BOOST);
    ap.refusesRate = false;
    await new Promise((resolve) => setImmediate(resolve)); // the seek resolves and plays
    assert.equal(ap.ratesAtPlay.at(-1), 1);
    h.controller.dispose();
  });

  it('restarts silence timing when the position jumps (lock-screen skip)', async () => {
    const { h, ap, events } = await startSmartSpeedEpisode();
    emitStatus(ap);
    for (let i = 0; i < 6; i++) h.emitLevel(SILENCE_RMS); // 250 ms of the hold
    ap.currentTime += 30; // the lock screen seeks the native player directly
    emitStatus(ap);
    let frames = 0;
    while (ap.playbackRate !== GENTLE_BOOST && frames < 40) {
      h.emitLevel(SILENCE_RMS);
      frames += 1;
    }
    assert.equal(frames, 12, 'a full hold after the jump');

    emitStatus(ap);
    assert.equal(ap.playbackRate, GENTLE_BOOST, 'a status on schedule keeps the boost');
    ap.currentTime -= 15;
    emitStatus(ap);
    assert.equal(ap.playbackRate, 1);
    assert.deepEqual(events.at(-1), [0, false]);
    h.controller.dispose();
  });

  it('caps a boost at 4 s; a seek does not re-arm it, speech or a new episode does', async () => {
    const { h, ap } = await startSmartSpeedEpisode('android');
    emitStatus(ap);
    h.emitLevel(SPEECH_RMS);
    // A broken meter: levels under the threshold while speech plays, statuses every 500 ms.
    const feedSilence = (ms: number) => {
      for (let t = 50; t <= ms; t += 50) {
        h.emitLevel(SILENCE_RMS);
        if (t % 500 === 0) emitStatus(ap);
      }
    };
    boostWithSilence(h, ap);
    let boostedMs = 0;
    while (ap.playbackRate === GENTLE_BOOST && boostedMs < 10_000) {
      feedSilence(50);
      boostedMs += 50;
    }
    assert.equal(ap.playbackRate, 1);
    assert.ok(boostedMs > 4000 - 100 && boostedMs <= 4100, `boost ended after ${boostedMs} ms`);

    await h.controller.seekToMs(120_000);
    const callsAfterCap = ap.rateCalls.length;
    feedSilence(3000);
    assert.deepEqual(ap.rateCalls.slice(callsAfterCap), [], 'a seek does not re-arm the boost');

    h.emitLevel(SPEECH_RMS);
    boostWithSilence(h, ap); // speech proves the meter: boosts are back
    feedSilence(5000); // capped again

    await h.controller.loadAndPlay({
      episode: makeEpisode({ id: 'ep_audio_2' }),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: true,
    });
    boostWithSilence(h, ap); // a new episode clears the cap
    h.controller.dispose();
  });

  it('corrects the rate in the same status as a position jump, with one call at most', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    h.emitLevel(SPEECH_RMS);
    assert.equal(ap.playbackRate, 1);

    // An iOS media reset puts an old boost back, and the lock screen skips at the same time.
    ap.playbackRate = GENTLE_BOOST;
    ap.currentTime += 30;
    let callsBefore = ap.rateCalls.length;
    emitStatus(ap);
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [1]);

    // A jump during a boost: the restore is the only rate call.
    h.clock.nowMs += 2000; // past the wake cooldown
    boostWithSilence(h, ap);
    ap.currentTime += 30;
    callsBefore = ap.rateCalls.length;
    emitStatus(ap);
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [1]);
    h.controller.dispose();
  });

  it('keeps the post-wake cooldown through a rebuffer', async () => {
    const { h, ap } = await startSmartSpeedEpisode('android');
    emitStatus(ap);
    boostWithSilence(h, ap);
    h.emitLevel(SPEECH_RMS); // wake: Gentle waits 650 ms before it looks for silence again
    emitStatus(ap, { isBuffering: true, isLoaded: false });
    emitStatus(ap);
    let frames = 0;
    while (ap.playbackRate !== GENTLE_BOOST && frames < 60) {
      h.emitLevel(SILENCE_RMS);
      frames += 1;
    }
    assert.equal(frames, 24, '650 ms cooldown, then the 550 ms hold');
    h.controller.dispose();
  });

  it('falls through to the rate check when the restore at a jump is refused', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    ap.refusesNextRates = 1; // the restore at the jump is refused, a retry is not
    ap.currentTime += 30;
    emitStatus(ap);
    assert.equal(ap.playbackRate, 1, 'corrected in the same status');
    h.controller.dispose();
  });

  it('ends a lost boost with stale levels instead of applying it again', async () => {
    const { h, ap, events } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    const callsBefore = ap.rateCalls.length;
    ap.playbackRate = 1; // the player lost the boost
    h.clock.nowMs += 600; // and no level came for longer than 500 ms
    emitStatus(ap);
    assert.deepEqual(events.at(-1)?.[1], false);
    h.clock.nowMs += 600; // later the stall check runs too
    emitStatus(ap);
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [1], 'no 1x -> 1.45x -> 1x');
    h.controller.dispose();
  });

  it('applies the expected rate once on the first playing status after a rebuffer', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    emitStatus(ap, { playing: false, isBuffering: true }); // iOS: AVPlayer waits to play
    ap.playbackRate = GENTLE_BOOST; // and resumes at its requested rate, the old boost
    const callsBefore = ap.rateCalls.length;
    emitStatus(ap, { playbackRate: 1 }); // although the status reports the base rate
    assert.equal(ap.playbackRate, 1);
    emitStatus(ap);
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [1], 'one call per rebuffer');
    h.controller.dispose();
  });

  it('does not boost again after a stall until the meter hears speech', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    h.clock.nowMs += 1100; // the meter stalls
    emitStatus(ap);
    assert.equal(ap.playbackRate, 1);
    const callsAfterStall = ap.rateCalls.length;
    for (let t = 50; t <= 5000; t += 50) {
      h.emitLevel(SILENCE_RMS); // it recovers, with levels under the threshold only
      if (t % 500 === 0) emitStatus(ap);
    }
    assert.deepEqual(ap.rateCalls.slice(callsAfterStall), [], 'no second boost');
    h.emitLevel(SPEECH_RMS);
    boostWithSilence(h, ap);
    h.controller.dispose();
  });

  it('ends a lost boost with stale levels at a 1.25x base, whatever rate the player reports', async () => {
    const h = createHarness('ios');
    h.controller.setSmartSpeed(true);
    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.25,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: true,
    });
    const ap = h.getAudioPlayer()!;
    emitStatus(ap);
    for (let i = 0; i < 30 && ap.playbackRate === 1.25; i++) h.emitLevel(SILENCE_RMS);
    assert.ok(ap.playbackRate > 1.25, 'boosted');
    const callsBefore = ap.rateCalls.length;
    ap.playbackRate = 1; // the player dropped to 1x, which is not the base rate
    h.clock.nowMs += 600; // and no level came for longer than 500 ms
    emitStatus(ap);
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [1.25], 'the boost is not applied again');
    h.controller.dispose();
  });

  it('leaves the rate alone on statuses while Smart Speed is off', async () => {
    const h = createHarness('ios');
    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.5,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: false,
    });
    const ap = h.getAudioPlayer()!;
    emitStatus(ap); // the load's own rate re-apply
    emitStatus(ap); // a playing status at 1.5x confirms it
    assert.equal(ap.playbackRate, 1.5);
    ap.playbackRate = 2; // an external controller (Android Auto, a media key, Siri)
    const callsBefore = ap.rateCalls.length;
    emitStatus(ap);
    emitStatus(ap, { isBuffering: true, isLoaded: false });
    emitStatus(ap); // the first playing status after a rebuffer too
    assert.deepEqual(ap.rateCalls.slice(callsBefore), []);
    assert.equal(ap.playbackRate, 2);
    h.controller.dispose();
  });

  it('confirms a boost that ended during a rebuffer, also after Smart Speed is turned off', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    emitStatus(ap, { playing: false, isBuffering: true }); // iOS: AVPlayer waits to play
    ap.playbackRate = GENTLE_BOOST; // and ignores the restore: it resumes at the old boost
    h.controller.setSmartSpeed(false); // during the wait
    const callsBefore = ap.rateCalls.length;
    emitStatus(ap, { playbackRate: 1 }); // the status reports the cached rate
    emitStatus(ap);
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [1], 'one call, to the base rate');
    assert.equal(ap.playbackRate, 1);
    h.controller.dispose();
  });

  it('confirms a restore that AVPlayer cached while it waited, with Smart Speed off', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    emitStatus(ap); // a status during the boost shows the boost
    ap.waiting = true; // AVPlayer waits to play, before JS gets a buffering status
    h.controller.setSmartSpeed(false); // the restore is cached only
    emitStatus(ap, { isBuffering: true });
    emitStatus(ap, { playing: true }); // a playing status while AVPlayer waits: cached again
    ap.waiting = false; // AVPlayer resumes at its requested rate, the old boost
    assert.equal(ap.playbackRate, GENTLE_BOOST);
    emitStatus(ap); // still 1.45x: the rate is applied again
    assert.equal(ap.playbackRate, 1);
    emitStatus(ap); // the live player plays 1x: the restore is confirmed
    ap.playbackRate = 2; // later an external controller sets 2x
    const callsBefore = ap.rateCalls.length;
    emitStatus(ap);
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [], 'Smart Speed is off: 2x stays');
    h.controller.dispose();
  });

  it('confirms a speed change that AVPlayer cached while it waited, with Smart Speed off', async () => {
    const h = createHarness('ios');
    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.5,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: true,
    });
    const ap = h.getAudioPlayer()!;
    emitStatus(ap); // the load's own rate re-apply
    emitStatus(ap); // a playing status at 1.5x confirms it
    assert.equal(ap.playbackRate, 1.5);
    ap.waiting = true; // AVPlayer waits to play, before JS gets a buffering status
    h.controller.applyPlaybackRate(1.0); // the listener picks 1x, cached only
    h.controller.setSmartSpeed(false); // and turns Smart Speed off
    emitStatus(ap, { isBuffering: true });
    emitStatus(ap, { playing: true }); // a playing status while AVPlayer waits: cached again
    ap.waiting = false; // AVPlayer resumes at its requested rate, 1.5x
    assert.equal(ap.playbackRate, 1.5);
    emitStatus(ap); // still 1.5x: 1x is applied again
    assert.equal(ap.playbackRate, 1);
    emitStatus(ap); // the live player plays 1x: the change is confirmed
    ap.playbackRate = 2; // later an external controller sets 2x
    const callsBefore = ap.rateCalls.length;
    emitStatus(ap);
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [], 'Smart Speed is off: 2x stays');
    h.controller.dispose();
  });

  it('confirms a write from the live player, not from a late queued status', async () => {
    for (const lateMs of [750, 5000]) {
      const h = createHarness('ios');
      await h.controller.loadAndPlay({
        episode: makeEpisode(),
        podcast: makePodcast(),
        startPositionMs: 0,
        playbackRate: 1.25,
        skipForwardSeconds: 30,
        skipBackwardSeconds: 15,
        autoPlay: true,
        smartSpeed: true,
      });
      const ap = h.getAudioPlayer()!;
      emitStatus(ap);
      emitStatus(ap);
      const queued = ap.currentStatus; // a playing status at 1.25x, queued before the boost
      for (let i = 0; i < 30 && ap.playbackRate === 1.25; i++) h.emitLevel(SILENCE_RMS);
      assert.equal(ap.playbackRate, 1.8);
      ap.waiting = true; // AVPlayer starts to wait
      h.controller.setSmartSpeed(false); // the restore is cached only
      const callsBefore = ap.rateCalls.length;
      h.clock.nowMs += lateMs; // a busy JS thread
      ap.emit('playbackStatusUpdate', queued); // shows 1.25x, but AVPlayer is not playing
      assert.deepEqual(ap.rateCalls.slice(callsBefore), [], `${lateMs} ms: no write`);
      ap.waiting = false; // AVPlayer resumes at its requested rate, the old boost
      emitStatus(ap);
      assert.deepEqual(ap.rateCalls.slice(callsBefore), [1.25], `${lateMs} ms: restored`);
      emitStatus(ap); // the live player plays 1.25x: the restore is confirmed
      ap.playbackRate = 2; // later an external controller sets 2x
      emitStatus(ap);
      assert.deepEqual(ap.rateCalls.slice(callsBefore), [1.25], `${lateMs} ms: 2x stays`);
      h.controller.dispose();
    }
  });

  it('keeps retrying a refused restore when a queued status shows the base rate', async () => {
    const { h, ap } = await startSmartSpeedEpisode();
    emitStatus(ap);
    const queued = ap.currentStatus; // a playing status at 1x, queued before the boost
    boostWithSilence(h, ap);
    ap.refusesNextRates = 1;
    h.emitLevel(SPEECH_RMS); // the wake's restore is refused
    assert.equal(ap.playbackRate, GENTLE_BOOST);
    ap.emit('playbackStatusUpdate', queued); // shows 1x, but the live player plays 1.45x
    assert.equal(ap.playbackRate, 1, 'the restore is applied again');
    h.controller.dispose();
  });

  it('forgets a refused rate once a playing status shows the expected rate', async () => {
    const h = createHarness('ios');
    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: false,
    });
    const ap = h.getAudioPlayer()!;
    emitStatus(ap); // the load's own rate re-apply
    ap.refusesNextRates = 1;
    h.controller.applyPlaybackRate(1.0); // refused, but the player has 1x already
    emitStatus(ap);
    ap.playbackRate = 2; // later an external controller sets 2x
    const callsBefore = ap.rateCalls.length;
    emitStatus(ap);
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [], 'Smart Speed is off: 2x stays');
    assert.equal(ap.playbackRate, 2);
    h.controller.dispose();
  });

  it('ends a lost boost that reached the 4 s cap instead of applying it again', async () => {
    const { h, ap, events } = await startSmartSpeedEpisode();
    emitStatus(ap);
    boostWithSilence(h, ap);
    const boostAtMs = h.clock.nowMs;
    // Levels under the threshold until one frame before the cap, statuses every 500 ms.
    while (h.clock.nowMs < boostAtMs + 4000 - 50) {
      h.emitLevel(SILENCE_RMS);
      if ((h.clock.nowMs - boostAtMs) % 500 === 0) emitStatus(ap);
    }
    assert.equal(ap.playbackRate, GENTLE_BOOST);
    ap.setPlaybackRate(1); // the player drops the boost (an iOS media-services reset)
    const callsBefore = ap.rateCalls.length;
    h.clock.nowMs += 100; // the meter stopped: the last level is fresh, the boost 4 s old
    emitStatus(ap);
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [1], 'the boost is not applied again');
    assert.equal(events.at(-1)?.[1], false);
    h.controller.dispose();
  });

  it('feeds the next item at once after a rebuffer, without waiting for its first status', async () => {
    const { h, ap } = await startSmartSpeedEpisode('android');
    emitStatus(ap);
    emitStatus(ap, { isBuffering: true, isLoaded: false });
    await h.controller.loadAndPlay({
      episode: makeEpisode({ id: 'ep_audio_2' }),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: true,
    });
    boostWithSilence(h, ap);
    h.controller.dispose();
  });
});

describe('a Notes tap while an advance loads (round 9 I28)', () => {
  const load = (id: string) => ({
    episode: makeEpisode({ id }),
    podcast: makePodcast(),
    startPositionMs: 0,
    playbackRate: 1.0,
    skipForwardSeconds: 30,
    skipBackwardSeconds: 15,
    autoPlay: true,
  });

  it('does not seek the store episode in place once the player loads another', async () => {
    const h = createHarness('ios');
    await h.controller.loadAndPlay(load('ep_a'));
    const storeGeneration = h.controller.getGeneration();
    const tapOnA = () =>
      canSeekInPlace({
        episodeId: 'ep_a',
        storeGeneration,
        playerGeneration: h.controller.getGeneration(),
        playerEpisodeId: h.controller.getActiveEpisodeId(),
        requestLoading: false,
      });
    assert.equal(tapOnA(), true);
    // The advance's load starts; the store still shows A until the load commits.
    const advance = h.controller.loadAndPlay(load('ep_b'));
    assert.equal(tapOnA(), false);
    await advance;
    assert.equal(h.controller.getActiveEpisodeId(), 'ep_b');
    assert.equal(tapOnA(), false);
    h.controller.dispose();
  });
});

describe('a native seek that fails is reported to the caller (1.0.2 review round 3: Neon F3, Astra F7, DeepSeek F3)', () => {
  const load = {
    episode: makeEpisode(),
    podcast: makePodcast(),
    startPositionMs: 0,
    playbackRate: 1.0,
    skipForwardSeconds: 30,
    skipBackwardSeconds: 15,
    autoPlay: true,
  };

  it('answers true once the player took the seek, false when the native seek rejected', async () => {
    const h = createHarness('ios');
    await h.controller.loadAndPlay(load);
    const ap = h.getAudioPlayer()!;
    assert.equal(await h.controller.seekToMs(120_000), true);
    assert.equal(ap.currentTime, 120);
    ap.seekTo = async () => {
      throw new Error('seek refused');
    };
    assert.equal(await h.controller.seekToMs(60_000), false);
    h.controller.dispose();
  });

  it('answers true for a seek kept for when the player has loaded', async () => {
    const h = createHarness('ios');
    await h.controller.loadAndPlay(load);
    h.getAudioPlayer()!.isLoaded = false;
    assert.equal(await h.controller.seekToMs(90_000), true);
    h.controller.dispose();
  });

  it('answers false with no player to seek', async () => {
    const h = createHarness('ios');
    assert.equal(await h.controller.seekToMs(90_000), false);
    h.controller.dispose();
  });
});

describe('a checked start never plays past the measured end (1.0.4 round 4: Carbon F1, Astra F19)', () => {
  // The feed says 60 min; this listener's assembled stream lasts 55 min; the shared time is 56:40.
  const FEED_SAYS = makeEpisode({ id: 'ep_link', durationMs: 3_600_000 });
  const LINK_AT_MS = 3_400_000;
  const SAVED_PLACE_MS = 90_000;
  const STREAM_SEC = 3300;
  const linkCheck = { startMs: LINK_AT_MS, fallbackMs: SAVED_PLACE_MS, endGuardMs: 0 };
  const linkLoad = {
    episode: FEED_SAYS,
    podcast: makePodcast(),
    startPositionMs: LINK_AT_MS,
    playbackRate: 1.0,
    skipForwardSeconds: 30,
    skipBackwardSeconds: 15,
    autoPlay: true,
    startCheck: linkCheck,
  };

  /** A player made by a first load, then a stream that is still loading when the link loads. */
  async function loadingStream(durationSec: number) {
    const h = createHarness('ios');
    const statuses: Record<string, unknown>[] = [];
    h.controller.setStatusListener((st) => statuses.push(st));
    await h.controller.loadAndPlay({ ...linkLoad, startPositionMs: 0, startCheck: null, episode: makeEpisode() });
    const ap = h.getAudioPlayer()!;
    const seeks: number[] = [];
    ap.seekTo = async (sec) => {
      seeks.push(sec);
      ap.currentTime = sec;
    };
    ap.isLoaded = false;
    ap.duration = durationSec;
    ap.pause();
    const playsBefore = ap.playCalls;
    return { h, ap, statuses, seeks, playsBefore };
  }

  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const emit = (ap: FakeAudioPlayer, overrides: Record<string, unknown> = {}) =>
    ap.emit('playbackStatusUpdate', { ...ap.currentStatus, ...overrides });

  it('seeks once, to the saved place, and plays on there when the loaded stream is shorter', async () => {
    const { h, ap, statuses, seeks, playsBefore } = await loadingStream(STREAM_SEC);
    const { generation } = await h.controller.loadAndPlay(linkLoad);
    ap.isLoaded = true;
    emit(ap, { playing: false }); // loaded: the deferred start seek runs now
    await settle();
    assert.deepEqual(seeks, [SAVED_PLACE_MS / 1000], 'one native seek, never past the end');
    assert.equal(ap.playCalls, playsBefore + 1, 'the intended play goes on');
    emit(ap);
    assert.equal(statuses.at(-1)!.positionMs, SAVED_PLACE_MS);
    assert.equal(statuses.at(-1)!.didJustFinish, false);
    assert.equal(h.controller.takeStartCorrection(generation - 1), undefined, 'only for its own load');
    assert.equal(h.controller.takeStartCorrection(generation), SAVED_PLACE_MS, 'the store learns the new start');
    assert.equal(h.controller.takeStartCorrection(generation), undefined, 'once');
    h.controller.dispose();
  });

  it('keeps a start inside the stream exactly', async () => {
    const { h, ap, seeks } = await loadingStream(STREAM_SEC);
    const inside = { ...linkLoad, startPositionMs: 600_000, startCheck: { ...linkCheck, startMs: 600_000 } };
    const { generation } = await h.controller.loadAndPlay(inside);
    ap.isLoaded = true;
    emit(ap, { playing: false });
    await settle();
    assert.deepEqual(seeks, [600]);
    assert.equal(h.controller.takeStartCorrection(generation), undefined);
    h.controller.dispose();
  });

  it('checks the start when the player loads at once (a local file), and keeps it for the store', async () => {
    const { h, ap, statuses, seeks } = await loadingStream(STREAM_SEC);
    ap.isLoaded = true;
    const { generation } = await h.controller.loadAndPlay(linkLoad);
    assert.deepEqual(seeks, [SAVED_PLACE_MS / 1000]);
    emit(ap); // a status the store drops: it has not committed the load yet
    assert.ok(statuses.length > 0);
    assert.equal(h.controller.takeStartCorrection(generation), SAVED_PLACE_MS);
    h.controller.dispose();
  });

  it('corrects a start the player reached before it knew the length, instead of finishing', async () => {
    const { h, ap, statuses, seeks, playsBefore } = await loadingStream(0);
    const { generation } = await h.controller.loadAndPlay(linkLoad);
    ap.isLoaded = true;
    emit(ap, { playing: false }); // loaded, length still unknown: the start seek goes as asked
    await settle();
    assert.deepEqual(seeks, [LINK_AT_MS / 1000]);
    const sent = statuses.length;
    ap.duration = STREAM_SEC;
    emit(ap, { currentTime: STREAM_SEC, playing: false, didJustFinish: true });
    await settle();
    assert.equal(statuses.length, sent, 'the finish at the end never reaches the store');
    assert.deepEqual(seeks, [LINK_AT_MS / 1000, SAVED_PLACE_MS / 1000]);
    assert.ok(ap.playCalls > playsBefore + 1, 'and it plays on from the saved place');
    assert.equal(h.controller.takeStartCorrection(generation), SAVED_PLACE_MS);
    h.controller.dispose();
  });

  it('checks a video start the same way before its deferred seek', async () => {
    const h = createHarness('android');
    const statuses: Record<string, unknown>[] = [];
    h.controller.setStatusListener((st) => statuses.push(st));
    const video = makeEpisode({ id: 'ep_v', mediaType: 'video', mediaUrl: 'https://cdn.example.com/v.mp4', mimeType: 'video/mp4', durationMs: 3_600_000 });
    await h.controller.loadAndPlay({ ...linkLoad, episode: video, startPositionMs: 0, startCheck: null });
    const vp = h.getVideoPlayer()!;
    vp.pause();
    vp.status = 'loading';
    const { generation } = await h.controller.loadAndPlay({ ...linkLoad, episode: video });
    vp.emit('sourceChange', { source: { uri: 'https://cdn.example.com/v.mp4' } });
    vp.status = 'readyToPlay';
    vp.duration = STREAM_SEC;
    vp.emit('statusChange', { status: 'readyToPlay' });
    assert.equal(vp.currentTime, SAVED_PLACE_MS / 1000, 'never past the end');
    assert.equal(vp.playing, true);
    assert.equal(h.controller.takeStartCorrection(generation), SAVED_PLACE_MS);
    h.controller.dispose();
  });

  it('leaves a listener seek made while the stream loads alone', async () => {
    const { h, ap, seeks } = await loadingStream(STREAM_SEC);
    await h.controller.loadAndPlay(linkLoad);
    await h.controller.seekToMs(1_000_000);
    ap.isLoaded = true;
    emit(ap, { playing: false });
    await settle();
    assert.deepEqual(seeks, [1000]);
    h.controller.dispose();
  });
});

describe('audioController Android audio access for Smart Speed', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const noAccess = (): FakeAudioAccess => ({
    granted: false,
    requestStatus: 'granted',
    requests: 0,
    checks: 0,
  });

  async function playWithoutAccess(
    options: {
      smartSpeed?: boolean;
      voiceBoost?: boolean;
      nativeVoiceBoost?: boolean;
      access?: FakeAudioAccess;
    } = {}
  ) {
    const smartSpeed = options.smartSpeed ?? true;
    const access = options.access ?? noAccess();
    const h = createHarness('android', access, options.nativeVoiceBoost ?? true);
    h.controller.setVoiceBoost(options.voiceBoost ?? true);
    h.controller.setSmartSpeed(smartSpeed);
    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed,
    });
    await settle();
    const ap = h.getAudioPlayer()!;
    const tick = (overrides: Record<string, unknown> = {}) =>
      ap.emit('playbackStatusUpdate', { ...ap.currentStatus, ...overrides });
    return { h, ap, access, tick };
  }

  it('Play never asks; sampling stays off, and statuses do not check on every tick', async () => {
    const { h, ap, access, tick } = await playWithoutAccess();
    const checksAfterStart = access.checks;
    for (let i = 0; i < 5; i++) tick();
    await settle();
    assert.equal(access.requests, 0);
    assert.equal(ap.samplingCalls.includes(true), false);
    assert.equal(access.checks, checksAfterStart);
    h.controller.dispose();
  });

  it('access allowed in system Settings works when the app returns, without asking', async () => {
    const { h, ap, access } = await playWithoutAccess();
    access.granted = true;
    h.controller.setAppInBackground(true);
    h.controller.setAppInBackground(false);
    await settle();
    assert.equal(ap.samplingCalls.at(-1), true);
    assert.equal(access.requests, 0);
    h.controller.dispose();
  });

  it('round 1 item 1: the Voice Boost fallback leveler gets samples after a grant, with Smart Speed off', async () => {
    const { h, ap, access, tick } = await playWithoutAccess({
      smartSpeed: false,
      nativeVoiceBoost: false,
    });
    tick();
    await settle();
    assert.equal(ap.samplingCalls.includes(true), false, 'no access yet');
    access.granted = true;
    h.controller.setAppInBackground(true);
    h.controller.setAppInBackground(false);
    await settle();
    assert.equal(ap.samplingCalls.at(-1), true);
    assert.equal(access.requests, 0);
    h.controller.dispose();
  });

  it('round 1 item 1: a return with nothing that could sample does not check', async () => {
    const { h, access } = await playWithoutAccess({ smartSpeed: false, voiceBoost: false });
    const checksBefore = access.checks;
    h.controller.setAppInBackground(true);
    h.controller.setAppInBackground(false);
    await settle();
    assert.equal(access.checks, checksBefore);
    h.controller.dispose();
  });

  it('round 1 item 2: a check without leaving Spruce (split screen, voice search) starts sampling at once', async () => {
    const { h, ap, access } = await playWithoutAccess();
    access.granted = true;
    h.controller.refreshAudioAccess();
    await settle();
    assert.equal(ap.samplingCalls.at(-1), true);
    assert.equal(access.requests, 0);
    h.controller.dispose();
  });

  it('round 1 item 6: a check that throws is not a denial; the next status checks again', async () => {
    const access = { ...noAccess(), granted: true, checkThrows: true };
    const { h, ap, tick } = await playWithoutAccess({ access });
    tick();
    await settle();
    assert.equal(ap.samplingCalls.includes(true), false);
    const checksWhileThrowing = access.checks;
    tick();
    await settle();
    assert.ok(access.checks > checksWhileThrowing, 'unknown access checks again');
    access.checkThrows = false;
    tick();
    await settle();
    assert.equal(ap.samplingCalls.at(-1), true);
    h.controller.dispose();
  });

  it('round 1 item 7: Smart Speed that cannot listen leaves an external rate alone; with access it owns the rate', async () => {
    const { h, ap, access, tick } = await playWithoutAccess();
    tick(); // the load's own rate re-apply
    tick(); // a playing status confirms it
    ap.playbackRate = 1.5; // an external controller (Android Auto, a media key)
    const callsBefore = ap.rateCalls.length;
    tick();
    tick({ isBuffering: true, isLoaded: false });
    tick();
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [], 'the switch shows off: 1.5x stays');
    assert.equal(ap.playbackRate, 1.5);
    access.granted = true;
    h.controller.refreshAudioAccess();
    await settle();
    tick();
    assert.deepEqual(ap.rateCalls.slice(callsBefore), [1], 'Smart Speed works now: the app rate');
    h.controller.dispose();
  });

  it("the request maps Android's answers, and a grant works on the playing episode at once", async () => {
    const { h, ap, access } = await playWithoutAccess();
    access.requestStatus = 'denied';
    assert.equal(await h.controller.requestSmartSpeedPermission(), 'denied');
    access.requestStatus = 'never_ask_again';
    assert.equal(await h.controller.requestSmartSpeedPermission(), 'blocked');
    assert.equal(ap.samplingCalls.includes(true), false);
    access.requestStatus = 'granted';
    assert.equal(await h.controller.requestSmartSpeedPermission(), 'granted');
    assert.equal(ap.samplingCalls.at(-1), true);
    assert.equal(access.requests, 3);
    h.controller.dispose();
  });

  it('asks one at a time, and never while the app is not on screen', async () => {
    const { h, access } = await playWithoutAccess();
    const [first, second] = await Promise.all([
      h.controller.requestSmartSpeedPermission(),
      h.controller.requestSmartSpeedPermission(),
    ]);
    assert.deepEqual([first, second], ['granted', 'denied']);
    assert.equal(access.requests, 1);
    h.appState.currentState = 'background';
    assert.equal(await h.controller.requestSmartSpeedPermission(), 'denied');
    assert.equal(access.requests, 1);
    h.controller.dispose();
  });

  it('round 2 item 4: the request does not depend on the controller trimmer (the saved setting decides)', async () => {
    const { h, access } = await playWithoutAccess();
    h.controller.setSmartSpeed(false); // an older load or restore left the trimmer off
    assert.equal(await h.controller.requestSmartSpeedPermission(), 'granted');
    assert.equal(access.requests, 1);
    h.controller.dispose();
  });

  it('round 2 item 3: a return while paused checks for Voice Boost too, and the grant works on Play', async () => {
    const { h, ap, access, tick } = await playWithoutAccess({
      smartSpeed: false,
      nativeVoiceBoost: false,
    });
    tick();
    await settle();
    h.controller.pause();
    h.native.voiceBoostSupported = true; // optimistic while paused: no effect is attached
    access.granted = true;
    const checksBefore = access.checks;
    h.controller.setAppInBackground(true);
    h.controller.setAppInBackground(false);
    await settle();
    assert.ok(access.checks > checksBefore, 'checked although paused');
    h.native.voiceBoostSupported = false; // the effects fail again when playback restarts
    h.controller.play();
    tick();
    assert.equal(ap.samplingCalls.at(-1), true, 'the fallback leveler samples');
    assert.equal(access.requests, 0);
    h.controller.dispose();
  });

  it('round 2 item 3: turning Voice Boost on checks again, like Smart Speed', async () => {
    const { h, ap, access } = await playWithoutAccess({
      smartSpeed: false,
      voiceBoost: false,
      nativeVoiceBoost: false,
    });
    h.controller.refreshAudioAccess(); // a switch mount noted the denial
    await settle();
    access.granted = true; // allowed in Settings while nothing could sample
    h.controller.setVoiceBoost(true);
    await settle();
    assert.equal(ap.samplingCalls.at(-1), true);
    assert.equal(access.requests, 0);
    h.controller.dispose();
  });

  it('round 2 item 2: window focus (split screen) checks again through refreshAudioAccessIfUsed', async () => {
    const { h, ap, access } = await playWithoutAccess();
    access.granted = true;
    h.controller.refreshAudioAccessIfUsed();
    await settle();
    assert.equal(ap.samplingCalls.at(-1), true);
    h.controller.dispose();
  });

  it('final check item 1: a show whose own Voice Boost starts sampling checks an old denial again', async () => {
    const access = noAccess();
    const h = createHarness('android', access, false);
    h.controller.setSmartSpeed(false);
    h.controller.setVoiceBoost(false);
    h.controller.refreshAudioAccess(); // a switch mount noted the denial
    await settle();
    access.granted = true; // allowed in Settings while nothing could sample
    const checksBefore = access.checks;
    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: false,
      voiceBoost: true, // the show's own setting
    });
    await settle();
    assert.ok(access.checks > checksBefore);
    const ap = h.getAudioPlayer()!;
    ap.emit('playbackStatusUpdate', ap.currentStatus);
    assert.equal(ap.samplingCalls.at(-1), true, 'the fallback leveler samples');
    assert.equal(access.requests, 0);
    h.controller.dispose();
  });

  it('final check item 2: a request open across a background trip can be dropped; its late answer is ignored', async () => {
    const { h, ap, access, tick } = await playWithoutAccess();
    access.holdRequests = true;
    const lost = h.controller.requestSmartSpeedPermission();
    assert.equal(h.controller.dropStrandedPermissionRequest(), false, 'no trip yet: it is on screen');
    assert.equal(await h.controller.requestSmartSpeedPermission(), 'denied', 'never two at once');
    h.controller.setAppInBackground(true); // Android destroys the activity with the dialog
    h.controller.setAppInBackground(false);
    assert.equal(h.controller.dropStrandedPermissionRequest(), true);
    const fresh = h.controller.requestSmartSpeedPermission();
    assert.equal(access.requests, 2, 'a fresh request reaches Android');
    access.heldRequests![1]('granted');
    access.granted = true;
    assert.equal(await fresh, 'granted');
    assert.equal(ap.samplingCalls.at(-1), true);
    access.heldRequests![0]('denied'); // the lost request answers late
    assert.equal(await lost, 'denied');
    tick(); // a status after the late answer: sampling must stay on
    assert.equal(ap.samplingCalls.at(-1), true, 'the late answer changes nothing');
    h.controller.dispose();
  });

  it('final check item 2: a request that answers normally after the dialog is not dropped afterwards', async () => {
    const { h, access } = await playWithoutAccess();
    access.holdRequests = true;
    const asked = h.controller.requestSmartSpeedPermission();
    h.controller.setAppInBackground(true); // the system dialog pauses Spruce
    access.heldRequests![0]('denied');
    assert.equal(await asked, 'denied');
    h.controller.setAppInBackground(false);
    assert.equal(h.controller.dropStrandedPermissionRequest(), false, 'nothing open');
    h.controller.dispose();
  });
});


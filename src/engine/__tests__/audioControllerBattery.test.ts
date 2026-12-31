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
import { computeTrimBoostRate, SMART_SPEED_PROFILES } from '../playback/smartSpeedProfiles';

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

interface HarnessOptions {
  fetchImpl?: typeof fetch;
  videoStatus?: string;
  hangVideoLoad?: boolean | (() => Promise<void>);
  access?: FakeAudioAccess;
  nativeVoiceBoostSupported?: boolean;
}

function createHarness(platformOS: 'ios' | 'android' = 'ios', options: HarnessOptions = {}) {
  const {
    fetchImpl,
    videoStatus = 'readyToPlay',
    hangVideoLoad = false,
    access = { granted: true, requestStatus: 'granted', requests: 0, checks: 0 },
    nativeVoiceBoostSupported = true,
  } = options;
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
      status: videoStatus,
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
        if (source && typeof hangVideoLoad === 'function') await hangVideoLoad();
        else if (source && hangVideoLoad) await new Promise<void>(() => {});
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
      'fetch',
      transpiled.outputText
    );
    const fakePerformance = { now: () => clock.nowMs };
    fn(mod.exports, localRequire, mod, filePath, path.dirname(filePath), fakePerformance, fetchImpl ?? globalThis.fetch);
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
      loadAndPlay: (params: Record<string, unknown>) => Promise<{ generation: number; superseded: boolean; paused?: boolean }>;
      needsVideoReload: () => boolean;
      hasConfirmedVideoStart: (gen: number) => boolean;
      setNativePlayPolicy: (check: () => Promise<boolean>) => void;
      subscribeVideo: (fn: () => void) => () => void;
      getVideoSnapshot: () => { version: number; player: FakeVideoPlayer | null };
      play: () => void;
      pause: (opts?: { deactivateImmediately?: boolean }) => void;
      stopAndClear: () => void;
      dispose: () => void;
      setSmartSpeedListener: (cb: (savedDeltaMs: number, isTrimming: boolean) => void) => void;
      applyPlaybackRate: (rate: number) => number;
      seekToMs: (positionMs: number, generation?: number) => Promise<boolean>;
      getGeneration: () => number;
      getActiveEpisodeId: () => string | null;
      setAwaitingSoundListener: (cb: (episodeId: string | null) => void) => void;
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

describe('feed video startup', () => {
  const hls = 'https://video.example.org/main.m3u8';
  const wrapped = 'https://tracker.example.org/redirect.mp3/traffic.libsyn.com/secure/id/episode.mp4?show=one';
  const final = 'https://content.libsyn.com/episode.mp4?expires=soon';
  const load = (url = hls) => ({
    episode: makeEpisode({ alternateMediaType: 'video', alternateMediaUrl: url,
      alternateMimeType: url === hls ? 'application/x-mpegURL' : 'video/mp4' }),
    podcast: makePodcast(), overrideMediaType: 'video', overrideMediaUrl: url,
    playbackRate: 1.25, startPositionMs: 900_000, autoPlay: true,
    skipForwardSeconds: 30, skipBackwardSeconds: 15,
  });
  function response(url: string, type = 'video/mp4') {
    return { ok: true, url, headers: { get: () => type } } as unknown as Response;
  }

  it('settles a wide keyframe snap or paused native scrub on real progress', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const [landed, paused] of [[906, false], [891, false], [1200, true]] as const) {
      const h = createHarness();
      const seen: Record<string, unknown>[] = [];
      h.controller.setStatusListener((s) => seen.push(s));
      await h.controller.loadAndPlay({ ...load(), playbackRate: 0.75, autoPlay: !paused });
      const vp = h.getVideoPlayer()!;
      vp.emit('sourceChange', { source: hls });
      vp.currentTime = landed;
      if (paused) {
        vp.play();
        vp.emit('playingChange', { isPlaying: true });
        assert.equal(seen.at(-1)?.positionMs, landed * 1000, 'the paused scrub is visible at Play');
      }
      for (let i = 0; i <= 4; i++) {
        h.clock.nowMs += 1000;
        t.mock.timers.tick(1000);
        vp.currentTime = landed + i * 0.75;
        vp.emit('timeUpdate');
      }
      t.mock.timers.tick(11_000);
      assert.equal(seen.at(-1)?.positionMs, (landed + 3) * 1000);
      assert.equal(seen.at(-1)?.isBuffering, false);
      assert.equal(vp.playing, true);
      assert.ok(!seen.some((s) => s.error));
      h.controller.dispose();
    }
  });

  it('settles a wide metadata seek before readiness without seeking twice', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios', { videoStatus: 'loading' });
    const seen: Record<string, unknown>[] = [];
    h.controller.setStatusListener((s) => seen.push(s));
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: hls });
    vp.emit('sourceLoad', { videoSource: hls, duration: 1800 });
    for (const at of [891, 892, 893, 894]) {
      h.clock.nowMs += 1000;
      vp.currentTime = at;
      vp.emit('timeUpdate');
    }
    assert.equal(seen.at(-1)?.positionMs, 894_000);
    vp.status = 'readyToPlay';
    vp.emit('statusChange', { status: vp.status });
    assert.equal(vp.currentTime, 894);
    h.controller.dispose();
  });

  it('exposes sustained iOS metadata-start video confirmation via hasConfirmedVideoStart (Astra F3)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios', { videoStatus: 'loading' });
    const seen: Record<string, unknown>[] = [];
    h.controller.setStatusListener((s) => seen.push(s));
    const res = await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: { uri: hls } });
    vp.emit('sourceLoad', { videoSource: { uri: hls }, duration: 1800 });
    assert.equal(h.controller.hasConfirmedVideoStart(res.generation), false);

    // First advancing tick is not yet sustained (< 2 s).
    h.clock.nowMs += 1000;
    vp.currentTime = 901;
    vp.emit('timeUpdate');
    assert.equal(h.controller.hasConfirmedVideoStart(res.generation), false);
    assert.equal(seen.at(-1)?.isLoaded, false);
    assert.equal(seen.at(-1)?.isBuffering, true);

    // Sustained advancing ticks prove video start even while vp.status stays 'loading'.
    for (const at of [902, 903, 904]) {
      h.clock.nowMs += 1000;
      vp.currentTime = at;
      vp.emit('timeUpdate');
    }
    assert.equal(seen.at(-1)?.isLoaded, false);
    assert.equal(seen.at(-1)?.isBuffering, true);
    assert.equal(seen.at(-1)?.isPlaying, true);
    assert.equal(h.controller.hasConfirmedVideoStart(res.generation), true);
    assert.equal(h.controller.hasConfirmedVideoStart(res.generation + 1), false);

    // Error clears sustained confirmation.
    vp.emit('statusChange', { status: 'error', error: { message: 'stream failed' } });
    assert.equal(h.controller.hasConfirmedVideoStart(res.generation), false);
    h.controller.dispose();
  });

  it('ignores outgoing failures during and after replacement until the incoming iOS item is confirmed', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let swap = false;
    const h = createHarness('ios', {
      videoStatus: 'readyToPlay',
      hangVideoLoad: async () => {
        if (swap) h.getVideoPlayer()!.emit('statusChange', { status: 'error', error: { message: 'old' } });
      },
    });
    const errors: unknown[] = [];
    h.controller.setStatusListener((s) => { if (s.error) errors.push(s.error); });
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: hls });
    swap = true;
    const local = 'file:///next.mp4';
    await h.controller.loadAndPlay(load(local));
    vp.emit('statusChange', { status: 'error', error: { message: 'old' } });
    vp.emit('sourceChange', { source: local });
    assert.deepEqual(errors, []);
    assert.equal(vp.playing, true);
    vp.emit('statusChange', { status: 'error', error: { message: 'new' } });
    assert.deepEqual(errors, ['new']);
    h.controller.dispose();
  });

  it('holds repeated native Play until the saved seek, including a pause echo across the swap', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const beforeSwap of [false, true]) {
      const h = createHarness('ios', { videoStatus: 'loading' });
      await h.controller.loadAndPlay(load());
      const vp = h.getVideoPlayer()!;
      if (!beforeSwap) vp.emit('sourceChange', { source: hls });
      const taps = beforeSwap ? 1 : 2;
      for (let i = 0; i < taps; i++) {
        vp.play();
        vp.emit('playingChange', { isPlaying: true });
        assert.equal(vp.playing, false);
        if (!i && beforeSwap) vp.emit('sourceChange', { source: hls });
        vp.emit('playingChange', { isPlaying: false });
      }
      vp.emit('sourceLoad', { videoSource: hls, duration: 1800 });
      assert.deepEqual([vp.playing, vp.currentTime, vp.playbackRate], [true, 900, 1.25]);
      h.controller.dispose();
    }
  });

  it('rearms the startup deadline for a scrub while waiting for the iOS swap', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness();
    await h.controller.loadAndPlay(load());
    t.mock.timers.tick(6000);
    h.clock.nowMs += 6000;
    await h.controller.seekToMs(500_000);
    t.mock.timers.tick(6000);
    assert.equal(h.controller.needsVideoReload(), false);
    t.mock.timers.tick(4001);
    assert.equal(h.controller.needsVideoReload(), true);
    h.controller.dispose();
  });

  it('honors the latest Play or Pause when late duration corrects a paused start', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const paused of [false, true]) {
      const h = createHarness();
      const seen: Record<string, unknown>[] = [];
      h.controller.setStatusListener((s) => seen.push(s));
      await h.controller.loadAndPlay({ ...load(), autoPlay: false,
        startCheck: { startMs: 900_000, fallbackMs: 80_000, endGuardMs: 0 } });
      const vp = h.getVideoPlayer()!;
      vp.duration = NaN;
      vp.emit('sourceChange', { source: hls });
      h.controller.play();
      if (paused) h.controller.pause();
      vp.playing = true;
      vp.duration = 500;
      vp.emit('statusChange', { status: 'readyToPlay' });
      vp.emit('timeUpdate');
      assert.equal(vp.currentTime, 80);
      assert.equal(vp.playing, !paused);
      assert.equal(seen.at(-1)?.isPlaying, !paused);
      h.controller.dispose();
    }
  });

  it('resolves a wrapped MP4 once per play and uses the final URL for the player and source events', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    const h = createHarness('ios', {
      fetchImpl: async (input, options) => {
        calls.push(`${options?.method} ${input}`);
        return response(final);
      },
      videoStatus: 'loading',
    });
    const params = load(wrapped);
    await h.controller.loadAndPlay(params);
    const vp = h.getVideoPlayer()!;
    assert.deepEqual(calls, [`HEAD ${wrapped}`]);
    assert.equal((vp.replaceAsyncCalls[0] as { uri: string }).uri, final);
    assert.equal(params.episode.alternateMediaUrl, wrapped);
    vp.emit('sourceChange', { source: { uri: final } });
    vp.emit('sourceLoad', { videoSource: { uri: final }, duration: 4600 });
    assert.equal(vp.currentTime, 900);
    assert.equal(vp.playing, true);
    h.controller.dispose();
  });

  it('skips preflight for adaptive masters, normal MP4s, local files and private feeds', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let calls = 0;
    const h = createHarness('ios', { fetchImpl: async () => { calls++; return response(final); } });
    for (const url of [hls, 'https://cdn.example.org/a.mp4', 'file:///offline.mp4', wrapped]) {
      const params = load(url);
      if (url === wrapped) params.podcast.settings.hasPassword = true;
      await h.controller.loadAndPlay(params);
      const source = h.getVideoPlayer()!.replaceAsyncCalls.at(-1) as { uri: string; contentType: string };
      assert.equal(source.uri, url);
      if (url === hls) assert.equal(source.contentType, 'hls');
    }
    assert.equal(calls, 0);
    h.controller.dispose();
  });

  it('keeps the feed URL when HEAD fails or returns an unusable destination', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const res of [null, response('http://content.libsyn.com/v.mp4'), response('https://other.example.org/v.mp4'), response(final, 'text/html')]) {
      const h = createHarness('ios', {
        fetchImpl: async () => {
          if (!res) throw new Error('HEAD unsupported');
          return res;
        },
      });
      await h.controller.loadAndPlay(load(wrapped));
      assert.equal((h.getVideoPlayer()!.replaceAsyncCalls[0] as { uri: string }).uri, wrapped);
      h.controller.dispose();
    }
  });

  it('times out a stuck redirect check and ignores a result superseded by audio', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const supersede of [false, true]) {
      let signal: AbortSignal | null | undefined;
      const h = createHarness('ios', {
        fetchImpl: (_, init) => {
          signal = init?.signal;
          return new Promise<Response>(() => {});
        },
      });
      const pending = h.controller.loadAndPlay(load(wrapped));
      await new Promise<void>((done) => setImmediate(done));
      assert.ok(signal);
      if (supersede) await h.controller.loadAndPlay({ ...load(), overrideMediaType: 'audio', overrideMediaUrl: undefined });
      t.mock.timers.tick(3000);
      await pending;
      assert.equal(signal.aborted, true);
      const sources = h.getVideoPlayer()?.replaceAsyncCalls.filter(Boolean) ?? [];
      assert.equal(sources.length, supersede ? 0 : 1);
      h.controller.dispose();
    }
  });

  it('uses matching iOS metadata to seek and play when readyToPlay never arrives', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios', { videoStatus: 'loading' });
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: { uri: hls } });
    vp.emit('sourceLoad', { videoSource: { uri: wrapped }, duration: 1000 });
    assert.equal(vp.playing, false);
    vp.emit('sourceLoad', { videoSource: { uri: hls }, duration: 3510 });
    assert.equal(vp.currentTime, 900);
    assert.equal(vp.playing, true);
    assert.equal(vp.playbackRate, 1.25);
    vp.currentTime = 904;
    vp.emit('sourceLoad', { videoSource: { uri: hls }, duration: 3510 });
    assert.equal(vp.currentTime, 904, 'metadata must not rewind a second time');
    h.controller.dispose();
  });

  it('handles readiness arriving before sourceChange without seeking the outgoing iOS item', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios');
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    assert.equal(vp.currentTime, 42);
    vp.emit('sourceChange', { source: { uri: hls } });
    assert.equal(vp.currentTime, 900);
    assert.equal(vp.playing, true);
    h.controller.dispose();
  });

  it('bounds a hung replaceAsync and abandons the old video before a late load can start', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios', { videoStatus: 'loading', hangVideoLoad: true });
    const pending = h.controller.loadAndPlay(load());
    await new Promise<void>((done) => setImmediate(done));
    t.mock.timers.tick(15_000);
    // A broken deadline should fail this case without hanging the rest of the suite.
    const unfinished = new Promise<void>((done) => setImmediate(done));
    await assert.rejects(Promise.race([pending, unfinished]), /video.*stream/i);
    assert.equal(h.controller.getActiveEpisodeId(), null);
    assert.equal(h.getVideoPlayer()!.replaceAsyncCalls.at(-1), null);
    h.controller.dispose();
  });

  it('ends endless buffering and one-frame playback without losing the requested resume time', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const frame of [false, true]) {
      const h = createHarness('ios', { videoStatus: 'loading' });
      const statuses: Record<string, unknown>[] = [];
      h.controller.setStatusListener((status) => statuses.push(status));
      await h.controller.loadAndPlay(load());
      const vp = h.getVideoPlayer()!;
      vp.emit('sourceChange', { source: hls });
      if (frame) {
        vp.status = 'readyToPlay';
        vp.emit('statusChange', { status: vp.status });
        vp.emit('timeUpdate');
      }
      t.mock.timers.tick(10_001);
      const failed = statuses.at(-1);
      assert.match(String(failed?.error), /video.*stream/i);
      assert.equal(failed?.isBuffering, false);
      assert.equal(failed?.positionMs, 900_000);
      assert.equal(vp.playing, false);
      vp.status = 'readyToPlay';
      vp.emit('statusChange', { status: vp.status });
      assert.equal(vp.playing, false, 'a late ready event cannot autoplay after timeout');
      h.controller.dispose();
    }
  });

  it('resumes a paused iOS scrub after metadata while still loading', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios', { videoStatus: 'loading' });
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: hls });
    vp.emit('sourceLoad', { videoSource: hls, duration: 1800 });
    h.controller.pause();
    await h.controller.seekToMs(300_000);
    h.controller.play();
    assert.deepEqual([vp.playing, vp.currentTime], [true, 300]);
    h.controller.dispose();
  });

  it('keeps early matching metadata and waits for replacement before playing', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const swapFirst of [true, false]) {
      let release!: () => void;
      let entered!: () => void;
      const replacing = new Promise<void>((resolve) => { entered = resolve; });
      const h = createHarness('ios', {
        videoStatus: 'loading',
        hangVideoLoad: () => new Promise<void>((resolve) => {
          release = resolve;
          entered();
        }),
      });
      const pending = h.controller.loadAndPlay(load());
      await replacing;
      const vp = h.getVideoPlayer()!;
      vp.emit('sourceLoad', { videoSource: hls, duration: 2200 });
      if (swapFirst) vp.emit('sourceChange', { source: hls });
      assert.equal(vp.playing, false);
      release();
      await pending;
      if (!swapFirst) {
        // Matching sourceLoad also identifies the installed item when sourceChange is absent.
        assert.equal(vp.playing, true);
        vp.emit('sourceChange', { source: hls });
      }
      assert.deepEqual([vp.currentTime, vp.playing], [900, true]);
      h.controller.dispose();
    }
  });

  it('keeps an external pause reported after the swap while replacement is still settling', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios', {
      videoStatus: 'loading',
      hangVideoLoad: async () => {
        const vp = h.getVideoPlayer()!;
        vp.emit('sourceChange', { source: hls });
        vp.emit('sourceLoad', { videoSource: hls, duration: 1800 });
        vp.emit('playingChange', { isPlaying: false });
      },
    });
    const result = await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    assert.equal(vp.playing, false);
    assert.equal(result.paused, true);
    h.controller.dispose();
  });

  it('never opens the iOS gate by elapsed time or a callback from a previous play of the same URL', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness();
    await h.controller.loadAndPlay(load());
    const old = h.getVideoPlayer()!;
    const stale = [...old.listeners.get('sourceChange')!][0];
    const seen: Record<string, unknown>[] = [];
    h.controller.setStatusListener((s) => seen.push(s));
    await h.controller.loadAndPlay({ ...load(), startPositionMs: 0 });
    const vp = h.getVideoPlayer()!;
    stale({ source: hls });
    t.mock.timers.tick(2000);
    for (const pos of [50, 51, 52, 53]) {
      h.clock.nowMs += 1000;
      old.currentTime = pos;
      old.playing = true;
      old.emit('playingChange', { isPlaying: true });
      old.emit('timeUpdate');
    }
    vp.emit('statusChange', { status: 'readyToPlay' });
    assert.equal(seen.length, 0);
    assert.equal(vp.playing, false);
    t.mock.timers.tick(10_001);
    assert.match(String(seen.at(-1)?.error), /stream/i);
    assert.deepEqual([seen.at(-1)?.positionMs, seen.at(-1)?.durationMs], [0, 0]);
    vp.emit('sourceChange', { source: hls });
    assert.equal(vp.playing, false);
    h.controller.dispose();
  });

  it('waits for actual time updates even when the pre-ready setter echoes the target', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios', { videoStatus: 'loading' });
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: hls });
    vp.emit('sourceLoad', { videoSource: hls, duration: 1800 });
    assert.equal(vp.currentTime, 900);
    vp.currentTime = 0;
    vp.emit('timeUpdate');
    vp.status = 'readyToPlay';
    vp.emit('statusChange', { status: vp.status });
    assert.equal(vp.currentTime, 900);
    h.controller.dispose();
  });

  it('retains a resume through invalid metadata, a rejected seek and a silently ignored seek', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const reject of [true, false]) {
      const h = createHarness('ios', { videoStatus: 'loading' });
      const seen: Record<string, unknown>[] = [];
      h.controller.setStatusListener((s) => seen.push(s));
      await h.controller.loadAndPlay(load());
      const vp = h.getVideoPlayer()!;
      vp.emit('sourceChange', { source: hls });
      for (const duration of [0, NaN]) vp.emit('sourceLoad', { videoSource: hls, duration });
      assert.equal(vp.playing, false);
      let position = 0;
      Object.defineProperty(vp, 'currentTime', {
        get: () => position,
        set: (value: number) => {
          if (vp.status === 'readyToPlay') position = value;
          else if (reject) throw new Error('too early');
        },
      });
      vp.emit('sourceLoad', { videoSource: hls, duration: 1800 });
      for (const at of [0, 1, 2, 3, 6]) {
        position = at;
        h.clock.nowMs += 1000;
        vp.emit('timeUpdate');
      }
      assert.ok(seen.every((s) => s.positionMs === 900_000));
      vp.status = 'readyToPlay';
      vp.emit('statusChange', { status: vp.status });
      assert.deepEqual([vp.currentTime, vp.playing], [900, true]);
      h.controller.dispose();
    }
  });

  it('rejects an outgoing seek and keeps a user seek for the incoming generation through preflight', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let release!: (res: Response) => void;
    let started!: () => void;
    const head = new Promise<void>((resolve) => { started = resolve; });
    const h = createHarness('ios', {
      fetchImpl: () => new Promise<Response>((resolve) => { release = resolve; started(); }),
    });
    const old = await h.controller.loadAndPlay(load());
    const pending = h.controller.loadAndPlay(load(wrapped));
    await head;
    assert.equal(await h.controller.seekToMs(30_000, old.generation), false);
    assert.equal(await h.controller.seekToMs(610_000, h.controller.getGeneration()), true);
    release(response(final));
    await pending;
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: final });
    assert.deepEqual([vp.currentTime, vp.playing], [610, true]);
    h.controller.dispose();
  });

  it('checks Wi-Fi again after HEAD and before handing a URL to either backend', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let cellular = false;
    const h = createHarness('ios', { fetchImpl: async () => { cellular = true; return response(final); } });
    const beforeStream = async () => {
      if (cellular) throw new Error('Wi-Fi only');
      return true;
    };
    await assert.rejects(h.controller.loadAndPlay({ ...load(wrapped), beforeStream }), /Wi-Fi/);
    assert.ok(!h.getVideoPlayer()?.replaceAsyncCalls.some(Boolean));
    await assert.rejects(h.controller.loadAndPlay({ ...load(), overrideMediaUrl: wrapped,
      overrideMediaType: 'audio', beforeStream }), /Wi-Fi/);
    h.controller.dispose();
  });

  it('aborts HEAD and settles replacement deadlines immediately on stop, dispose and supersede', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const action of ['stopAndClear', 'dispose', 'replace'] as const) {
      for (const head of [true, false]) {
        let signal: AbortSignal | null | undefined;
        let arrive!: () => void;
        const started = new Promise<void>((resolve) => { arrive = resolve; });
        const h = createHarness('ios', {
          fetchImpl: (_, init) => {
            signal = init?.signal;
            arrive();
            return new Promise<Response>(() => {});
          },
          videoStatus: 'loading',
          hangVideoLoad: () => { arrive(); return new Promise<void>(() => {}); },
        });
        const pending = h.controller.loadAndPlay(load(head ? wrapped : hls));
        await started;
        if (action === 'replace') await h.controller.loadAndPlay({ ...load(), overrideMediaType: 'audio', overrideMediaUrl: undefined });
        else h.controller[action]();
        if (head) assert.equal(signal?.aborted, true);
        assert.equal((await pending).superseded, true);
        t.mock.timers.tick(20_000);
        if (head) assert.ok(!h.getVideoPlayer()?.replaceAsyncCalls.some(Boolean));
        h.controller.dispose();
      }
    }
  });

  it('expires resolved M4V destinations and discards them immediately on startup failure', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let requests = 0;
    const h = createHarness('android', {
      fetchImpl: async () => response(final + ++requests, 'video/x-m4v'),
    });
    const params = load(wrapped.replace('.mp4', '.m4v'));
    await h.controller.loadAndPlay(params);
    await h.controller.loadAndPlay(params);
    assert.equal(requests, 1);
    h.controller.pause();
    h.clock.nowMs += 60_000;
    assert.equal(h.controller.needsVideoReload(), false);
    h.controller.play();
    assert.equal(requests, 1);
    await h.controller.loadAndPlay(params);
    assert.equal(requests, 2);
    t.mock.timers.tick(10_001);
    assert.ok(h.controller.needsVideoReload());
    await h.controller.loadAndPlay(params);
    assert.equal(requests, 3);
    h.controller.dispose();
  });

  it('cancels on external pause even while loading and rearms on native Play', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios', { videoStatus: 'loading' });
    const seen: Record<string, unknown>[] = [];
    h.controller.setStatusListener((s) => seen.push(s));
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: hls });
    vp.emit('playingChange', { isPlaying: false });
    vp.emit('sourceLoad', { videoSource: hls, duration: 2200 });
    t.mock.timers.tick(10_000);
    assert.equal(vp.playing, false);
    assert.equal(seen.at(-1)?.isBuffering, false);
    assert.ok(!seen.some((s) => s.error));
    h.controller.pause();
    vp.play();
    vp.emit('playingChange', { isPlaying: true });
    assert.equal(seen.at(-1)?.isBuffering, true);
    t.mock.timers.tick(10_001);
    assert.match(String(seen.at(-1)?.error), /stream/i);
    h.controller.dispose();
  });

  it('requires sustained progress after native Play, never a single short advance or seek', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const kind of ['half-second', 'seek', 'sustained']) {
      const h = createHarness('android');
      const errors: unknown[] = [];
      h.controller.setStatusListener((s) => { if (s.error) errors.push(s.error); });
      await h.controller.loadAndPlay({ ...load(), autoPlay: false });
      const vp = h.getVideoPlayer()!;
      vp.play();
      vp.emit('playingChange', { isPlaying: true });
      vp.emit('timeUpdate');
      if (kind === 'seek') await h.controller.seekToMs(903_000);
      for (let i = 0; i < (kind === 'sustained' ? 6 : 1); i++) {
        h.clock.nowMs += 500;
        vp.currentTime += 0.5;
        vp.emit('timeUpdate');
      }
      t.mock.timers.tick(10_001);
      assert.equal(errors.length, kind === 'sustained' ? 0 : 1, kind);
      h.controller.dispose();
    }
  });

  it('keeps one native player through handoffs, publishes each item and detaches on failure', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const os of ['ios', 'android'] as const) {
      const h = createHarness(os);
      const seen: number[] = [];
      const unsubscribe = h.controller.subscribeVideo(() => seen.push(h.controller.getVideoSnapshot().version));
      assert.ok(h.controller.getVideoSnapshot().player === null, 'there is no player before the first load');
      await h.controller.loadAndPlay(load());
      const vp = h.getVideoPlayer()!;
      vp.emit('sourceChange', { source: hls });
      let releases = 0;
      vp.release = () => { releases++; };
      assert.ok(h.controller.getVideoSnapshot().player === vp, 'the stage must receive the current player');
      const first = h.controller.getVideoSnapshot();
      const local = 'file:///local.mp4';
      await h.controller.loadAndPlay(load(local));
      vp.emit('sourceChange', { source: local });
      assert.ok(h.getVideoPlayer() === vp, 'a handoff must keep the same native player');
      assert.equal(vp.showNowPlayingNotification, true);
      assert.equal(vp.replaceAsyncCalls.includes(null), false);
      assert.ok(h.controller.getVideoSnapshot().version > first.version);
      assert.ok(h.controller.getVideoSnapshot().player === vp, 'the stage must receive the current player');
      vp.replaceAsync = async () => { throw new Error('failed'); };
      await assert.rejects(h.controller.loadAndPlay(load()), /failed/);
      assert.ok(h.controller.getVideoSnapshot().player === null, 'a failed load must detach the view');
      assert.equal(releases, 0);
      assert.ok(seen.length >= 3);
      unsubscribe();
      h.controller.dispose();
    }
  });

  it('accepts normalized hostnames and matching loaded items but never a different path', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness();
    await h.controller.loadAndPlay(load('https://Video.Example.org/main.m3u8'));
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: hls.replace('main', 'Main') });
    assert.equal(vp.playing, false);
    vp.emit('sourceLoad', { videoSource: hls, duration: 1800 });
    t.mock.timers.tick(300);
    assert.equal(vp.playing, true);
    h.controller.dispose();
  });

  it('surfaces a native error before swap without waiting for the watchdog', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness();
    const errors: unknown[] = [];
    h.controller.setStatusListener((s) => { if (s.error) errors.push(s.error); });
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.status = 'error';
    vp.emit('statusChange', { status: 'error', error: { message: 'native load failure' } });
    assert.deepEqual(errors, ['native load failure']);
    assert.equal(h.controller.needsVideoReload(), true);
    h.controller.dispose();
  });

  it('blocks tracker HEAD before any request and checks policy again after redirect', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let calls = 0;
    const h = createHarness('ios', { fetchImpl: async () => { calls++; return response(final); } });
    const beforeStream = async () => { throw new Error('cellular'); };
    await assert.rejects(h.controller.loadAndPlay({ ...load(wrapped), beforeStream }), /cellular/);
    assert.equal(calls, 0);
    h.controller.dispose();
  });

  it('keeps the selected item paused during HEAD and replacement', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const head of [true, false]) {
      let open!: () => void;
      let arrive!: () => void;
      const waiting = new Promise<void>((resolve) => { arrive = resolve; });
      const gate = new Promise<void>((resolve) => { open = resolve; });
      const h = createHarness('ios', {
        fetchImpl: async () => { arrive(); await gate; return response(final); },
        videoStatus: 'readyToPlay',
        hangVideoLoad: async () => { if (!head) { arrive(); await gate; } },
      });
      const pending = h.controller.loadAndPlay(load(head ? wrapped : hls));
      await waiting;
      h.controller.pause();
      open();
      const result = await pending;
      assert.equal(result.superseded, false);
      assert.equal(result.paused, true);
      const vp = h.getVideoPlayer()!;
      vp.emit('sourceChange', { source: head ? final : hls });
      assert.equal(vp.playing, false);
      h.controller.play();
      assert.deepEqual([vp.currentTime, vp.playing], [900, true]);
      h.controller.dispose();
    }
  });

  it('honors native Play policy, rate and deferred resume through one play path', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios', { videoStatus: 'loading' });
    let allowed = false;
    let checks = 0;
    h.controller.setNativePlayPolicy(async () => { checks++; return allowed; });
    await h.controller.loadAndPlay({ ...load(), autoPlay: false });
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: hls });
    h.controller.applyPlaybackRate(1.75);
    for (allowed of [false, true]) {
      vp.play();
      vp.emit('playingChange', { isPlaying: true });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(vp.playing, false);
    }
    assert.equal(checks, 2);
    vp.emit('sourceLoad', { videoSource: hls, duration: 1800 });
    assert.deepEqual([vp.playing, vp.currentTime, vp.playbackRate], [true, 900, 1.75]);
    h.controller.dispose();
  });

  it('holds native Play through its own pause echo while a resume awaits metadata', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const gated of [false, true]) {
      const h = createHarness('ios', { videoStatus: 'loading' });
      if (gated) h.controller.setNativePlayPolicy(async () => true);
      await h.controller.loadAndPlay({ ...load(), autoPlay: false });
      const vp = h.getVideoPlayer()!;
      vp.emit('sourceChange', { source: hls });
      vp.play();
      vp.emit('playingChange', { isPlaying: true });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(vp.playing, false);
      vp.emit('playingChange', { isPlaying: false });
      vp.emit('sourceLoad', { videoSource: hls, duration: 1800 });
      assert.deepEqual([vp.playing, vp.currentTime], [true, 900]);
      h.controller.dispose();
    }
  });

  it('does not replace a refused initial seek with progress from zero', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness();
    const seen: Record<string, unknown>[] = [];
    h.controller.setStatusListener((s) => seen.push(s));
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    let writes = 0;
    Object.defineProperty(vp, 'currentTime', {
      get: () => 0, set: () => { writes++; throw new Error('refused'); },
    });
    vp.emit('sourceChange', { source: hls });
    vp.emit('statusChange', { status: 'readyToPlay' });
    vp.emit('timeUpdate');
    assert.equal(writes, 1);
    assert.equal(vp.playing, false);
    t.mock.timers.tick(10_001);
    assert.equal(seen.at(-1)?.positionMs, 900_000);
    assert.ok(seen.at(-1)?.error);
    h.controller.dispose();
  });

  it('matches default ports and the iOS private file alias without weakening path identity', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const [requested, reported] of [
      ['https://video.example.org:443/main.m3u8', hls],
      ['file:///var/mobile/A%20B.mp4', 'file:///private/var/mobile/A B.mp4'],
    ]) {
      const h = createHarness();
      await h.controller.loadAndPlay(load(requested));
      const vp = h.getVideoPlayer()!;
      vp.emit('sourceChange', { source: reported + '-other' });
      assert.equal(vp.playing, false);
      vp.emit('sourceChange', { source: reported });
      assert.equal(vp.playing, true);
      h.controller.dispose();
    }
  });

  it('a playingChange false during buffer starvation keeps the watchdog and buffering state', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios');
    const seen: Record<string, unknown>[] = [];
    h.controller.setStatusListener((s) => seen.push(s));
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: hls });
    vp.emit('timeUpdate');
    vp.status = 'loading';
    vp.playing = false;
    vp.emit('playingChange', { isPlaying: false });
    assert.equal(seen.at(-1)?.isBuffering, true);
    t.mock.timers.tick(10_001);
    assert.match(String(seen.at(-1)?.error), /stream/i);
    h.controller.dispose();
  });

  it('issues a seek once for a snapped keyframe and respects native position before sustained progress', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios');
    const seen: Record<string, unknown>[] = [];
    h.controller.setStatusListener((s) => seen.push(s));
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    let time = 0;
    let writes = 0;
    Object.defineProperty(vp, 'currentTime', {
      get: () => time, set: (target: number) => { time = target - 3; writes++; },
    });
    vp.emit('sourceChange', { source: hls });
    vp.emit('timeUpdate');
    assert.equal(seen.at(-1)?.isLoaded, true);
    time = 898;
    vp.emit('timeUpdate');
    assert.equal(writes, 1);
    time = 1210;
    vp.emit('timeUpdate');
    vp.pause();
    vp.emit('playingChange', { isPlaying: false });
    assert.equal(seen.at(-1)?.positionMs, 1_210_000);
    h.controller.dispose();
  });

  it('a refused seek after startup fails once and restores native position reporting', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('android');
    const seen: Record<string, unknown>[] = [];
    h.controller.setStatusListener((s) => seen.push(s));
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    for (const at of [900, 901, 902, 903]) {
      h.clock.nowMs += 1000;
      vp.currentTime = at;
      vp.emit('timeUpdate');
    }
    let writes = 0;
    Object.defineProperty(vp, 'currentTime', {
      get: () => 904, set: () => { writes++; throw new Error('refused'); },
    });
    assert.equal(await h.controller.seekToMs(300_000), false);
    vp.emit('timeUpdate');
    vp.emit('timeUpdate');
    assert.equal(writes, 1);
    assert.equal(seen.at(-1)?.positionMs, 904_000);
    h.controller.dispose();
  });

  it('corrects a too-late checked start before consuming playToEnd', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios');
    await h.controller.loadAndPlay({ ...load(), startCheck: { startMs: 900_000, fallbackMs: 90_000, endGuardMs: 0 } });
    const vp = h.getVideoPlayer()!;
    vp.duration = NaN;
    vp.emit('sourceChange', { source: hls });
    vp.duration = 500;
    vp.playing = false;
    vp.emit('playToEnd');
    assert.deepEqual([vp.playing, vp.currentTime], [true, 90]);
    h.controller.dispose();
  });

  it('bounds stuck local loading and restarts the deadline for a listener seek', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('android');
    const errors: unknown[] = [];
    h.controller.setStatusListener((s) => { if (s.error) errors.push(s.error); });
    await h.controller.loadAndPlay(load());
    t.mock.timers.tick(7000);
    h.clock.nowMs += 7000;
    await h.controller.seekToMs(300_000);
    t.mock.timers.tick(4000);
    assert.deepEqual(errors, []);
    t.mock.timers.tick(6100);
    assert.equal(errors.length, 1);
    h.controller.dispose();
    const local = createHarness('ios', { videoStatus: 'loading', hangVideoLoad: true });
    const result = local.controller.loadAndPlay(load('file:///local.mp4'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(10_001);
    await assert.rejects(Promise.race([result, new Promise<void>((resolve) => setImmediate(resolve))]), /video/i);
    local.controller.dispose();
  });

  it('keeps the opening budget while audio mode or a late start correction waits', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness();
    h.controller.ensureAudioMode = () => new Promise<void>(() => {});
    const pending = h.controller.loadAndPlay(load());
    t.mock.timers.tick(10_001);
    await assert.rejects(Promise.race([pending, new Promise<void>((resolve) => setImmediate(resolve))]), /video/i);
    h.controller.dispose();

    const late = createHarness();
    const errors: unknown[] = [];
    late.controller.setStatusListener((s) => { if (s.error) errors.push(s.error); });
    await late.controller.loadAndPlay({ ...load(), startCheck: { startMs: 900_000, fallbackMs: 0, endGuardMs: 0 } });
    const vp = late.getVideoPlayer()!;
    vp.duration = NaN;
    vp.emit('sourceChange', { source: hls });
    t.mock.timers.tick(8000);
    late.clock.nowMs += 8000;
    vp.duration = 500;
    vp.emit('statusChange', { status: 'readyToPlay' });
    t.mock.timers.tick(2001);
    assert.equal(errors.length, 1);
    late.controller.dispose();
  });

  it('waits for a slow native seek without writing its target on every tick', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness();
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    let writes = 0;
    let position = 0;
    Object.defineProperty(vp, 'currentTime', {
      get: () => position, set: () => { writes++; },
    });
    vp.emit('sourceChange', { source: hls });
    vp.emit('timeUpdate');
    vp.emit('statusChange', { status: 'readyToPlay' });
    position = 898;
    vp.emit('timeUpdate');
    assert.equal(writes, 1);
    h.controller.dispose();
  });

  it('restarts the startup budget at a native scrub and exposes a short clip boundary', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness();
    const seen: Record<string, unknown>[] = [];
    h.controller.setStatusListener((s) => seen.push(s));
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: hls });
    vp.emit('timeUpdate');
    t.mock.timers.tick(8500);
    h.clock.nowMs += 8500;
    vp.currentTime = 1100;
    vp.emit('timeUpdate');
    t.mock.timers.tick(1000);
    h.clock.nowMs += 1000;
    vp.currentTime = 1101;
    vp.emit('timeUpdate');
    assert.equal(seen.at(-1)?.positionMs, 1_101_000);
    t.mock.timers.tick(800);
    assert.ok(!seen.some((s) => s.error));
    t.mock.timers.tick(8300);
    assert.ok(seen.at(-1)?.error);
    h.controller.dispose();
  });

  it('uses one ten second budget including replacement and the item swap', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios', {
      videoStatus: 'loading',
      hangVideoLoad: async () => { h.clock.nowMs += 9200; },
    });
    const errors: unknown[] = [];
    h.controller.setStatusListener((s) => { if (s.error) errors.push(s.error); });
    await h.controller.loadAndPlay(load());
    t.mock.timers.tick(500);
    h.getVideoPlayer()!.emit('sourceChange', { source: hls });
    t.mock.timers.tick(301);
    assert.equal(errors.length, 1);
    h.controller.dispose();
  });

  it('a pause cancels the start and an explicit retry can still play from the pending seek', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('ios', { videoStatus: 'loading' });
    const errors: unknown[] = [];
    h.controller.setStatusListener((s) => { if (s.error) errors.push(s.error); });
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.emit('sourceChange', { source: hls });
    h.controller.pause();
    t.mock.timers.tick(12_000);
    assert.deepEqual(errors, []);
    h.controller.play();
    assert.equal(vp.playing, false, 'the start seek comes before resuming');
    vp.emit('sourceLoad', { videoSource: hls, duration: 3500 });
    assert.equal(vp.playing, true);
    assert.equal(vp.currentTime, 900);
    t.mock.timers.tick(10_001);
    assert.equal(errors.length, 1, 'the retry also has a deadline');
    h.controller.dispose();
  });

  it('a play after an established stream rebuffers can restart the player to satisfy a deferred seek', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = createHarness('android');
    await h.controller.loadAndPlay(load());
    const vp = h.getVideoPlayer()!;
    vp.emit('timeUpdate');
    vp.currentTime += 0.5;
    vp.emit('timeUpdate');
    h.controller.pause();
    vp.status = 'loading';
    await h.controller.seekToMs(950_000);
    h.controller.play();
    assert.equal(vp.playing, true);
    vp.status = 'readyToPlay';
    vp.emit('statusChange', { status: vp.status });
    assert.equal(vp.currentTime, 950);
    assert.equal(vp.playing, true);
    h.controller.dispose();
  });

  it('does not interrupt advancing video, a pause, a replacement or a stopped player', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const outcome of ['advance', 'pause', 'replace', 'stop']) {
      const h = createHarness('android', { videoStatus: 'loading' });
      const errors: unknown[] = [];
      h.controller.setStatusListener((status) => { if (status.error) errors.push(status.error); });
      await h.controller.loadAndPlay(load());
      const vp = h.getVideoPlayer()!;
      if (outcome === 'advance') {
        vp.status = 'readyToPlay';
        vp.emit('statusChange', { status: vp.status });
        for (const pos of [900, 900.5, 901, 901.5, 902, 902.5]) {
          h.clock.nowMs += 500;
          vp.currentTime = pos;
          vp.emit('timeUpdate');
        }
      } else if (outcome === 'stop') h.controller.stopAndClear();
      else if (outcome === 'replace') {
        await h.controller.loadAndPlay({ ...load(), overrideMediaType: 'audio', overrideMediaUrl: undefined });
      } else h.controller.pause();
      t.mock.timers.tick(15_000);
      assert.deepEqual(errors, [], outcome);
      assert.equal(vp.playing, outcome === 'advance');
      h.controller.dispose();
    }
  });
});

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
    for (const pos of [51, 52, 53, 54]) {
      h.clock.nowMs += 1000;
      vp.currentTime = pos;
      vp.emit('timeUpdate');
    }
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
    const next = h.getVideoPlayer()!;
    assert.equal(next.timeUpdateEventInterval, 0.5);
    h.controller.stopAndClear();
    assert.equal(next.timeUpdateEventInterval, 0);
    assert.equal(next.replaceAsyncCalls.at(-1), null);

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
  const GENTLE_BOOST = computeTrimBoostRate(1.0, 'gentle');
  // After reset(), lastFrameAtMs is null so frame 1 has dtMs=0; each subsequent 50 ms frame adds 50 ms.
  const FULL_HOLD_FRAMES_AFTER_RESET =
    Math.ceil(SMART_SPEED_PROFILES.gentle.minSilenceHoldMs / 50) + 1;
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
    assert.equal(frames, FULL_HOLD_FRAMES_AFTER_RESET, 'a full hold after the rebuffer');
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
    assert.equal(frames, FULL_HOLD_FRAMES_AFTER_RESET, 'a full hold after the jump');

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
    h.emitLevel(SPEECH_RMS); // wake: Gentle waits wakeCooldownMs before it looks for silence again
    emitStatus(ap, { isBuffering: true, isLoaded: false });
    emitStatus(ap);
    let frames = 0;
    while (ap.playbackRate !== GENTLE_BOOST && frames < 60) {
      h.emitLevel(SILENCE_RMS);
      frames += 1;
    }
    const expectedFrames =
      1 +
      Math.ceil(SMART_SPEED_PROFILES.gentle.wakeCooldownMs / 50) +
      Math.ceil((SMART_SPEED_PROFILES.gentle.minSilenceHoldMs - 25) / 50);
    assert.equal(frames, expectedFrames, 'recovery frame + media cooldown + hold');
    h.controller.dispose();
  });

  it('resets the fallback VoiceBoostLeveler clock on short external pauses and rebuffers', async () => {
    const h = createHarness('android', { nativeVoiceBoostSupported: false });
    h.controller.setVoiceBoost(true);
    h.controller.setSmartSpeed(false);
    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: false,
      voiceBoost: true,
    });
    const ap = h.getAudioPlayer()!;
    emitStatus(ap);
    h.emitLevel(0.1, 25); // normal speech
    // Simulate a 250 ms external pause/rebuffer, then resume with a single loud frame.
    emitStatus(ap, { playing: false, isBuffering: true });
    h.clock.nowMs += 250;
    emitStatus(ap, { playing: true, isBuffering: false });
    h.emitLevel(0.4, 25);
    assert.ok(
      ap.volume > 0.9,
      `expected 250 ms pause gap not to over-advance AGC (volume=${ap.volume})`
    );
    h.controller.dispose();
  });

  it('feeds real elapsed dtMs to the fallback VoiceBoostLeveler on 100 ms Android frames', async () => {
    const h = createHarness('android', { nativeVoiceBoostSupported: false });
    h.controller.setVoiceBoost(true);
    h.controller.setSmartSpeed(false);
    await h.controller.loadAndPlay({
      episode: makeEpisode(),
      podcast: makePodcast(),
      startPositionMs: 0,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
      smartSpeed: false,
      voiceBoost: true,
    });
    const ap = h.getAudioPlayer()!;
    emitStatus(ap);
    // 5 loud (-8 dBFS) frames spaced 100 ms apart = 500 ms total; with real dtMs, AGC cuts quickly.
    for (let i = 0; i < 5; i++) {
      h.emitLevel(0.4, 100);
    }
    assert.ok(
      ap.volume < 0.72,
      `expected fast 500 ms AGC cut using real 100 ms dtMs, got volume=${ap.volume}`
    );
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
      assert.equal(ap.playbackRate, computeTrimBoostRate(1.25, 'gentle'));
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
    const h = createHarness('android', { videoStatus: 'loading' });
    const statuses: Record<string, unknown>[] = [];
    h.controller.setStatusListener((st) => statuses.push(st));
    const video = makeEpisode({ id: 'ep_v', mediaType: 'video', mediaUrl: 'https://cdn.example.com/v.mp4', mimeType: 'video/mp4', durationMs: 3_600_000 });
    const { generation } = await h.controller.loadAndPlay({ ...linkLoad, episode: video });
    const vp = h.getVideoPlayer()!;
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
    const h = createHarness('android', {
      access,
      nativeVoiceBoostSupported: options.nativeVoiceBoost ?? true,
    });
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
    const h = createHarness('android', { access, nativeVoiceBoostSupported: false });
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

describe('audioController says which episode the listener waits to hear', () => {
  async function startEpisode(startPositionMs = 0, platformOS: 'ios' | 'android' = 'ios') {
    const h = createHarness(platformOS);
    const waits: (string | null)[] = [];
    const statuses: Record<string, unknown>[] = [];
    h.controller.setAwaitingSoundListener((episodeId) => waits.push(episodeId));
    h.controller.setStatusListener((s) => statuses.push(s));
    const load = (id: string) => h.controller.loadAndPlay({
      episode: makeEpisode({ id }),
      podcast: makePodcast(),
      startPositionMs,
      playbackRate: 1.0,
      skipForwardSeconds: 30,
      skipBackwardSeconds: 15,
      autoPlay: true,
    });
    // As on a phone: a new item is not loaded, so a start seek waits for its first status.
    await load('one');
    const ap = h.getAudioPlayer()!;
    ap.isLoaded = false;
    await load('one');
    ap.isLoaded = true;
    let live: Record<string, unknown> = {};
    const status = () => ({ ...ap.currentStatus, ...live });
    /** The player changes and says so; `isQueued`: an old status, the player itself is paused. */
    const waitsAfter = (over: Record<string, unknown>, isQueued = false) => {
      ap.playing = !isQueued && over.playing === true;
      ap.emit('playbackStatusUpdate', { ...ap.currentStatus, ...over });
      return waits.at(-1) ?? null;
    };
    /** The app returns to the foreground and reads the player, which now says `over`. */
    const waitsOnReturn = (over: Record<string, unknown>) => {
      live = over;
      const read = Object.getOwnPropertyDescriptor(ap, 'currentStatus')!;
      const snapshot = status();
      Object.defineProperty(ap, 'currentStatus', { configurable: true, get: () => snapshot });
      h.controller.setAppInBackground(true);
      h.controller.setAppInBackground(false);
      Object.defineProperty(ap, 'currentStatus', read);
      return waits.at(-1) ?? null;
    };
    return { h, ap, waits, statuses, load, waitsAfter, waitsOnReturn };
  }

  const SOUND = { playing: true, isBuffering: false };
  const REBUFFER = { playing: false, isBuffering: true };
  const SILENT = { playing: false, isBuffering: false };

  it('waits from the load through a start seek until the first sound', async () => {
    for (const startMs of [0, 600_000]) {
      const { h, waits, waitsAfter } = await startEpisode(startMs);
      assert.equal(waits.at(-1), 'one', 'before any status');
      if (startMs) {
        assert.equal(waitsAfter(REBUFFER), 'one');
        assert.equal(waitsAfter(SILENT), 'one', 'ready: the start seek begins');
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(waitsAfter(SILENT), 'one', 'the seek has landed, its status comes after Play');
      } else assert.equal(waitsAfter(REBUFFER), 'one');
      assert.equal(waitsAfter(SOUND), null);
      assert.equal(waitsAfter(REBUFFER), 'one', 'a stall later on');
      h.controller.dispose();
    }
  });

  it('hands the native buffering flag on unchanged, also on return to the foreground', async () => {
    const { h, statuses, waitsAfter, waitsOnReturn } = await startEpisode(600_000);
    waitsAfter(SILENT); // starts the seek
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(waitsAfter(SILENT), 'one');
    assert.equal(statuses.at(-1)?.isBuffering, false, 'waiting, but the flag is the player\'s');
    h.controller.pause();
    assert.equal(waitsAfter(REBUFFER), null);
    assert.equal(statuses.at(-1)?.isBuffering, true, 'paused, but the flag is the player\'s');
    assert.equal(waitsOnReturn({ playing: true, isBuffering: true, isLoaded: false }), null);
    assert.deepEqual([statuses.at(-1)?.isPlaying, statuses.at(-1)?.isBuffering], [true, true]);
    h.controller.dispose();
  });

  it('stops waiting on a pause, a finish, a new load and a stop', async () => {
    const { h, waits, load, waitsAfter } = await startEpisode();
    h.controller.pause();
    assert.equal(waits.at(-1), null);
    assert.equal(waitsAfter(SOUND), null);
    assert.equal(waitsAfter(REBUFFER), null, 'one queued playing status is no resume');
    h.controller.play();
    assert.equal(waits.at(-1), 'one');
    assert.equal(waitsAfter({ ...REBUFFER, didJustFinish: true }), null);
    waits.length = 0;
    await load('two');
    assert.equal(waits.at(-1), 'two');
    h.controller.stopAndClear();
    assert.equal(waits.at(-1), null);
    h.controller.dispose();
  });

  it('F2: an outside pause during a rebuffer ends the wait', async () => {
    const { h, waitsAfter, waitsOnReturn } = await startEpisode();
    waitsAfter(SOUND);
    assert.equal(waitsAfter(REBUFFER), 'one');
    assert.equal(waitsAfter(SILENT), null, 'its own status');
    waitsAfter(SOUND);
    waitsAfter(SOUND); // resumed from the lock screen
    assert.equal(waitsAfter(REBUFFER), 'one', 'a stall after an outside resume');
    assert.equal(waitsOnReturn(SILENT), null, 'seen on return to the app');
    h.controller.play();
    h.controller.pause();
    h.controller.play(); // GLM F1: resumed in the app, and silent
    assert.equal(waitsAfter(REBUFFER), 'one');
    assert.equal(waitsAfter(SILENT), null, 'an outside pause in the silent wait after a resume');
    h.controller.play(); // DeepSeek F1: iOS paused with an empty buffer still says buffering
    const paused = { ...REBUFFER, timeControlStatus: 'paused' };
    assert.equal(waitsAfter(paused), 'one', 'queued from before Play');
    assert.equal(waitsAfter({ ...REBUFFER, timeControlStatus: 'waitingToPlayAtSpecifiedRate' }), 'one');
    assert.equal(waitsAfter(paused), null);
    h.controller.dispose();
  });

  it('a second tap during the start seek keeps the wait until the seek lands', async () => {
    const { h, ap, waits, waitsAfter } = await startEpisode(600_000);
    let land = () => {};
    ap.seekTo = () => new Promise<void>((resolve) => { land = resolve; });
    h.controller.play();
    assert.equal(waitsAfter(SOUND), 'one', 'it says it plays before the seek begins');
    assert.equal(waitsAfter(SOUND), 'one', 'and while the seek is under way');
    land();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(waitsAfter(SOUND), null);
    assert.equal(waits.at(-1), null);
    h.controller.dispose();
  });

  it('a second Play in a stall still notices an outside pause', async () => {
    const { h, waitsAfter } = await startEpisode();
    waitsAfter(SOUND);
    waitsAfter(REBUFFER);
    h.controller.play();
    assert.equal(waitsAfter(SILENT), null);
    h.controller.dispose();
  });

  it('playing statuses queued before a pause are no resume', async () => {
    const { h, waitsAfter } = await startEpisode();
    waitsAfter(SOUND);
    h.controller.pause();
    waitsAfter(SOUND, true);
    waitsAfter(SOUND, true);
    assert.equal(waitsAfter(REBUFFER, true), null);
    h.controller.dispose();
  });

  it('a native Play that throws ends the wait, and the error still reaches the caller', async () => {
    const { h, ap, waits } = await startEpisode();
    h.controller.pause();
    ap.play = () => { throw new Error('native play failed'); };
    assert.throws(() => h.controller.play(), /native play failed/);
    assert.equal(waits.at(-1), null);
    h.controller.dispose();
  });

  it('F3: a failed stream never waits again until real sound or a new load', async () => {
    const { h, waits, load, waitsAfter, waitsOnReturn } = await startEpisode(0, 'android');
    const idle = { playing: false, isBuffering: false, isLoaded: false, error: null };
    assert.equal(waitsAfter({ ...idle, error: 'Source error' }), null);
    h.controller.play();
    assert.equal(waitsAfter(idle), null);
    assert.equal(waitsOnReturn(idle), null);
    await load('one');
    assert.equal(waits.at(-1), 'one', 'a new load of the same episode');
    waitsAfter({ ...idle, error: 'Source error' });
    h.controller.play();
    waitsAfter(SOUND);
    assert.equal(waitsAfter(REBUFFER), 'one', 'it recovered');
    h.controller.dispose();
  });

  it('F4: Play after a pause before the data came waits at once, with no new status', async () => {
    const { h, waits, waitsAfter } = await startEpisode();
    h.controller.pause();
    assert.equal(waitsAfter(REBUFFER), null);
    h.controller.play();
    assert.equal(waits.at(-1), 'one');
    waitsAfter(SOUND);
    h.controller.pause();
    waits.length = 0;
    h.controller.play();
    assert.deepEqual(waits, [], 'a resume with data in hand waits for nothing');
    h.controller.dispose();
  });

  it('an outside pause before the first sound ends the wait on return to the app', async () => {
    const { h, waitsAfter, waitsOnReturn } = await startEpisode();
    waitsAfter(REBUFFER);
    const waiting = 'waitingToPlayAtSpecifiedRate';
    assert.equal(waitsOnReturn({ ...REBUFFER, timeControlStatus: waiting }), 'one');
    assert.equal(waitsOnReturn({ ...REBUFFER, timeControlStatus: 'paused' }), null);
    h.controller.dispose();
  });
});

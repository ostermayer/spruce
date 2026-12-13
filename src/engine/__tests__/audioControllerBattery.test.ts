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

function createHarness(platformOS: 'ios' | 'android' = 'ios') {
  const smartSpeedSamplingCalls: boolean[] = [];
  let deactivateAudioSessionCalls = 0;
  let configureSpokenCalls = 0;
  let fakeAudioPlayer: FakeAudioPlayer | null = null;
  let fakeVideoPlayer: FakeVideoPlayer | null = null;

  const makeAudioPlayer = (options: Record<string, unknown>): FakeAudioPlayer => {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const player: FakeAudioPlayer = {
      options,
      isLoaded: true,
      playing: false,
      isAudioSamplingSupported: true,
      shouldCorrectPitch: true,
      volume: 1,
      currentTime: 10,
      duration: 600,
      get currentStatus() {
        return {
          currentTime: player.currentTime,
          duration: player.duration,
          playing: player.playing,
          isBuffering: false,
          isLoaded: player.isLoaded,
          didJustFinish: false,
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
        player.playing = true;
        player.playCalls += 1;
      },
      pause() {
        player.playing = false;
        player.pauseCalls += 1;
      },
      replace() {},
      async seekTo(sec) {
        player.currentTime = sec;
      },
      setPlaybackRate() {},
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
          AppState: { currentState: 'active' },
          PermissionsAndroid: {
            PERMISSIONS: { RECORD_AUDIO: 'RECORD_AUDIO' },
            RESULTS: { GRANTED: 'granted' },
            check: async () => true,
            request: async () => 'granted',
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
          addSmartSpeedRmsListener: () => ({ remove: () => {} }),
          configureSpokenAudioSession: () => {
            configureSpokenCalls += 1;
            return true;
          },
          deactivateAudioSession: () => {
            deactivateAudioSessionCalls += 1;
            return true;
          },
          isNativeVoiceBoostSupported: () => true,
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

    const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', transpiled.outputText);
    fn(mod.exports, localRequire, mod, filePath, path.dirname(filePath));
    tsCache.set(filePath, mod.exports);
    return mod.exports;
  };

  const exportsObj = loadTsModule(AUDIO_CONTROLLER_PATH) as {
    audioController: {
      ensureAudioMode: () => Promise<void>;
      setSmartSpeed: (enabled: boolean) => void;
      setStatusListener: (cb: (status: Record<string, unknown>) => void) => void;
      setAppInBackground: (inBackground: boolean) => void;
      loadAndPlay: (params: Record<string, unknown>) => Promise<unknown>;
      play: () => void;
      pause: (opts?: { deactivateImmediately?: boolean }) => void;
      stopAndClear: () => void;
      dispose: () => void;
      getGeneration: () => number;
      getActiveEpisodeId: () => string | null;
    };
  };

  return {
    controller: exportsObj.audioController,
    getAudioPlayer: () => fakeAudioPlayer,
    getVideoPlayer: () => fakeVideoPlayer,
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

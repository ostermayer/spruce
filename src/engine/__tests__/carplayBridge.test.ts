import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PODCAST_SETTINGS,
  type Episode,
  type Podcast,
} from '../../models/types';

const REPO_ROOT = fs.existsSync(path.join(process.cwd(), 'src', 'engine', 'carplay', 'carplayBridge.ts'))
  ? process.cwd()
  : path.resolve(__dirname, '..', '..', '..');
const CARPLAY_BRIDGE_PATH = path.join(REPO_ROOT, 'src', 'engine', 'carplay', 'carplayBridge.ts');

interface FakeStoreState {
  initialized: boolean;
  podcasts: Podcast[];
  episodes: Episode[];
  playlists: [];
  settings: typeof DEFAULT_GLOBAL_SETTINGS;
  playback: {
    currentEpisodeId: string | null;
    queueEpisodeIds: string[];
    isPlaying: boolean;
    positionMs: number;
    durationMs: number;
    playbackSpeed: number;
  };
  flushLivePlaybackState: () => void;
  addBookmark: (epId: string, posMs: number, label: string) => Promise<void>;
  setPlaybackSpeed: (speed: number, preservePerShow: boolean) => Promise<void>;
}

function createCarPlayHarness(
  options: {
    nativeAvailable?: boolean;
    initiallyConnected?: boolean;
    everConnected?: boolean;
  } = {}
) {
  let connected = options.initiallyConnected ?? false;
  let everConnected = options.everConnected ?? connected;
  const nativeAvailable = options.nativeAvailable ?? true;
  let currentAppState = 'active';
  const appStateListeners = new Set<(next: string) => void>();
  const connectionListeners = new Set<(evt: { connected: boolean }) => void>();
  const commandListeners = new Set<(cmd: Record<string, unknown>) => void>();
  const storeListeners = new Set<(state: FakeStoreState, prev: FakeStoreState) => void>();

  const libraryUpdates: string[] = [];
  const nowPlayingUpdates: string[] = [];
  const addedBookmarks: { epId: string; posMs: number; label: string }[] = [];
  const speedCalls: { speed: number; preservePerShow: boolean }[] = [];
  let flushCalls = 0;
  let pendingLivePosMs: number | null = null;
  let pendingLiveSpeed: number | null = null;

  const pod: Podcast = {
    id: 'pod_1',
    feedUrl: 'https://example.com/feed.xml',
    title: 'Drive Show',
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
  const ep: Episode = {
    id: 'ep_1',
    podcastId: 'pod_1',
    guid: 'g_1',
    title: 'Episode 1',
    description: '',
    pubDate: 1_800_000_000_000,
    durationMs: 1_200_000,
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
  };

  let storeState: FakeStoreState = {
    initialized: true,
    podcasts: [pod],
    episodes: [ep],
    playlists: [],
    settings: { ...DEFAULT_GLOBAL_SETTINGS },
    playback: {
      currentEpisodeId: 'ep_1',
      queueEpisodeIds: ['ep_1'],
      isPlaying: false,
      positionMs: 0,
      durationMs: 1_200_000,
      playbackSpeed: 1.0,
    },
    flushLivePlaybackState: () => {
      flushCalls += 1;
      if (pendingLivePosMs !== null || pendingLiveSpeed !== null) {
        storeState = {
          ...storeState,
          playback: {
            ...storeState.playback,
            ...(pendingLivePosMs !== null ? { positionMs: pendingLivePosMs } : {}),
            ...(pendingLiveSpeed !== null ? { playbackSpeed: pendingLiveSpeed } : {}),
          },
        };
      }
    },
    addBookmark: async (epId, posMs, label) => {
      addedBookmarks.push({ epId, posMs, label });
    },
    setPlaybackSpeed: async (speed, preservePerShow) => {
      speedCalls.push({ speed, preservePerShow });
      storeState = {
        ...storeState,
        playback: { ...storeState.playback, playbackSpeed: speed },
      };
    },
  };

  const setPendingLivePlayback = (patch: { positionMs?: number; playbackSpeed?: number }) => {
    if (patch.positionMs !== undefined) pendingLivePosMs = patch.positionMs;
    if (patch.playbackSpeed !== undefined) pendingLiveSpeed = patch.playbackSpeed;
  };

  const emitCommand = (cmd: Record<string, unknown>) => {
    commandListeners.forEach((fn) => fn(cmd));
  };

  const mutateStore = (patch: Partial<FakeStoreState>) => {
    const prev = storeState;
    storeState = { ...storeState, ...patch };
    storeListeners.forEach((fn) => fn(storeState, prev));
  };

  const setAppState = (next: string) => {
    currentAppState = next;
    appStateListeners.forEach((fn) => fn(next));
  };

  const setConnected = (next: boolean) => {
    connected = next;
    if (next) everConnected = true;
    connectionListeners.forEach((fn) => fn({ connected: next }));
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
          Platform: { OS: 'ios' },
          AppState: {
            get currentState() {
              return currentAppState;
            },
            addEventListener: (_event: string, cb: (next: string) => void) => {
              appStateListeners.add(cb);
              return { remove: () => appStateListeners.delete(cb) };
            },
          },
        };
      }
      if (request === '../../../modules/spruce-carplay') {
        return {
          hasNativeCarPlayModule: () => nativeAvailable,
          isCarPlayConnected: () => connected,
          hasEverConnectedCarPlay: () => everConnected,
          showCarPlayNowPlaying: () => connected,
          subscribeCarPlayConnection: (cb: (evt: { connected: boolean }) => void) => {
            connectionListeners.add(cb);
            return { remove: () => connectionListeners.delete(cb) };
          },
          subscribeCarPlayCommands: (cb: (cmd: Record<string, unknown>) => void) => {
            commandListeners.add(cb);
            return { remove: () => commandListeners.delete(cb) };
          },
          updateCarPlayLibrarySnapshot: (json: string) => {
            libraryUpdates.push(json);
            return true;
          },
          updateCarPlayNowPlayingState: (json: string) => {
            nowPlayingUpdates.push(json);
            return true;
          },
        };
      }
      if (request === '../../store/usePineStore') {
        return {
          selectPodcastsById: (podcasts: Podcast[]) => {
            const map: Record<string, Podcast> = {};
            for (const p of podcasts) map[p.id] = p;
            return map;
          },
          usePineStore: {
            getState: () => storeState,
            subscribe: (cb: (state: FakeStoreState, prev: FakeStoreState) => void) => {
              storeListeners.add(cb);
              return () => storeListeners.delete(cb);
            },
          },
        };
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

  const bridgeExports = loadTsModule(CARPLAY_BRIDGE_PATH) as {
    startCarPlayBridge: () => () => void;
  };

  return {
    startCarPlayBridge: bridgeExports.startCarPlayBridge,
    libraryUpdates,
    nowPlayingUpdates,
    addedBookmarks,
    speedCalls,
    getFlushCalls: () => flushCalls,
    setPendingLivePlayback,
    emitCommand,
    mutateStore,
    setAppState,
    setConnected,
    getStoreState: () => storeState,
  };
}

describe('CarPlay bridge battery gating', () => {
  it('skips live library & now-playing updates while disconnected and flushes cold-launch cache once on background when previously connected', async () => {
    const h = createCarPlayHarness({
      nativeAvailable: true,
      initiallyConnected: false,
      everConnected: true,
    });
    const stop = h.startCarPlayBridge();

    // Disconnected startup does zero snapshot writes
    assert.equal(h.libraryUpdates.length, 0);
    assert.equal(h.nowPlayingUpdates.length, 0);

    // Disconnected library mutations mark dirty without evaluating/writing on 180ms timer
    h.mutateStore({
      episodes: h.getStoreState().episodes.map((e) => ({ ...e, title: 'Updated Episode 1' })),
    });
    // Disconnected play/pause and speed mutations skip pushNowPlayingOnly completely
    h.mutateStore({
      playback: { ...h.getStoreState().playback, isPlaying: true, playbackSpeed: 1.5 },
    });
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(h.libraryUpdates.length, 0);
    assert.equal(h.nowPlayingUpdates.length, 0);

    // Leaving app to background flushes cold-launch disk cache ONCE when dirty
    h.setAppState('background');
    assert.equal(h.libraryUpdates.length, 1);
    assert.equal(h.nowPlayingUpdates.length, 0);

    // Returning to active and backgrounding again WITHOUT changes does NOT flush again
    h.setAppState('active');
    h.setAppState('background');
    assert.equal(h.libraryUpdates.length, 1);

    stop();
  });

  it('skips disconnected background snapshots on devices that never connected, then sends a full snapshot on first connection', async () => {
    const h = createCarPlayHarness({
      nativeAvailable: true,
      initiallyConnected: false,
      everConnected: false,
    });
    const stop = h.startCarPlayBridge();

    // Library mutations + background transition on a never-connected device do ZERO snapshot writes
    h.mutateStore({
      episodes: h.getStoreState().episodes.map((e) => ({ ...e, title: 'Never Connected Edit' })),
    });
    h.setAppState('background');
    assert.equal(h.libraryUpdates.length, 0);
    assert.equal(h.nowPlayingUpdates.length, 0);

    // First-ever CarPlay connection immediately delivers a full snapshot
    h.setAppState('active');
    h.setConnected(true);
    assert.equal(h.libraryUpdates.length, 1);
    const firstSnap = JSON.parse(h.libraryUpdates[0]);
    assert.equal(firstSnap.episodes.ep_1.title, 'Never Connected Edit');

    // After disconnecting, future background transitions with dirty state DO flush the warm disk cache
    h.setConnected(false);
    h.mutateStore({
      episodes: h.getStoreState().episodes.map((e) => ({ ...e, title: 'After First Connect' })),
    });
    h.setAppState('background');
    assert.equal(h.libraryUpdates.length, 2);

    stop();
  });

  it('pushes immediately on CarPlay connect and delivers live updates only while connected', async () => {
    const h = createCarPlayHarness({ nativeAvailable: true, initiallyConnected: false });
    const stop = h.startCarPlayBridge();

    // Connect CarPlay -> immediate full library snapshot
    h.setConnected(true);
    assert.equal(h.libraryUpdates.length, 1);

    // While connected, playback state changes push NowPlaying immediately
    h.mutateStore({
      playback: { ...h.getStoreState().playback, isPlaying: true, playbackSpeed: 1.25 },
    });
    assert.equal(h.nowPlayingUpdates.length, 1);

    // While connected, library mutations debounce (180ms) and push
    h.mutateStore({
      episodes: h.getStoreState().episodes.map((e) => ({ ...e, title: 'Connected Edit' })),
    });
    assert.equal(h.libraryUpdates.length, 1);
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(h.libraryUpdates.length, 2);

    // Disconnect -> further mutations are gated again
    h.setConnected(false);
    h.mutateStore({
      playback: { ...h.getStoreState().playback, isPlaying: false },
    });
    assert.equal(h.nowPlayingUpdates.length, 1);

    stop();
  });

  it('skips everything when native CarPlay module is unavailable', () => {
    const h = createCarPlayHarness({ nativeAvailable: false, initiallyConnected: false });
    const stop = h.startCarPlayBridge();
    h.mutateStore({
      episodes: h.getStoreState().episodes.map((e) => ({ ...e, title: 'Ignored' })),
    });
    h.setAppState('background');
    assert.equal(h.libraryUpdates.length, 0);
    assert.equal(h.nowPlayingUpdates.length, 0);
    stop();
  });

  it('flushes live screen-off playback state before CarPlay bookmark, cycle_speed, and connected snapshots', async () => {
    const h = createCarPlayHarness({ nativeAvailable: true, initiallyConnected: true });
    // Simulate frozen screen-off store state (positionMs=10_000, speed=1.0) while live playback moved on
    h.mutateStore({
      playback: { ...h.getStoreState().playback, isPlaying: true, positionMs: 10_000, playbackSpeed: 1.0 },
    });
    h.setPendingLivePlayback({ positionMs: 360_000, playbackSpeed: 1.5 });

    const stop = h.startCarPlayBridge();
    // Connected initial snapshot flushed live position -> progress reflects 360s / 1200s = 0.3
    assert.ok(h.getFlushCalls() >= 1);
    const snap = JSON.parse(h.libraryUpdates[0]);
    assert.ok(Math.abs(snap.episodes.ep_1.progress - 0.3) < 0.001);

    // Simulate store lagging behind again while screen is locked
    h.mutateStore({
      playback: { ...h.getStoreState().playback, positionMs: 360_000, playbackSpeed: 1.0 },
    });
    h.setPendingLivePlayback({ positionMs: 480_000, playbackSpeed: 1.5 });

    // CarPlay add_bookmark flushes live position and stamps 480_000ms (8:00), not stale 360_000ms
    h.emitCommand({ type: 'add_bookmark' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.addedBookmarks.length, 1);
    assert.equal(h.addedBookmarks[0].posMs, 480_000);

    // CarPlay cycle_speed flushes live speed (1.5x) and advances to 1.75x (not 1.25x from stale 1.0x)
    h.mutateStore({
      playback: { ...h.getStoreState().playback, playbackSpeed: 1.0 },
    });
    h.setPendingLivePlayback({ playbackSpeed: 1.5 });
    h.emitCommand({ type: 'cycle_speed' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.speedCalls.length, 1);
    assert.equal(h.speedCalls[0].speed, 1.75);

    stop();
  });

  it('invalidates pre-flag disk cache before first CarPlay connection after upgrade (F5)', () => {
    const managerSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'modules', 'spruce-carplay', 'ios', 'SpruceCarPlayManager.swift'),
      'utf8'
    );
    const cacheSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'modules', 'spruce-carplay', 'ios', 'CarPlaySnapshotCache.swift'),
      'utf8'
    );

    assert.ok(cacheSrc.includes('func clear()'), 'CarPlaySnapshotCache must expose clear()');
    assert.ok(
      managerSrc.includes('CarPlaySnapshotCache.shared.clear()'),
      'SpruceCarPlayManager.init must clear any pre-flag disk cache when !seenBefore'
    );

    const connectStart = managerSrc.indexOf('public func connect(');
    const connectEnd = managerSrc.indexOf('public func disconnect(', connectStart);
    assert.ok(connectStart > 0 && connectEnd > connectStart);
    const connectBody = managerSrc.slice(connectStart, connectEnd);

    const hadConnectedIdx = connectBody.indexOf('let hadConnectedBefore = self.hasEverConnected');
    const markIdx = connectBody.indexOf('self.markEverConnected()');
    const loadIdx = connectBody.indexOf('CarPlaySnapshotCache.shared.load()');
    assert.ok(
      hadConnectedIdx >= 0 && markIdx > hadConnectedIdx,
      'connect() must sample hasEverConnected before markEverConnected()'
    );
    assert.ok(
      connectBody.includes('if hadConnectedBefore && self.snapshot == nil') && loadIdx > markIdx,
      'connect() must skip loading pre-flag disk cache on first connection'
    );
  });
});

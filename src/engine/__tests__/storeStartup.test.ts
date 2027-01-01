/**
 * The playback store (`usePineStore`) and the notes store (`usePineNotesStore`) import each
 * other. Whichever module loads first sees the other half-built, so neither may touch the
 * other while it is being created. These tests load the real modules, compiled by the app's
 * own Babel preset (as Metro does), in both orders. Packages are stubbed; every module of
 * the app itself is real.
 */
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expoSqliteOver } from './sqliteFixture';
import { fakeReactNative, mountForTest } from './hostFixture';
import { createHash, webcrypto } from 'node:crypto';
import type { Chapter, Episode, Podcast } from '../../models/types';
import { buildBacklogIndex, countsAsUnplayed, isBacklogEpisode } from '../library/backlog';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ARCHIVE_PAYMENT_DUE_MESSAGE } from '../notes/archiveLink';
import { DEFAULT_PODCAST_SETTINGS } from '../../models/types';
import { parseCloudBackupSnapshot } from '../storage/cloudBackupModel';
import { createLoadStartGuard } from '../playback/loadStartGuard';
import { normalizeFeedUrl, stableId } from '../utils/formatters';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SRC = path.join(ROOT, 'src');
const requireFromRoot = createRequire(path.join(ROOT, 'package.json'));
const babel = requireFromRoot('@babel/core') as {
  transformSync: (code: string, options: Record<string, unknown>) => { code?: string | null } | null;
};
const STORE = 'store/usePineStore.ts';
const NOTES = 'engine/notes/notesService.ts';
/** Packages that must run for real: the stores themselves and Babel's helpers. */
const REAL_PACKAGES = /^(zustand(\/.*)?|react|@babel\/runtime\/.*)$/;
const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.json', '/index.ts', '/index.tsx'];

const compiled = new Map<string, string>();

function compile(file: string): string {
  let code = compiled.get(file);
  if (code === undefined) {
    code =
      babel.transformSync(fs.readFileSync(file, 'utf8'), {
        filename: file,
        cwd: ROOT,
        babelrc: false,
        configFile: false,
        presets: [requireFromRoot.resolve('babel-preset-expo')],
        caller: { name: 'metro', bundler: 'metro', platform: 'ios', isDev: false, engine: 'hermes' },
      })?.code ?? '';
    compiled.set(file, code);
  }
  return code;
}

/** Any native module or package: every property, call and `new` gives another stub. */
function stub(): unknown {
  return new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === '__esModule') return true;
      if (prop === Symbol.toPrimitive) return () => 0;
      if (prop === Symbol.iterator) return function* () {};
      if (prop === 'then') return undefined;
      return stub();
    },
    apply: () => stub(),
    construct: () => stub() as object,
  });
}

function resolveRelative(fromFile: string, spec: string): string {
  const base = path.resolve(path.dirname(fromFile), spec);
  const file = EXTENSIONS.map((ext) => base + ext).find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  if (!file) throw new Error(`Cannot resolve ${spec} from ${fromFile}`);
  return file;
}

type ModuleExports = Record<string, unknown>;
type TimerHandle = ReturnType<typeof setTimeout>;

/**
 * The timers the app's modules start here (ad-time asks and polls, retries, flushes). Each is
 * cleared after its test, so none fires into a later test or keeps the runner from exiting.
 */
function createAppTimers() {
  const live = new Map<TimerHandle, 'timeout' | 'interval'>();
  const clear = (handle: TimerHandle | undefined) => {
    if (handle === undefined) return;
    if (live.get(handle) === 'interval') clearInterval(handle);
    else clearTimeout(handle);
    live.delete(handle);
  };
  return {
    setTimeout: (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): TimerHandle => {
      const handle = setTimeout(() => {
        live.delete(handle);
        fn(...args);
      }, ms);
      live.set(handle, 'timeout');
      return handle;
    },
    setInterval: (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): TimerHandle => {
      const handle = setInterval(fn, ms, ...args);
      live.set(handle, 'interval');
      return handle;
    },
    clearTimeout: clear,
    clearInterval: clear,
    pending: () => live.size,
    clearAll: () => [...live.keys()].forEach(clear),
  };
}

const appTimers = createAppTimers();
afterEach(() => appTimers.clearAll());

/** The notes server's answers the store asks for while it plays; nothing reaches a real server. */
const NOTES_API_PATH = '/api/notes';
const notesServerAnswers: Record<string, { status: number; body: unknown }> = {
  '/health': { status: 200, body: { ok: true, configured: false } },
  '/ad-timestamps/lookup': { status: 404, body: { hit: false } },
  '/ad-timestamps/request': { status: 200, body: { status: 'unavailable', reason: 'unverified' } },
};

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

/** A fetch that answers the notes endpoints above and hands every other call to the guard. */
function fakeNotesServer(guarded: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(requestUrl(input));
    const endpoint = url.pathname.startsWith(NOTES_API_PATH) ? url.pathname.slice(NOTES_API_PATH.length) : '';
    const answer = notesServerAnswers[endpoint];
    if (!answer) return guarded(input, init);
    const headers = { 'content-type': 'application/json' };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers });
  }) as typeof fetch;
}

const guardedFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = fakeNotesServer(guardedFetch);
});
after(() => {
  globalThis.fetch = guardedFetch;
});

/** Loads `entries` in order into a fresh module registry, as Metro would on a cold start. */
function loadInOrder(entries: string[], packages: Record<string, unknown> = {}): ModuleExports[] {
  const registry = new Map<string, { exports: ModuleExports }>();
  const load = (file: string): ModuleExports => {
    const cached = registry.get(file);
    if (cached) return cached.exports;
    const mod = { exports: {} as ModuleExports };
    registry.set(file, mod);
    if (file.endsWith('.json')) {
      mod.exports = JSON.parse(fs.readFileSync(file, 'utf8'));
      return mod.exports;
    }
    const requireFn = (spec: string): unknown => {
      if (spec.startsWith('.')) return load(resolveRelative(file, spec));
      if (spec in packages) return packages[spec];
      return REAL_PACKAGES.test(spec) ? requireFromRoot(spec) : stub();
    };
    const timerNames = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
    const run = new Function('require', 'module', 'exports', ...timerNames, compile(file));
    run(requireFn, mod, mod.exports, ...timerNames.map((name) => appTimers[name]));
    return mod.exports;
  };
  return entries.map((entry) => load(path.join(SRC, entry)));
}

interface StoreLike {
  getState: () => Record<string, unknown>;
  setState: (partial: Record<string, unknown>) => void;
}

function storesFrom(entries: string[]): { store: StoreLike; notes: StoreLike } {
  const loaded = loadInOrder(entries);
  const byName = (name: string) => loaded.find((m) => name in m)?.[name] as StoreLike;
  return { store: byName('usePineStore'), notes: byName('usePineNotesStore') };
}

type Player = Record<string, unknown> & {
  onStatusCallback?: (status: Record<string, unknown>) => void;
};

/** Both stores with the very player and wallet epoch they use, for driving playback. */
function playbackRuntime(packages: Record<string, unknown> = {}) {
  const loaded = loadInOrder([
    NOTES,
    STORE,
    'engine/playback/audioController.ts',
    'engine/notes/walletEpoch.ts',
    'engine/downloads/downloadManager.ts',
    'engine/storage/database.ts',
    'engine/notes/archivePlayback.ts',
    'engine/parser/id3Readers.ts',
    'engine/parser/feedParser.ts',
  ], packages);
  const [notesModule, storeModule, playerModule, epochModule, downloadsModule, databaseModule, archivePlayback, readers] =
    loaded;
  downloadsModule.canStreamOnCurrentNetwork = async () => ({ allowed: true });
  const player = playerModule.audioController as Player;
  const calls: string[] = [];
  player.pause = () => calls.push('pause');
  player.play = () => calls.push('play');
  player.stopAndClear = () => calls.push('stopAndClear');
  player.seekToMs = async () => true;
  return {
    store: storeModule.usePineStore as StoreLike,
    notes: notesModule.usePineNotesStore as StoreLike,
    player,
    calls,
    epoch: () => (epochModule.walletEpoch as { current: () => number }).current(),
    /** A recovery-key change, as the notes service counts it. */
    advanceEpoch: () => (epochModule.walletEpoch as { advance: () => void }).advance(),
    database: databaseModule.PineDatabase as Record<string, unknown>,
    downloads: downloadsModule,
    readers,
    parser: loaded[8],
    /** The key the notes store files an episode's ad times under. */
    noteKey: archivePlayback.noteKeyForEpisode as (episode: unknown, podcast: unknown) => string,
    intentMark: storeModule.getPlayIntentMark as () => unknown,
    /** A note's or link's tap on a library episode: true when its play landed. */
    playFromTap: (id: string, startMs?: number) =>
      (notesModule.playLibraryEpisodeAt as (id: string, startMs: number | undefined, mark: unknown) => Promise<boolean>)(
        id, startMs, (storeModule.getPlayIntentMark as () => unknown)()),
    noActionSince: storeModule.noListenerActionSince as (mark: unknown) => boolean,
  };
}

const KEY_HEX = 'f'.repeat(64);

function episodeFixture(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    podcastId: 'show',
    guid: `guid-${id}`,
    title: id,
    description: '',
    pubDate: 1,
    durationMs: 3_600_000,
    positionMs: 0,
    mediaUrl: `https://cdn.example.com/${id}.mp3`,
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: 1,
    isPlayed: false,
    isStarred: false,
    downloadStatus: 'none',
    downloadProgress: 0,
    chapters: [],
    bookmarks: [],
    addedAt: 1,
    ...over,
  };
}

function podcastFixture(id: string): Record<string, unknown> {
  return {
    id,
    feedUrl: `https://feeds.example.com/${id}.xml`,
    title: id,
    author: '',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    lastRefreshedAt: 0,
    subscribedAt: 0,
    updatedAt: 1,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('background task entry', () => {
  for (const os of ['android', 'ios']) {
    it(`loads the task before Router only on Android (${os}) and prefers the registered executor`, async () => {
      const { main } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      assert.equal(main, 'index.js');
      const calls: string[] = [];
      let task!: () => Promise<string>;
      const [, background] = loadInOrder([path.join('..', main), 'engine/refresh/backgroundTask.ts'], {
        'react-native': { Platform: { OS: os } },
        'expo-task-manager': {
          isTaskDefined: () => false,
          defineTask: (name: string, run: typeof task) => {
            calls.push(name);
            task = run;
          },
        },
        'expo-background-task': { BackgroundTaskResult: { Success: 'success' } },
        get 'expo-router/entry'() {
          calls.push('router');
          return {};
        },
      });
      const early = ['PINE_BACKGROUND_FEED_REFRESH', 'router'];
      assert.deepEqual(calls, os === 'android' ? early : early.reverse());
      const register = background.setBackgroundRefreshExecutor as (fn: () => Promise<void>) => void;
      register(async () => { calls.push('executor'); });
      assert.equal(await task(), 'success');
      assert.equal(calls.at(-1), 'executor');
    });
  }
});

describe('Listed feeds reach the screens (ADR-047, review: Carbon F5)', () => {
  it('bumps listedFeedsEpoch when the listed set changes, and offers the refresh the app shell calls', () => {
    const [storeModule, listedModule] = loadInOrder([STORE, 'engine/discovery/listedFeeds.ts']);
    const store = storeModule.usePineStore as StoreLike;
    const setListed = listedModule.setListedFeedAddresses as (addresses: string[]) => void;
    assert.equal(store.getState().listedFeedsEpoch, 0);
    setListed(['https://rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn']);
    assert.equal(store.getState().listedFeedsEpoch, 1);
    setListed(['https://rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn']);
    assert.equal(store.getState().listedFeedsEpoch, 1, 'the same set is no change');
    assert.equal(typeof store.getState().refreshFeedListings, 'function');
    setListed([]);
  });
});

describe('Both stores start in either import order', () => {
  for (const entries of [[NOTES, STORE], [STORE, NOTES]]) {
    it(`starts with ${path.basename(entries[0])} loaded first`, () => {
      const { store, notes } = storesFrom(entries);
      assert.equal(typeof store.getState().playEpisode, 'function');
      assert.equal(typeof notes.getState().initializeNotes, 'function');
    });
  }

  it('clears archive progress when a recovery key is disconnected or replaced, not when one appears', () => {
    const { store, notes } = storesFrom([NOTES, STORE]);
    let clears = 0;
    store.setState({
      clearArchiveProgress: async () => {
        clears += 1;
      },
    });
    const setKey = (creditKey: string | null) =>
      notes.setState({ wallet: { ...(notes.getState().wallet as object), creditKey } });
    setKey('pine_first');
    assert.equal(clears, 0);
    setKey('pine_second');
    assert.equal(clears, 1);
    setKey(null);
    assert.equal(clears, 2);
  });

  it('tells saved archive progress the wallet at every key change, also when a key appears', () => {
    const { store, notes } = storesFrom([NOTES, STORE]);
    const wallets: (string | null)[] = [];
    store.setState({
      clearArchiveProgress: async () => {},
      setArchiveProgressWallet: (creditKey: string | null) => wallets.push(creditKey),
    });
    const setKey = (creditKey: string | null) =>
      notes.setState({ wallet: { ...(notes.getState().wallet as object), creditKey } });
    // Both reads failed at launch: the key appears from null, and its wallet is still told.
    setKey('pine_second');
    setKey('pine_third');
    setKey(null);
    assert.deepEqual(wallets, ['pine_second', 'pine_third', null]);
  });

  it('tells saved archive progress every key a new Archive list shows', () => {
    const { store, notes } = storesFrom([NOTES, STORE]);
    const lists: string[][] = [];
    store.setState({ archiveListChanged: (keys: readonly string[]) => lists.push([...keys]) });
    const row = (episodeKey: string) => ({ episodeKey, bytes: 1, archivedAtMs: 1, monthlyCostMicros: 1, isShared: false, status: 'active' });
    notes.setState({ archivedEpisodes: [row('k1'), row('k2')] });
    notes.setState({ wallet: { ...(notes.getState().wallet as object), creditKey: 'pine_first' } });
    notes.setState({ archivedEpisodes: [] });
    assert.deepEqual(lists, [['k1', 'k2']]);
  });
});

describe("A device backup's recovery key", () => {
  it('goes in use only through the notes service, which saves it first', async () => {
    const [cloudBackup, storeModule, notesModule] = loadInOrder(['engine/storage/cloudBackup.ts', STORE, NOTES]);
    const store = storeModule.usePineStore as StoreLike;
    const notes = notesModule.usePineNotesStore as StoreLike;
    const backupKey = `pine_${'b'.repeat(64)}`;
    cloudBackup.readCloudBackupSnapshot = async () => ({ notesCreditKey: backupKey, categories: {} });
    const asked: string[] = [];
    // This device could not save it: the store must not put it in use on its own.
    notes.setState({
      wallet: { ...(notes.getState().wallet as object), creditKey: null },
      adoptBackupCreditKey: async (key: string) => {
        asked.push(key);
        return 'not_saved';
      },
    });
    await (store.getState().restoreFromCloudBackupSnapshot as () => Promise<unknown>)().catch(() => {});
    assert.deepEqual(asked, [backupKey]);
    assert.equal((notes.getState().wallet as Record<string, unknown>).creditKey, null);
  });

  it('stays in the backup file while it could not be put in use, until a restore adopts it', async () => {
    const [cloudBackup, storeModule, notesModule] = loadInOrder(['engine/storage/cloudBackup.ts', STORE, NOTES]);
    const store = storeModule.usePineStore as StoreLike;
    const notes = notesModule.usePineNotesStore as StoreLike;
    const backupKey = `pine_${'b'.repeat(64)}`;
    cloudBackup.readCloudBackupSnapshot = async () => ({ notesCreditKey: backupKey, categories: {} });
    const written: unknown[] = [];
    cloudBackup.writeCloudBackupSnapshot = async (params: { notesCreditKey?: string | null }) => {
      written.push(params.notesCreditKey);
      return { backedUpAt: 1, sizeBytes: 1, written: true };
    };
    const setKey = (creditKey: string | null) =>
      notes.setState({ wallet: { ...(notes.getState().wallet as object), creditKey } });
    // A new device: no key. The first restore cannot save B; the second can.
    let saves = false;
    notes.setState({
      initialized: true,
      adoptBackupCreditKey: async (key: string) => {
        if (!saves) return 'not_saved';
        setKey(key);
        return 'verified';
      },
    });
    setKey(null);
    const restore = () => (store.getState().restoreFromCloudBackupSnapshot as () => Promise<unknown>)().catch(() => {});
    const backUp = () => (store.getState().runCloudBackupNow as () => Promise<unknown>)();
    await restore();
    await backUp();
    assert.equal(written.at(-1), backupKey);
    saves = true;
    await restore();
    await backUp();
    assert.equal((notes.getState().wallet as Record<string, unknown>).creditKey, backupKey);
    assert.equal(written.at(-1), backupKey);
    // The listener removes it: the backup no longer holds a key.
    setKey(null);
    await backUp();
    assert.equal(written.at(-1), null);
  });

  it('waits for Notes to load, then compares with the key it found, and keeps the key if loading failed', async () => {
    const backupKey = `pine_${'b'.repeat(64)}`;
    const storedKey = `pine_${'a'.repeat(64)}`;
    const origFetch = globalThis.fetch;
    // The stored key has credit: the backup's key may not replace it.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ balanceMicros: 5_000_000, balanceUsd: 5 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    try {
      for (const loads of ['stored key', 'no key', 'fails'] as const) {
        const [cloudBackup, storeModule, notesModule] = loadInOrder(['engine/storage/cloudBackup.ts', STORE, NOTES]);
        const store = storeModule.usePineStore as StoreLike;
        const notes = notesModule.usePineNotesStore as StoreLike;
        cloudBackup.readCloudBackupSnapshot = async () => ({ notesCreditKey: backupKey, categories: {} });
        const written: unknown[] = [];
        cloudBackup.writeCloudBackupSnapshot = async (params: { notesCreditKey?: string | null }) => {
          written.push(params.notesCreditKey);
          return { backedUpAt: 1, sizeBytes: 1, written: true };
        };
        let finishLoading: () => void = () => {};
        const adoptedWhileLoaded: boolean[] = [];
        notes.setState({
          initialized: false,
          initializeNotes: async () => {
            await new Promise<void>((resolve) => (finishLoading = resolve));
            if (loads === 'fails') return;
            notes.setState({
              initialized: true,
              wallet: { ...(notes.getState().wallet as object), creditKey: loads === 'stored key' ? storedKey : null },
            });
          },
          adoptBackupCreditKey: async () => {
            adoptedWhileLoaded.push(notes.getState().initialized as boolean);
            return 'unverified';
          },
        });
        const restore = (store.getState().restoreFromCloudBackupSnapshot as () => Promise<unknown>)().catch(() => {});
        await flush();
        assert.deepEqual(adoptedWhileLoaded, [], loads);
        finishLoading();
        await restore;
        await (store.getState().runCloudBackupNow as () => Promise<unknown>)();
        const wallet = notes.getState().wallet as Record<string, unknown>;
        if (loads === 'stored key') {
          // The key found by loading has credit: kept, and the backup's key is not tried.
          assert.deepEqual([adoptedWhileLoaded, wallet.creditKey, written.at(-1)], [[], storedKey, storedKey]);
        } else if (loads === 'no key') {
          assert.deepEqual(adoptedWhileLoaded, [true]);
        } else {
          // Nothing adopted over an unread wallet; backups keep the backup's key.
          assert.deepEqual([adoptedWhileLoaded, written.at(-1)], [[], backupKey]);
        }
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('keeps a verified backup key whose save failed over the zero-balance key in use', async () => {
    const [cloudBackup, storeModule, notesModule] = loadInOrder(['engine/storage/cloudBackup.ts', STORE, NOTES]);
    const store = storeModule.usePineStore as StoreLike;
    const notes = notesModule.usePineNotesStore as StoreLike;
    const keyA = `pine_${'a'.repeat(64)}`;
    const backupKey = `pine_${'b'.repeat(64)}`;
    const keyC = `pine_${'c'.repeat(64)}`;
    cloudBackup.readCloudBackupSnapshot = async () => ({ notesCreditKey: backupKey, categories: {} });
    const written: unknown[] = [];
    cloudBackup.writeCloudBackupSnapshot = async (params: { notesCreditKey?: string | null }) => {
      written.push(params.notesCreditKey);
      return { backedUpAt: 1, sizeBytes: 1, written: true };
    };
    const setKey = (creditKey: string | null) =>
      notes.setState({ wallet: { ...(notes.getState().wallet as object), creditKey } });
    const origFetch = globalThis.fetch;
    // The key in use has a live balance of 0: the backup's key is to replace it.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ balanceMicros: 0, balanceUsd: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    try {
      let saves = false;
      notes.setState({
        initialized: true,
        adoptBackupCreditKey: async (key: string) => {
          if (!saves) return 'not_saved';
          setKey(key);
          return 'verified';
        },
      });
      setKey(keyA);
      const restore = () => (store.getState().restoreFromCloudBackupSnapshot as () => Promise<unknown>)().catch(() => {});
      const backUp = () => (store.getState().runCloudBackupNow as () => Promise<unknown>)();
      // B verified, but its save failed: A stays in use, and backups hold B, not A.
      await restore();
      assert.equal((notes.getState().wallet as Record<string, unknown>).creditKey, keyA);
      await backUp();
      assert.equal(written.at(-1), backupKey);
      // The listener restores C by hand: the backup follows the wallet now.
      setKey(keyC);
      await backUp();
      assert.equal(written.at(-1), keyC);
      // A later restore with a working save adopts B (C has no credit either).
      saves = true;
      await restore();
      await backUp();
      assert.deepEqual([(notes.getState().wallet as Record<string, unknown>).creditKey, written.at(-1)], [backupKey, backupKey]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('is not kept when the listener removed the key in use while it was checked', async () => {
    const [cloudBackup, storeModule, notesModule] = loadInOrder(['engine/storage/cloudBackup.ts', STORE, NOTES]);
    const store = storeModule.usePineStore as StoreLike;
    const notes = notesModule.usePineNotesStore as StoreLike;
    const backupKey = `pine_${'b'.repeat(64)}`;
    cloudBackup.readCloudBackupSnapshot = async () => ({ notesCreditKey: backupKey, categories: {} });
    const written: unknown[] = [];
    cloudBackup.writeCloudBackupSnapshot = async (params: { notesCreditKey?: string | null }) => {
      written.push(params.notesCreditKey);
      return { backedUpAt: 1, sizeBytes: 1, written: true };
    };
    const setKey = (creditKey: string | null) =>
      notes.setState({ wallet: { ...(notes.getState().wallet as object), creditKey } });
    const origFetch = globalThis.fetch;
    // Key A is in use with a live balance of 0, so the backup's key may replace it.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ balanceMicros: 0, balanceUsd: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    try {
      const outcomes: string[] = [];
      notes.setState({
        initialized: true,
        // While B is checked, the listener removes A; then B's check fails offline.
        adoptBackupCreditKey: async () => {
          setKey(null);
          outcomes.push('superseded');
          return 'superseded';
        },
      });
      setKey(`pine_${'a'.repeat(64)}`);
      await (store.getState().restoreFromCloudBackupSnapshot as () => Promise<unknown>)().catch(() => {});
      await (store.getState().runCloudBackupNow as () => Promise<unknown>)();
      assert.deepEqual(outcomes, ['superseded']);
      assert.equal(written.at(-1), null);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('A recovery key change stops archive plays in flight', () => {
  it("never starts a stream whose link arrives after the key was replaced", async () => {
    const { store, notes } = storesFrom([NOTES, STORE]);
    const setKey = (creditKey: string | null) =>
      notes.setState({ wallet: { ...(notes.getState().wallet as object), creditKey } });
    setKey('pine_first');
    let answer: (link: unknown) => void = () => {};
    notes.setState({ getArchivedMediaUrl: () => new Promise((resolve) => (answer = resolve)) });
    let loads = 0;
    store.setState({
      playEpisode: async () => {
        loads += 1;
      },
    });
    const episodeKey = 'e'.repeat(64);
    const playArchived = store.getState().playArchivedEpisode as (item: unknown) => Promise<void>;
    const play = playArchived({
      episodeKey,
      bytes: 1,
      archivedAtMs: 1,
      monthlyCostMicros: 1,
      isShared: false,
      status: 'active',
    });
    setKey('pine_second');
    answer({ kind: 'ok', url: 'https://archive.example.com/old-key?sig=1' });
    await play;
    const episodes = store.getState().episodes as { id: string }[];
    assert.equal(loads, 0);
    assert.equal(episodes.some((e) => e.id === `archive:${episodeKey}`), false);
  });
});

describe('A refused archive play says why, and only for the newest play', () => {
  const loaded = (generation: number) => ({ generation, effectiveRate: 1, superseded: false, playingLocal: false });

  /** A runtime refusing every archive link for payment, with an unpaid restored copy. */
  function refusingRuntime(current: string | null, isPlaying: boolean) {
    const runtime = playbackRuntime();
    const { store, notes, epoch } = runtime;
    store.setState({
      episodes: [episodeFixture('current'), episodeFixture('restored', { guid: `archived-copy:${KEY_HEX}` })],
      playback: { ...(store.getState().playback as object), currentEpisodeId: current, isPlaying },
    });
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'payment_due', epoch: epoch() }) });
    const playEpisode = store.getState().playEpisode as (id: string) => Promise<void>;
    return { ...runtime, playRestored: () => playEpisode('restored') };
  }

  for (const [label, current] of [['an episode not loaded', 'current'], ['no episode', null]] as const) {
    it(`shows the credits state for an unpaid restored copy over ${label}`, async () => {
      const { store, calls, playRestored } = refusingRuntime(current, false);
      await assert.rejects(playRestored(), { name: 'ArchivePaymentDueError' });
      const playback = store.getState().playback as Record<string, unknown>;
      assert.equal(playback.playbackError, ARCHIVE_PAYMENT_DUE_MESSAGE);
      assert.equal(playback.isPlaying, false);
      // No status of the old item replaces the message.
      assert.ok(calls.includes('stopAndClear'));
    });
  }

  it('leaves another paused, loaded episode as it was when a new play is refused, and still throws', async () => {
    const { store, notes, player, calls, epoch } = playbackRuntime();
    store.setState({ episodes: [episodeFixture('current'), episodeFixture('restored', { guid: `archived-copy:${KEY_HEX}` })] });
    const state = () => store.getState();
    const loads: string[] = [];
    player.loadAndPlay = async (params: { episode: { id: string } }) => {
      loads.push(params.episode.id);
      return loaded(1);
    };
    await (state().playEpisode as (id: string) => Promise<void>)('current');
    player.getGeneration = () => 1;
    player.getActiveEpisodeId = () => 'current';
    // Paused on its video variant, near the end.
    (state().pausePlayback as () => void)();
    store.setState({ playback: { ...(state().playback as object), activeMediaType: 'video' } });
    const before = { ...(state().playback as Record<string, unknown>) };
    calls.length = 0;
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'payment_due', epoch: epoch() }) });
    await assert.rejects((state().playEpisode as (id: string) => Promise<void>)('restored'), {
      name: 'ArchivePaymentDueError',
    });
    const playback = state().playback as Record<string, unknown>;
    assert.deepEqual(
      [playback.currentEpisodeId, playback.activeMediaType, playback.playbackError ?? null],
      [before.currentEpisodeId, 'video', before.playbackError ?? null]
    );
    assert.ok(!calls.includes('stopAndClear'));
    // Its generation stands: Play resumes the loaded player instead of loading again.
    await (state().togglePlayPause as () => Promise<void>)();
    assert.deepEqual([loads, calls.includes('play')], [['current'], true]);
  });

  it('leaves another playing episode playing when a new play is refused, and still throws', async () => {
    const { store, notes, player, calls, epoch } = playbackRuntime();
    store.setState({ episodes: [episodeFixture('current'), episodeFixture('restored', { guid: `archived-copy:${KEY_HEX}` })] });
    const state = () => store.getState();
    player.loadAndPlay = async () => loaded(1);
    await (state().playEpisode as (id: string) => Promise<void>)('current');
    calls.length = 0;
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'payment_due', epoch: epoch() }) });
    await assert.rejects((state().playEpisode as (id: string) => Promise<void>)('restored'), {
      name: 'ArchivePaymentDueError',
    });
    const playback = state().playback as Record<string, unknown>;
    assert.deepEqual([playback.currentEpisodeId, playback.isPlaying], ['current', true]);
    assert.notEqual(playback.playbackError, ARCHIVE_PAYMENT_DUE_MESSAGE);
    assert.deepEqual(calls, []);
  });

  it('stops a loaded restored copy whose own retry is refused, saving its place first', async () => {
    const { store, notes, player, calls, epoch } = playbackRuntime();
    store.setState({ episodes: [episodeFixture('restored', { guid: `archived-copy:${KEY_HEX}` })] });
    const state = () => store.getState();
    const loads: string[] = [];
    player.loadAndPlay = async (params: { episode: { id: string } }) => {
      loads.push(params.episode.id);
      return loaded(loads.length);
    };
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'ok', url: 'https://store.example.com/r', epoch: epoch() }) });
    await (state().playEpisode as (id: string) => Promise<void>)('restored');
    player.onStatusCallback?.({
      generation: 1,
      episodeId: 'restored',
      mediaType: 'audio',
      positionMs: 120_000,
      durationMs: 3_600_000,
      isPlaying: true,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: false,
      effectivePlaybackRate: 1,
      error: null,
    });
    (state().pausePlayback as () => void)();
    calls.length = 0;
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'payment_due', epoch: epoch() }) });
    await assert.rejects((state().playEpisode as (id: string) => Promise<void>)('restored'), {
      name: 'ArchivePaymentDueError',
    });
    const playback = state().playback as Record<string, unknown>;
    assert.deepEqual([playback.currentEpisodeId, playback.playbackError], ['restored', ARCHIVE_PAYMENT_DUE_MESSAGE]);
    assert.ok(calls.includes('stopAndClear'));
    const saved = (state().episodes as Record<string, unknown>[]).find((e) => e.id === 'restored');
    assert.equal(saved?.positionMs, 120_000);
    // The player was cleared: the next Play loads the episode again.
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'ok', url: 'https://store.example.com/r', epoch: epoch() }) });
    await (state().togglePlayPause as () => Promise<void>)();
    assert.deepEqual(loads, ['restored', 'restored']);
  });

  it("keeps a played stream's held end, and its player, through a refused play and a later switch", async () => {
    const { store, notes, player, epoch } = playbackRuntime();
    const stream = episodeFixture(`archive:${'a'.repeat(64)}`, { podcastId: 'archive-playback', guid: 'a'.repeat(64) });
    const restored = episodeFixture('restored', { guid: `archived-copy:${KEY_HEX}` });
    const next = episodeFixture('next');
    store.setState({ episodes: [stream, restored, next] });
    const state = () => store.getState();
    player.loadAndPlay = async () => loaded(1);
    await (state().playEpisode as (id: string) => Promise<void>)(stream.id as string);
    // At 1:40 the listener marks it played, then pauses: saved at its end (60:00).
    player.onStatusCallback?.({
      generation: 1,
      episodeId: stream.id,
      mediaType: 'audio',
      positionMs: 100_000,
      durationMs: 3_600_000,
      isPlaying: true,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: false,
      effectivePlaybackRate: 1,
      error: null,
    });
    await (state().setEpisodePlayed as (id: string, played: boolean) => Promise<void>)(stream.id as string, true);
    (state().pausePlayback as () => void)();
    // An unpaid restored copy is refused, then another episode plays.
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'payment_due', epoch: epoch() }) });
    await assert.rejects((state().playEpisode as (id: string) => Promise<void>)('restored'));
    assert.equal((state().playback as Record<string, unknown>).currentEpisodeId, stream.id);
    player.loadAndPlay = async () => loaded(2);
    await (state().playEpisode as (id: string) => Promise<void>)('next');
    const saved = (state().episodes as Record<string, unknown>[]).find((e) => e.id === stream.id);
    assert.deepEqual([saved?.positionMs, saved?.isPlayed], [3_600_000, true]);
  });

  /** An archive stream played at `positionMs`, then marked played: its end (60:00) is held. */
  async function heldStreamAt(positionMs: number, others: string[]) {
    const runtime = playbackRuntime();
    const { store, player } = runtime;
    const stream = episodeFixture(`archive:${'a'.repeat(64)}`, { podcastId: 'archive-playback', guid: 'a'.repeat(64) });
    store.setState({ episodes: [stream, ...others.map((id) => episodeFixture(id))] });
    const state = () => store.getState();
    player.loadAndPlay = async () => loaded(1);
    await (state().playEpisode as (id: string) => Promise<void>)(stream.id as string);
    const report = (at: number) =>
      player.onStatusCallback?.({
        generation: 1,
        episodeId: stream.id,
        mediaType: 'audio',
        positionMs: at,
        durationMs: 3_600_000,
        isPlaying: true,
        isBuffering: false,
        isLoaded: true,
        didJustFinish: false,
        effectivePlaybackRate: 1,
        error: null,
      });
    report(positionMs);
    await (state().setEpisodePlayed as (id: string, played: boolean) => Promise<void>)(stream.id as string, true);
    const saved = () => (state().episodes as Record<string, unknown>[]).find((e) => e.id === stream.id)?.positionMs;
    return { ...runtime, state, report, saved };
  }

  it('Mark Unplayed resets a live Archive stream with a held end', async () => {
    const { player, state, saved, calls } = await heldStreamAt(520_000, []);
    const id = (state().playback as { currentEpisodeId: string }).currentEpisodeId;
    player.getActiveEpisodeId = () => id;
    player.getGeneration = () => 1;
    player.seekToMs = async (ms: number) => { calls.push('seek ' + ms); return true; };
    await (state().setEpisodePlayed as (id: string, played: boolean) => Promise<void>)(id, false);
    assert.equal(saved(), 0);
    assert.equal(calls.at(-1), 'seek 0');
  });

  it("keeps a played stream's held end through a failed load and a later switch", async () => {
    const { notes, player, state, saved } = await heldStreamAt(520_000, ['broken', 'next']);
    (state().pausePlayback as () => void)();
    // Another episode cannot load: the player is cleared, and the stream's live 8:40 stays.
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'failed' }) });
    player.loadAndPlay = async () => {
      throw new Error('unreachable');
    };
    await assert.rejects((state().playEpisode as (id: string) => Promise<void>)('broken'), /unreachable/);
    player.loadAndPlay = async () => loaded(2);
    await (state().playEpisode as (id: string) => Promise<void>)('next');
    assert.equal(saved(), 3_600_000);
  });

  it('holds the end saved on this device when neither the player nor the stream knows the length', async () => {
    const { store, notes, player, epoch, database } = playbackRuntime();
    const key = 'a'.repeat(64);
    const streamId = `archive:${key}`;
    // An earlier session saved the hour; this session's copy of the stream knows no length.
    database.loadArchivePlaybackProgress = async () => ({
      wallet: null,
      entries: { [key]: { positionMs: 600_000, durationMs: 3_600_000, isPlayed: false, savedAt: 1 } },
    });
    database.saveArchivePlaybackProgress = async () => {};
    store.setState({ episodes: [episodeFixture(streamId, { podcastId: 'archive-playback', guid: key, durationMs: 0 })] });
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'ok', url: 'https://store.example.com/a', epoch: epoch() }) });
    player.loadAndPlay = async () => loaded(1);
    const item = { episodeKey: key, bytes: 1, archivedAtMs: 1, monthlyCostMicros: 1, isShared: false, status: 'active' };
    await (store.getState().playArchivedEpisode as (it: unknown) => Promise<void>)(item);
    // At 14:35 the player still reports no length, and the listener marks it played.
    player.onStatusCallback?.({
      generation: 1,
      episodeId: streamId,
      mediaType: 'audio',
      positionMs: 875_000,
      durationMs: 0,
      isPlaying: true,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: false,
      effectivePlaybackRate: 1,
      error: null,
    });
    await (store.getState().setEpisodePlayed as (id: string, played: boolean) => Promise<void>)(streamId, true);
    (store.getState().pausePlayback as () => void)();
    const saved = (store.getState().episodes as Record<string, unknown>[]).find((e) => e.id === streamId);
    assert.deepEqual([saved?.positionMs, saved?.isPlayed], [3_600_000, true]);
  });

  it('saves the length a status reports after Mark Played, also after the link expires', async () => {
    const { store, notes, player } = playbackRuntime();
    const key = 'a'.repeat(64);
    const streamId = `archive:${key}`;
    const stream = episodeFixture(streamId, { podcastId: 'archive-playback', guid: key, durationMs: 0 });
    store.setState({ episodes: [stream, episodeFixture('next')] });
    const state = () => store.getState();
    player.loadAndPlay = async () => loaded(1);
    await (state().playEpisode as (id: string) => Promise<void>)(streamId);
    const report = (positionMs: number, durationMs: number, error: string | null = null) =>
      player.onStatusCallback?.({
        generation: 1,
        episodeId: streamId,
        mediaType: 'audio',
        positionMs,
        durationMs,
        isPlaying: error === null,
        isBuffering: false,
        isLoaded: error === null,
        didJustFinish: false,
        effectivePlaybackRate: 1,
        error,
      });
    // Marked played at 15:00 while no length is known; the next status knows the hour.
    report(900_000, 0);
    await (state().setEpisodePlayed as (id: string, played: boolean) => Promise<void>)(streamId, true);
    report(900_500, 3_600_000);
    // A status without a length, then the link expires (its error status reports none either),
    // and no new link comes.
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'failed' }) });
    report(901_000, 0);
    report(0, 0, 'expired');
    await flush();
    player.loadAndPlay = async () => loaded(2);
    await (state().playEpisode as (id: string) => Promise<void>)('next');
    const saved = (state().episodes as Record<string, unknown>[]).find((e) => e.id === streamId);
    assert.deepEqual([saved?.positionMs, saved?.isPlayed], [3_600_000, true]);
  });

  it('ends a held end at a lock-screen scrub forward, and saves the new place at once', async () => {
    const { report, saved } = await heldStreamAt(100_000, []);
    assert.equal(saved(), 3_600_000);
    // Played on a little: still held. Then scrubbed to 33:20 from the lock screen.
    report(101_000);
    assert.equal(saved(), 3_600_000);
    report(2_000_000);
    assert.equal(saved(), 2_000_000);
  });

  it("leaves a newer play alone when an older link request is refused late", async () => {
    const { store, notes, player, calls, epoch } = playbackRuntime();
    const streamOf = (key: string) =>
      episodeFixture(`archive:${key}`, { podcastId: 'archive-playback', guid: key, durationMs: 0 });
    const first = streamOf('a'.repeat(64));
    const second = streamOf('b'.repeat(64));
    store.setState({ episodes: [first, second] });
    const playEpisode = store.getState().playEpisode as (id: string) => Promise<void>;
    player.loadAndPlay = async () => loaded(1);
    await playEpisode(first.id as string);
    assert.equal((store.getState().playback as Record<string, unknown>).currentEpisodeId, first.id);

    // The first stream's link expired: the store asks for a fresh one.
    let answer: (link: unknown) => void = () => {};
    notes.setState({ getArchivedMediaUrl: () => new Promise((resolve) => (answer = resolve)) });
    player.onStatusCallback?.({
      generation: 1,
      episodeId: first.id,
      mediaType: 'audio',
      positionMs: 0,
      durationMs: 0,
      isPlaying: false,
      isBuffering: false,
      isLoaded: false,
      didJustFinish: false,
      effectivePlaybackRate: 1,
      error: 'expired',
    });

    // The listener plays another stream; its load is still on its way (generation 1 stays).
    let finishLoad: (result: unknown) => void = () => {};
    player.loadAndPlay = () => new Promise((resolve) => (finishLoad = resolve));
    const secondPlay = playEpisode(second.id as string);
    await flush();
    const before = calls.length;
    answer({ kind: 'payment_due', epoch: epoch() });
    await flush();
    assert.deepEqual(calls.slice(before), []);
    assert.notEqual((store.getState().playback as Record<string, unknown>).playbackError, ARCHIVE_PAYMENT_DUE_MESSAGE);

    finishLoad(loaded(2));
    await secondPlay;
    const playback = store.getState().playback as Record<string, unknown>;
    assert.deepEqual([playback.currentEpisodeId, playback.isPlaying], [second.id, true]);
  });
});

describe('Merge review fixes in the running store (M1 to M6)', () => {
  const HOUR = 3_600_000;
  const STREAM_KEY = 'a'.repeat(64);
  const STREAM_ID = `archive:${STREAM_KEY}`;
  const RESTORED_GUID = `archived-copy:${KEY_HEX}`;
  const loadedAt = (generation: number) => ({
    generation,
    effectiveRate: 1,
    superseded: false,
    playingLocal: false,
  });
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await flush();
  };
  const statusOf = (episodeId: string, positionMs: number, over: Record<string, unknown> = {}) => ({
    generation: 1,
    episodeId,
    mediaType: 'audio',
    positionMs,
    durationMs: HOUR,
    isPlaying: true,
    isBuffering: false,
    isLoaded: true,
    didJustFinish: false,
    effectivePlaybackRate: 1,
    error: null,
    ...over,
  });
  const streamFixture = () =>
    episodeFixture(STREAM_ID, { podcastId: 'archive-playback', guid: STREAM_KEY });

  /** Wi-Fi Only checks that pass; the `waiting`th one waits until it is opened. */
  function wifiGate(downloads: Record<string, unknown>, waiting: number) {
    let calls = 0;
    let open: () => void = () => {};
    let arrive: () => void = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    downloads.canStreamOnCurrentNetwork = async () => {
      calls += 1;
      if (calls === waiting) {
        arrive();
        await opened;
      }
      return { allowed: true };
    };
    return { reached, open };
  }

  type ProgressMap = { entries: Record<string, { positionMs: number }> };
  type Call<A extends unknown[]> = (...args: A) => Promise<void>;

  /** A runtime whose Archive progress reads nothing and records every write. */
  function recordingRuntime() {
    const runtime = playbackRuntime();
    const writes: ProgressMap['entries'][] = [];
    runtime.database.loadArchivePlaybackProgress = async () => ({ wallet: null, entries: {} });
    runtime.database.saveArchivePlaybackProgress = async (map: ProgressMap) => {
      writes.push(map.entries);
    };
    const state = () => runtime.store.getState();
    const action = <A extends unknown[]>(name: string) => state()[name] as Call<A>;
    const playEpisode = (id: string, options?: Record<string, unknown>) =>
      action<[string, Record<string, unknown>?]>('playEpisode')(id, options);
    const episodes = () => state().episodes as Record<string, unknown>[];
    const saved = (id: string) => episodes().find((e) => e.id === id);
    /** Every Archive link request answers with this link, in the wallet of now. */
    const linkIs = (url: string) =>
      runtime.notes.setState({
        getArchivedMediaUrl: async () => ({ kind: 'ok', url, epoch: runtime.epoch() }),
      });
    return { ...runtime, writes, state, action, playEpisode, saved, linkIs };
  }

  describe('Mark Unplayed on the current episode', () => {
    it('bulk resets a pending start above threshold even when the row is still at zero', async () => {
      const r = recordingRuntime();
      r.store.setState({ episodes: [episodeFixture('A')] });
      r.database.updateEpisodeUserStatesBatch = async () => {};
      r.player.loadAndPlay = async () => loadedAt(1);
      await r.playEpisode('A', { startPositionMs: HOUR - 60_000 });
      r.player.getGeneration = () => 1;
      r.player.getActiveEpisodeId = () => 'A';
      r.player.seekToMs = async (ms: number) => { r.calls.push('seek ' + ms); return true; };
      assert.equal(r.saved('A')?.positionMs, 0);
      await r.action<[string[], boolean]>('batchMarkEpisodesPlayed')(['A'], false);
      assert.ok(r.calls.includes('seek 0'));
    });

    it('landing at the saved point on a shorter copy is not new listening', async () => {
      const r = recordingRuntime();
      r.store.setState({ episodes: [episodeFixture('A', { durationMs: 110_000, positionMs: 96_000 })] });
      r.player.loadAndPlay = async () => loadedAt(1);
      await r.playEpisode('A');
      const tick = (at: number, isPlaying = true) =>
        r.player.onStatusCallback?.(statusOf('A', at, { durationMs: 100_000, isPlaying }));
      tick(96_100, false);
      tick(95_950);
      tick(96_000);
      assert.equal(r.saved('A')?.isPlayed, false);
      tick(96_500);
      assert.equal(r.saved('A')?.isPlayed, true);
    });

    for (const [kind, at, length, kept] of [
      ['single', 600_000, 4_000_000, true],
      ['single', 3_420_000, HOUR, false], // exactly 95%
      ['single', 3_500_000, HOUR, false],
      ['single', 600_000, 0, true],
      ['batch', 600_000, 4_000_000, true],
      ['all', 600_000, HOUR, true],
      ['batch', 3_420_000, HOUR, false],
      // The check box never remembers the current episode (ADR-052): a cold one starts over.
      ['cold', 600_000, HOUR, false],
      ['coldBatch', 600_000, HOUR, false],
      ['outro', 3_200_000, HOUR, false],
      ['finished', 600_000, HOUR, false],
      ['margin', 3_419_800, HOUR, false],
      ['sync', 3_059_800, HOUR, false],
    ] as const) {
      it(`${kind} at ${at} of ${length}`, async () => {
        const r = recordingRuntime();
        const ep = episodeFixture('A', { durationMs: length ? HOUR : 0 });
        const settings = r.state().settings as { gpodder: object };
        r.store.setState({ episodes: [ep], podcasts: [podcastFixture('show')], settings: {
          ...settings, defaultSkipOutroSeconds: kind === 'outro' ? 450 : 0,
          gpodder: { ...settings.gpodder, enabled: kind === 'sync' || kind === 'batch' || kind === 'single' },
        } });
        r.database.enqueueSyncAction = async () => {};
        let written: unknown[] = [];
        r.database.updateEpisodePlaybackPosition = async (...args: unknown[]) => { written = args.slice(1, 4); };
        r.database.updateEpisodeUserStatesBatch = async ([row]: typeof ep[]) => {
          written = [row.positionMs, row.durationMs, row.isPlayed];
        };
        if (kind === 'cold' || kind === 'coldBatch') {
          r.store.setState({ playback: { ...r.state().playback as object, currentEpisodeId: 'A', positionMs: at, durationMs: length } });
        } else {
          r.player.loadAndPlay = async () => loadedAt(1);
          await r.playEpisode('A');
          r.player.getGeneration = () => 1;
          r.player.getActiveEpisodeId = () => 'A';
          // Pause inside the outro so a completion hold cannot mask the window check.
          r.player.onStatusCallback?.(statusOf('A', at, { durationMs: length, isPlaying: kind !== 'outro' }));
        }
        const mark = r.action<[string, boolean, object?]>('setEpisodePlayed');
        if (kind === 'finished') {
          await mark('A', true, { trigger: 'finished' });
        } else await mark('A', true, { fromCheckBox: true }); // as the check box marks
        const before = r.state().playback;
        r.calls.length = 0;
        r.player.seekToMs = async (ms: number) => { r.calls.push('seek ' + ms); return true; };
        if (kind === 'batch' || kind === 'coldBatch') {
          await r.action<[string[], boolean]>('batchMarkEpisodesPlayed')(['A'], false);
        } else if (kind === 'all') {
          await r.action<[string, boolean]>('markAllEpisodesPlayed')('show', false);
        } else await mark('A', false, { fromCheckBox: true });
        assert.deepEqual(r.calls, kept ? [] : ['seek 0']);
        if (kept) assert.equal(r.state().playback, before);
        assert.deepEqual(written, [kept ? at : 0, length, false]);
        assert.deepEqual([r.saved('A')?.positionMs, r.saved('A')?.durationMs, r.saved('A')?.isPlayed], written);
        const outbox = () => r.state().syncActions as { action: string; position?: number }[];
        if (kept && (kind === 'batch' || kind === 'single')) {
          assert.deepEqual(outbox().slice(-2).map(a => [a.action, a.position]), [['new', undefined], ['play', 600]]);
        }
        if (kind === 'sync') {
          await r.action<[]>('togglePlayPause')();
          assert.equal(outbox().at(-1)?.position, 0);
        }
      });
    }
  });

  describe('Mark Played then Unplayed of an episode not in the player (B2)', () => {
    /** A plays (its own show); B is half played and C untouched, in "show". gPodder is on. */
    async function besidePlayer(bAt = 600_000, over: Record<string, unknown> = {}) {
      const r = recordingRuntime();
      const settings = r.state().settings as { gpodder: object };
      r.store.setState({
        episodes: [
          episodeFixture('A', { podcastId: 'other' }),
          episodeFixture('B', { positionMs: bAt }),
          episodeFixture('C'),
        ],
        podcasts: [podcastFixture('show'), podcastFixture('other')],
        settings: { ...settings, gpodder: { ...settings.gpodder, enabled: true }, ...over },
      });
      r.database.enqueueSyncAction = async () => {};
      r.database.updateEpisodeUserStatesBatch = async () => {};
      r.database.updateEpisodePlaybackPosition = async () => {};
      r.player.loadAndPlay = async () => loadedAt(1);
      await r.playEpisode('A');
      r.player.getGeneration = () => 1;
      r.player.getActiveEpisodeId = () => 'A';
      r.player.seekToMs = async (ms: number) => { r.calls.push('seek ' + ms); return true; };
      r.calls.length = 0;
      const placeOf = (id: string) => [r.saved(id)?.positionMs, r.saved(id)?.isPlayed];
      const actionsOf = (id: string) =>
        (r.state().syncActions as { action: string; episodeUrl: string; position?: number }[])
          .filter((a) => a.episodeUrl.endsWith(`/${id}.mp3`))
          .map((a) => [a.action, a.position]);
      const setPlayed = r.action<[string, boolean, object?]>('setEpisodePlayed');
      const toggle = r.action<[string]>('toggleEpisodePlayed');
      return { ...r, placeOf, actionsOf, setPlayed, toggle };
    }

    it('the check box twice keeps the place, and gPodder hears new, then play at it', async () => {
      const r = await besidePlayer();
      await r.toggle('B');
      assert.deepEqual(r.placeOf('B'), [HOUR, true]);
      await r.toggle('B');
      assert.deepEqual(r.placeOf('B'), [600_000, false]);
      assert.deepEqual(r.actionsOf('B').slice(-2), [['new', undefined], ['play', 600]]);
      // The player and the episode in it never moved.
      assert.deepEqual(r.calls, []);
      assert.equal((r.state().playback as { currentEpisodeId: string }).currentEpisodeId, 'A');
      // The place is given back once: a second Mark Unplayed starts it over.
      await r.setPlayed('B', false);
      assert.deepEqual(r.placeOf('B'), [0, false]);
    });

    it('starts over near the end, inside Skip Outro, at an unknown length, or after a restart', async () => {
      const nearEnd = await besidePlayer(3_500_000);
      await nearEnd.toggle('B');
      await nearEnd.toggle('B');
      assert.deepEqual(nearEnd.placeOf('B'), [0, false]);
      assert.deepEqual(nearEnd.actionsOf('B').at(-1), ['new', undefined]);

      const outro = await besidePlayer(3_200_000, { defaultSkipOutroSeconds: 450 });
      await outro.toggle('B');
      await outro.toggle('B');
      assert.deepEqual(outro.placeOf('B'), [0, false]);

      // No length known: a gPodder peer would judge the place against its own (round 1, Astra F6).
      const unknown = await besidePlayer();
      unknown.store.setState({
        episodes: (unknown.state().episodes as Record<string, unknown>[]).map((ep) =>
          ep.id === 'B' ? { ...ep, durationMs: 0 } : ep
        ),
      });
      await unknown.toggle('B');
      await unknown.toggle('B');
      assert.deepEqual(unknown.placeOf('B'), [0, false]);

      // A restart forgets the place (roadmap, known limitations): the saved row is all there is.
      const restarted = await besidePlayer(HOUR);
      restarted.store.setState({
        episodes: (restarted.state().episodes as Record<string, unknown>[]).map((ep) =>
          ep.id === 'B' ? { ...ep, isPlayed: true, playedAt: 1 } : ep
        ),
      });
      await restarted.toggle('B');
      assert.deepEqual(restarted.placeOf('B'), [0, false]);
    });

    it('only the check box gives a place back: bulk edits, other marks and Archive restores start over', async () => {
      const bulk = await besidePlayer();
      await bulk.toggle('B');
      await bulk.action<[string, boolean]>('markAllEpisodesPlayed')('show', false);
      assert.deepEqual(bulk.placeOf('B'), [0, false]);
      assert.deepEqual(bulk.actionsOf('B').at(-1), ['new', undefined]);

      // A bulk Mark Played remembers nothing either, and ends a place the check box took.
      const bulkPlayed = await besidePlayer();
      await bulkPlayed.action<[string[], boolean]>('batchMarkEpisodesPlayed')(['B'], true);
      await bulkPlayed.toggle('B');
      assert.deepEqual(bulkPlayed.placeOf('B'), [0, false]);
      const bulkOver = await besidePlayer();
      await bulkOver.toggle('B');
      await bulkOver.action<[string[], boolean]>('batchMarkEpisodesPlayed')(['B', 'C'], true);
      await bulkOver.toggle('B');
      assert.deepEqual(bulkOver.placeOf('B'), [0, false]);

      // A Mark Unplayed not from the check box (as an Archive restore makes) ends the place.
      const direct = await besidePlayer();
      await direct.toggle('B');
      const played = direct.saved('B');
      await direct.setPlayed('B', false);
      assert.deepEqual(direct.placeOf('B'), [0, false]);
      direct.store.setState({
        episodes: (direct.state().episodes as Record<string, unknown>[]).map((ep) => (ep.id === 'B' ? { ...played } : ep)),
      });
      await direct.toggle('B');
      assert.deepEqual(direct.placeOf('B'), [0, false]);
    });

    it('a new play of it forgets the place', async () => {
      const r = await besidePlayer();
      await r.toggle('B');
      r.player.loadAndPlay = async () => loadedAt(2);
      await r.playEpisode('B');
      r.player.loadAndPlay = async () => loadedAt(3);
      await r.playEpisode('A');
      await r.toggle('B');
      assert.deepEqual(r.placeOf('B'), [0, false]);
    });

    it('the episode in the player is never remembered: once it left the player it starts over', async () => {
      const r = await besidePlayer();
      // Its row holds an older place than the player: neither may come back.
      r.store.setState({
        episodes: (r.state().episodes as Record<string, unknown>[]).map((ep) =>
          ep.id === 'A' ? { ...ep, positionMs: 300_000 } : ep
        ),
      });
      r.player.onStatusCallback?.(statusOf('A', 600_000));
      await r.toggle('A');
      r.player.onStatusCallback?.(statusOf('A', 660_000));
      r.player.loadAndPlay = async () => loadedAt(2);
      await r.playEpisode('B');
      assert.equal((r.state().playback as { currentEpisodeId: string }).currentEpisodeId, 'B');
      await r.toggle('A');
      assert.deepEqual(r.placeOf('A'), [0, false]);
    });

    it('a swipe Delete remembers no place, and its Undo keeps one the check box took', async () => {
      // The playing episode's row lags the player: no stale place may come back (round 1).
      const playing = await besidePlayer();
      playing.store.setState({
        episodes: (playing.state().episodes as Record<string, unknown>[]).map((ep) =>
          ep.id === 'A' ? { ...ep, positionMs: 300_000 } : ep
        ),
      });
      playing.player.onStatusCallback?.(statusOf('A', 330_000));
      await playing.action<[string]>('dismissEpisode')('A');
      await playing.toggle('A');
      assert.deepEqual(playing.placeOf('A'), [0, false]);

      // The swipe of an episode already played changes nothing, so the place stays (round 1, DeepSeek F2).
      const undone = await besidePlayer();
      await undone.toggle('B');
      await undone.action<[string]>('dismissEpisode')('B');
      await undone.action<[]>('undoDismissEpisode')();
      assert.deepEqual(undone.placeOf('B'), [HOUR, true]);
      await undone.toggle('B');
      assert.deepEqual(undone.placeOf('B'), [600_000, false]);
    });

    it('every sync, restore or Pear merge that changes an episode forgets its place', () => {
      const storeSrc = fs.readFileSync(path.join(ROOT, 'src/store/usePineStore.ts'), 'utf8');
      const synced = storeSrc.slice(storeSrc.indexOf('const commitSyncedEpisodeStates = async'));
      assert.match(synced.slice(0, 400), /markedPlaces\.forgetAll\(changed\.map\(\(e\) => e\.id\)\);/);
      // Bulk edits keep main's rules and only forget; the confirmation is main's text again.
      const bulk = storeSrc.slice(storeSrc.indexOf('batchMarkEpisodesPlayed: async'));
      assert.match(bulk.slice(0, 300), /markedPlaces\.forgetAll\(episodeIds\);/);
      assert.doesNotMatch(storeSrc, /markOvertaken|keepsMarkedPlace|takeMarkedPlaces/);
    });
  });

  describe('Confirmed playback marks a back-catalogue episode touched once per generation', () => {
    const DAY = 86_400_000;
    const SUBSCRIBED_AT = 1_700_000_000_000;

    function backlogRuntime() {
      const r = recordingRuntime();
      const touchedWrites: [string, number][] = [];
      r.database.markEpisodeListenerTouched = async (id: string, at: number) => {
        touchedWrites.push([id, at]);
      };
      const show = { ...podcastFixture('show'), subscribedAt: SUBSCRIBED_AT };
      const newest = episodeFixture('newest', {
        pubDate: SUBSCRIBED_AT - DAY,
        addedAt: SUBSCRIBED_AT,
        downloadStatus: 'not_downloaded',
        updatedAt: 0,
      });
      const older = episodeFixture('older', {
        pubDate: SUBSCRIBED_AT - 2 * DAY,
        addedAt: SUBSCRIBED_AT,
        downloadStatus: 'not_downloaded',
        updatedAt: 0,
      });
      const played = episodeFixture('played', {
        pubDate: SUBSCRIBED_AT - 3 * DAY,
        addedAt: SUBSCRIBED_AT,
        downloadStatus: 'not_downloaded',
        isPlayed: true,
        updatedAt: 0,
      });
      const alreadyTouched = episodeFixture('touched', {
        pubDate: SUBSCRIBED_AT - 4 * DAY,
        addedAt: SUBSCRIBED_AT,
        downloadStatus: 'not_downloaded',
        updatedAt: 0,
        listenerTouchedAt: SUBSCRIBED_AT + 123,
      });
      r.store.setState({
        podcasts: [show],
        episodes: [newest, older, played, alreadyTouched],
        syncActions: [],
      });
      const backlog = () =>
        buildBacklogIndex(
          r.state().podcasts as Podcast[],
          r.state().episodes as Episode[]
        );
      return { ...r, show, older, touchedWrites, backlog };
    }

    it('(a) leaves the episode untouched when a load rejects or errors before playback advances', async () => {
      const r = backlogRuntime();
      r.player.loadAndPlay = async () => {
        throw new Error('offline');
      };
      await assert.rejects(r.playEpisode('older'), /offline/);
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      assert.deepEqual(r.touchedWrites, []);

      // Resolved load that times out / errors before any loaded advancing playing status.
      r.player.loadAndPlay = async () => loadedAt(1);
      await r.playEpisode('older');
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      r.player.onStatusCallback?.(
        statusOf('older', 0, { generation: 1, isLoaded: false, isPlaying: false, error: 'Stream timed out' })
      );
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      assert.equal(isBacklogEpisode(r.saved('older') as unknown as Episode, r.backlog()), true);
      assert.deepEqual(r.touchedWrites, []);
    });

    it('(b) leaves the episode untouched when paused mid-flight before advancing', async () => {
      const r = backlogRuntime();
      r.player.loadAndPlay = async () => ({ ...loadedAt(1), paused: true });
      await r.playEpisode('older');
      // Even an initial playing echo at position 0 before pause lands must not touch.
      r.player.onStatusCallback?.(statusOf('older', 0, { generation: 1, isLoaded: true, isPlaying: true }));
      r.player.onStatusCallback?.(statusOf('older', 0, { generation: 1, isLoaded: true, isPlaying: false }));
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      assert.equal(isBacklogEpisode(r.saved('older') as unknown as Episode, r.backlog()), true);
      assert.deepEqual(r.touchedWrites, []);
    });

    it('(c) touches exactly once on the first loaded, playing, advancing status and keeps played/touched rows unchanged', async () => {
      const r = backlogRuntime();
      r.player.loadAndPlay = async () => loadedAt(1);
      await r.playEpisode('older');
      // Request commit alone does not touch; unloaded, buffering, and position-0 ticks do not touch.
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      r.player.onStatusCallback?.(statusOf('older', 0, { generation: 1, isLoaded: false, isPlaying: true, isBuffering: true }));
      r.player.onStatusCallback?.(statusOf('older', 250, { generation: 1, isLoaded: true, isPlaying: true, isBuffering: true }));
      r.player.onStatusCallback?.(statusOf('older', 0, { generation: 1, isLoaded: true, isPlaying: true, isBuffering: false }));
      assert.deepEqual(r.touchedWrites, []);

      // First confirmed advancing tick marks it touched once without changing updatedAt/positionMs/sync.
      r.player.onStatusCallback?.(statusOf('older', 500, { generation: 1, isLoaded: true, isPlaying: true, isBuffering: false }));
      const during = r.saved('older') as unknown as Episode;
      assert.ok((during.listenerTouchedAt ?? 0) > 0);
      assert.equal(during.updatedAt, 0, 'sync revision stays untouched');
      assert.equal(during.positionMs, 0, 'live position is not altered');
      assert.equal(during.isPlayed, false);
      assert.equal(isBacklogEpisode(during, r.backlog()), false);
      assert.equal(countsAsUnplayed(during, r.backlog()), true);
      assert.deepEqual(r.state().syncActions, []);
      assert.deepEqual(r.touchedWrites, [['older', during.listenerTouchedAt!]]);

      // Later playing ticks do not write again or change listenerTouchedAt.
      r.player.onStatusCallback?.(statusOf('older', 5_000, { generation: 1 }));
      r.player.onStatusCallback?.(statusOf('older', 15_000, { generation: 1 }));
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, during.listenerTouchedAt);
      assert.equal(r.touchedWrites.length, 1);

      // Played and already-touched episodes stay unchanged even on confirmed playing status.
      r.player.loadAndPlay = async () => loadedAt(2);
      await r.playEpisode('played');
      r.player.onStatusCallback?.(statusOf('played', 1_000, { generation: 2 }));
      assert.equal((r.saved('played') as unknown as Episode).listenerTouchedAt, undefined);
      assert.equal((r.saved('played') as unknown as Episode).isPlayed, true);

      r.player.loadAndPlay = async () => loadedAt(3);
      await r.playEpisode('touched');
      r.player.onStatusCallback?.(statusOf('touched', 1_000, { generation: 3 }));
      assert.equal((r.saved('touched') as unknown as Episode).listenerTouchedAt, SUBSCRIBED_AT + 123);
      assert.equal(r.touchedWrites.length, 1);
    });

    it('(d) external resume of a paused-at-load episode touches on its first confirmed status even after an unloaded playing status', async () => {
      const r = backlogRuntime();
      r.player.loadAndPlay = async () => ({ ...loadedAt(1), paused: true });
      await r.playEpisode('older');
      assert.equal((r.state().playback as Record<string, unknown>).isPlaying, false);

      // Native video/audio external resume emits an unloaded playing status first, setting playback.isPlaying = true.
      r.player.onStatusCallback?.(
        statusOf('older', 0, { generation: 1, mediaType: 'video', isLoaded: false, isPlaying: true, isBuffering: true })
      );
      assert.equal((r.state().playback as Record<string, unknown>).isPlaying, true);
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      assert.deepEqual(r.touchedWrites, []);

      // Once loaded, the first loaded status sets the observed baseline and the next advancing status touches once.
      r.player.onStatusCallback?.(
        statusOf('older', 500, { generation: 1, mediaType: 'video', isLoaded: true, isPlaying: true, isBuffering: false })
      );
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      r.player.onStatusCallback?.(
        statusOf('older', 1_000, { generation: 1, mediaType: 'video', isLoaded: true, isPlaying: true, isBuffering: false })
      );
      const touched = r.saved('older') as unknown as Episode;
      assert.ok((touched.listenerTouchedAt ?? 0) > 0);
      assert.equal(countsAsUnplayed(touched, r.backlog()), true);
      assert.equal(r.touchedWrites.length, 1);
    });

    it('(e) Archive recovery that autoplays a paused library episode touches on its first confirmed status', async () => {
      const r = backlogRuntime();
      const key = r.noteKey(r.older, r.show);
      r.notes.setState({ archivedEpisodes: [{ episodeKey: key, status: 'active' }] });
      r.linkIs('https://archive.example.com/older.mp3');

      let loads = 0;
      r.player.loadAndPlay = async () => {
        loads += 1;
        return loads === 1 ? { ...loadedAt(1), paused: true } : loadedAt(2);
      };
      await r.playEpisode('older');
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);

      // Dead publisher URL emits error -> Archive recovery autoplays generation 2.
      r.player.onStatusCallback?.(
        statusOf('older', 0, { generation: 1, isLoaded: false, isPlaying: false, error: 'HTTP 404' })
      );
      await settle();
      assert.equal(loads, 2);
      assert.equal((r.state().playback as Record<string, unknown>).isPlaying, true);
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);

      // Observed loaded baseline on generation 2 followed by advancing playback marks it touched once.
      r.player.onStatusCallback?.(statusOf('older', 0, { generation: 2, isLoaded: true, isPlaying: true, isBuffering: false }));
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      r.player.onStatusCallback?.(statusOf('older', 1_000, { generation: 2, isLoaded: true, isPlaying: true, isBuffering: false }));
      const recovered = r.saved('older') as unknown as Episode;
      assert.ok((recovered.listenerTouchedAt ?? 0) > 0);
      assert.equal(countsAsUnplayed(recovered, r.backlog()), true);
      assert.equal(r.touchedWrites.length, 1);
    });

    it('(f) badge race: an older permission-awaiting badge request never overwrites a newer clear to 0 (Astra F5)', async () => {
      let releasePermission!: (perms: { granted: boolean }) => void;
      const badgeWrites: number[] = [];
      const mockNotifications = {
        setNotificationHandler: () => {},
        getPermissionsAsync: () =>
          new Promise<{ granted: boolean }>((resolve) => {
            releasePermission = resolve;
          }),
        setBadgeCountAsync: async (n: number) => {
          badgeWrites.push(n);
        },
      };
      const [bg, storeMod] = loadInOrder(
        ['engine/refresh/backgroundTask.ts', STORE, NOTES],
        {
          'expo-notifications': mockNotifications,
          'react-native': { Platform: { OS: 'ios' }, AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) } },
        }
      );
      const store = storeMod.usePineStore as StoreLike;
      const show = { ...podcastFixture('show'), subscribedAt: SUBSCRIBED_AT };
      const ep = episodeFixture('ep', {
        pubDate: SUBSCRIBED_AT - DAY,
        addedAt: SUBSCRIBED_AT,
        downloadStatus: 'not_downloaded',
        updatedAt: 0,
      });
      store.setState({
        podcasts: [show],
        episodes: [ep],
        settings: { ...(store.getState().settings as object), showTabBadges: true },
      });
      const refreshBadge = store.getState().refreshAppIconBadge as () => void;

      // Request 1 asks for badge 1 and suspends on getPermissionsAsync().
      refreshBadge();
      await flush();
      assert.deepEqual(badgeWrites, []);

      // Episode becomes played -> Request 2 clears badge to 0 right away.
      store.setState({ episodes: [{ ...ep, isPlayed: true }] });
      refreshBadge();
      await settle();
      assert.deepEqual(badgeWrites, [0]);

      // Request 1's permission resolves late -> must NOT overwrite 0 with 1.
      releasePermission({ granted: true });
      await settle();
      assert.deepEqual(badgeWrites, [0]);
      // Direct setAppBadgeCount call still works after the race.
      await (bg.setAppBadgeCount as (n: number) => Promise<void>)(0);
      assert.deepEqual(badgeWrites, [0, 0]);
    });

    it('(f2) syncAppIconBadge coalesces bursts, flushes immediately on handleAppBackground, and skips backlog work when showTabBadges is off (Item 12)', async () => {
      const badgeWrites: number[] = [];
      const mockNotifications = {
        getPermissionsAsync: async () => ({ granted: true }),
        setBadgeCountAsync: async (n: number) => {
          badgeWrites.push(n);
        },
      };
      const [, storeMod] = loadInOrder(
        ['engine/refresh/backgroundTask.ts', STORE, NOTES],
        {
          'expo-notifications': mockNotifications,
          'react-native': {
            Platform: { OS: 'ios' },
            AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
          },
        }
      );
      const store = storeMod.usePineStore as StoreLike;
      const show = { ...podcastFixture('show'), subscribedAt: SUBSCRIBED_AT };
      const ep1 = episodeFixture('ep1', {
        pubDate: SUBSCRIBED_AT - DAY,
        addedAt: SUBSCRIBED_AT,
        downloadStatus: 'not_downloaded',
        updatedAt: 0,
      });
      const ep2 = episodeFixture('ep2', {
        pubDate: SUBSCRIBED_AT - DAY + 1000,
        addedAt: SUBSCRIBED_AT,
        downloadStatus: 'not_downloaded',
        updatedAt: 0,
      });
      store.setState({
        podcasts: [show],
        episodes: [ep1, ep2],
        settings: { ...(store.getState().settings as object), showTabBadges: true },
      });

      const toggleStar = store.getState().toggleEpisodeStarred as (id: string) => Promise<void>;
      const handleBackground = store.getState().handleAppBackground as () => void;

      // Rapid star toggles coalesce instead of firing synchronous badge writes on each tap
      await toggleStar('ep1');
      await toggleStar('ep2');
      await flush();
      assert.deepEqual(badgeWrites, []);

      // Background exit flushes immediately (cancelling the coalesced timer) with the latest count
      handleBackground();
      await settle();
      assert.deepEqual(badgeWrites, [2]);

      // Turning badges off writes 0 immediately
      const updateSettings = store.getState().updateGlobalSettings as (p: Record<string, unknown>) => Promise<void>;
      await updateSettings({ showTabBadges: false });
      await settle();
      assert.deepEqual(badgeWrites, [2, 0]);
    });

    it('(g) inline YouTube touches only on visible main-video playing reports, never on ads, covered starts, or synthetic seeks (Astra F4, Carbon F1)', async () => {
      const [inlineMod, storeMod, databaseMod] = loadInOrder([
        'engine/playback/inlineYoutube.ts',
        STORE,
        'engine/storage/database.ts',
        NOTES,
      ]);
      const inlineYoutube = inlineMod as typeof import('../playback/inlineYoutube');
      const store = storeMod.usePineStore as StoreLike;
      const database = databaseMod.PineDatabase as Record<string, unknown>;
      const touchedWrites: [string, number][] = [];
      database.markEpisodeListenerTouched = async (id: string, at: number) => {
        touchedWrites.push([id, at]);
      };

      const show = { ...podcastFixture('show'), subscribedAt: SUBSCRIBED_AT };
      const newest = episodeFixture('newest', {
        pubDate: SUBSCRIBED_AT - DAY,
        addedAt: SUBSCRIBED_AT,
        downloadStatus: 'not_downloaded',
        updatedAt: 0,
      });
      const older = episodeFixture('older', {
        pubDate: SUBSCRIBED_AT - 2 * DAY,
        addedAt: SUBSCRIBED_AT,
        downloadStatus: 'not_downloaded',
        updatedAt: 0,
      });
      store.setState({
        podcasts: [show],
        episodes: [newest, older],
        playback: {
          ...(store.getState().playback as object),
          currentEpisodeId: 'older',
          isPlaying: false,
          positionMs: 0,
        },
      });

      const showPos = store.getState().showInlineVideoPosition as (id: string, ms: number) => void;
      const savedOlder = () =>
        (store.getState().episodes as Episode[]).find((e) => e.id === 'older')!;
      const backlog = () =>
        buildBacklogIndex(
          store.getState().podcasts as Podcast[],
          store.getState().episodes as Episode[]
        );

      let clock = 10_000;
      const session = inlineYoutube.createInlineVideoSession({
        pauseAudio: () => {},
        returnToAudio: async () => {},
        showAudioPosition: (id, sec) => showPos(id, sec * 1000),
        openExternally: async () => {},
        showHud: () => {},
        now: () => clock,
        schedule: () => () => {},
        onChange: () => {},
      });
      session.attach({ play: () => {}, pause: () => {}, seekTo: () => {} });
      const MAIN_VID = 'dQw4w9WgXcQ';
      session.start({
        episodeId: 'older',
        podcastId: 'show',
        source: { kind: 'youtube', url: `https://youtu.be/${MAIN_VID}`, youtubeVideoId: MAIN_VID },
        timing: { chapterOffsets: [], nudgeSec: 0, savesShowOffset: false },
        audioPositionSec: 0,
      });

      try {
        // 1. Pre-roll ad playing + synthetic seek at 0 must NOT touch (Astra F4, Carbon F1).
        session.handle({ type: 'state', state: inlineYoutube.YT_STATE.PLAYING, time: 3, vid: 'prerollAdId' });
        assert.equal(inlineYoutube.currentInlineTransport()?.isPlaying(), true);
        assert.equal(inlineYoutube.currentInlineTransport()?.isMainPlaying(), false);
        inlineYoutube.currentInlineTransport()?.seekToAudioMs(0);
        assert.equal(savedOlder().listenerTouchedAt, undefined);
        assert.deepEqual(touchedWrites, []);

        // 2. Covered main-video PLAYING report is refused and must NOT touch (Carbon F1).
        session.setVisibility('covered');
        session.handle({ type: 'state', state: inlineYoutube.YT_STATE.PLAYING, time: 0, vid: MAIN_VID });
        assert.equal(inlineYoutube.currentInlineTransport()?.isMainPlaying(), false);
        assert.equal(savedOlder().listenerTouchedAt, undefined);
        assert.deepEqual(touchedWrites, []);

        // 3. Visible main-video PAUSED report must NOT touch.
        session.setVisibility('visible');
        session.handle({ type: 'state', state: inlineYoutube.YT_STATE.PAUSED, time: 0, vid: MAIN_VID });
        assert.equal(savedOlder().listenerTouchedAt, undefined);
        assert.deepEqual(touchedWrites, []);

        // 4. Visible main-video PLAYING report at 0 s touches once immediately.
        clock += 500;
        session.handle({ type: 'state', state: inlineYoutube.YT_STATE.PLAYING, time: 0, vid: MAIN_VID });
        const firstTouch = savedOlder().listenerTouchedAt;
        assert.ok((firstTouch ?? 0) > 0);
        assert.equal(savedOlder().updatedAt, 0);
        assert.equal(countsAsUnplayed(savedOlder(), backlog()), true);
        assert.equal(isBacklogEpisode(savedOlder(), backlog()), false);
        assert.deepEqual(touchedWrites, [['older', firstTouch!]]);

        // 5. Repeated visible playing reports in the same session do not touch again.
        clock += 500;
        session.handle({ type: 'time', state: inlineYoutube.YT_STATE.PLAYING, time: 1, vid: MAIN_VID });
        session.handle({ type: 'time', state: inlineYoutube.YT_STATE.PLAYING, time: 2, vid: MAIN_VID });
        assert.equal(savedOlder().listenerTouchedAt, firstTouch);
        assert.equal(touchedWrites.length, 1);
      } finally {
        session.abandon();
      }
    });

    it('(h) forward keyframe snaps and paused native seeks establish baseline without false confirmation (Astra F2)', async () => {
      // Forward keyframe snap on start: requested 900_000, lands at 903_000, stalls & times out -> untouched.
      const r1 = backlogRuntime();
      r1.player.loadAndPlay = async () => loadedAt(1);
      await r1.playEpisode('older', { startPositionMs: 900_000 });
      r1.player.onStatusCallback?.(statusOf('older', 903_000, { generation: 1, mediaType: 'video', isLoaded: true, isPlaying: true }));
      assert.equal((r1.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      r1.player.onStatusCallback?.(statusOf('older', 903_000, { generation: 1, mediaType: 'video', isLoaded: false, isPlaying: false, error: 'timeout' }));
      assert.equal((r1.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      assert.deepEqual(r1.touchedWrites, []);

      // Next load lands at 903_000 then advances to 903_500 -> touches once.
      r1.player.loadAndPlay = async () => loadedAt(2);
      await r1.playEpisode('older', { startPositionMs: 900_000 });
      r1.player.onStatusCallback?.(statusOf('older', 903_000, { generation: 2, mediaType: 'video', isLoaded: true, isPlaying: true }));
      assert.equal((r1.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      r1.player.onStatusCallback?.(statusOf('older', 903_500, { generation: 2, mediaType: 'video', isLoaded: true, isPlaying: true }));
      assert.ok(((r1.saved('older') as unknown as Episode).listenerTouchedAt ?? 0) > 0);
      assert.equal(r1.touchedWrites.length, 1);

      // Paused native forward seek followed by Play at the unchanged seek position does not confirm until movement.
      const r2 = backlogRuntime();
      r2.player.loadAndPlay = async () => ({ ...loadedAt(1), paused: true });
      await r2.playEpisode('older');
      r2.player.onStatusCallback?.(statusOf('older', 0, { generation: 1, isLoaded: true, isPlaying: false }));
      r2.player.onStatusCallback?.(statusOf('older', 60_000, { generation: 1, isLoaded: true, isPlaying: false }));
      r2.player.onStatusCallback?.(statusOf('older', 60_000, { generation: 1, isLoaded: true, isPlaying: true }));
      assert.equal((r2.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      assert.deepEqual(r2.touchedWrites, []);

      r2.player.onStatusCallback?.(statusOf('older', 60_500, { generation: 1, isLoaded: true, isPlaying: true }));
      assert.ok(((r2.saved('older') as unknown as Episode).listenerTouchedAt ?? 0) > 0);
      assert.equal(r2.touchedWrites.length, 1);
    });

    it('(i) iOS metadata-start feed video touches once when controller confirms sustained video start (Astra F3)', async () => {
      const r = backlogRuntime();
      let videoStarted = false;
      r.player.hasConfirmedVideoStart = (gen: number) => gen === 1 && videoStarted;
      r.player.loadAndPlay = async () => loadedAt(1);
      await r.playEpisode('older');

      // While iOS metadata-start still reports buffering/unloaded and FeedVideoStart.started is false: no touch.
      r.player.onStatusCallback?.(
        statusOf('older', 1_000, { generation: 1, mediaType: 'video', isLoaded: false, isPlaying: true, isBuffering: true })
      );
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      assert.deepEqual(r.touchedWrites, []);

      // Guard check: even with videoStarted true, an error or non-playing status must not touch.
      videoStarted = true;
      r.player.onStatusCallback?.(
        statusOf('older', 2_500, { generation: 1, mediaType: 'video', isLoaded: false, isPlaying: false, isBuffering: true })
      );
      assert.equal((r.saved('older') as unknown as Episode).listenerTouchedAt, undefined);

      // Playing status with sustained video start confirmed touches once, even while unloaded/buffering.
      r.player.onStatusCallback?.(
        statusOf('older', 3_000, { generation: 1, mediaType: 'video', isLoaded: false, isPlaying: true, isBuffering: true })
      );
      const touched = r.saved('older') as unknown as Episode;
      assert.ok((touched.listenerTouchedAt ?? 0) > 0);
      assert.equal(countsAsUnplayed(touched, r.backlog()), true);
      assert.equal(r.touchedWrites.length, 1);

      // Subsequent ticks do not touch again.
      r.player.onStatusCallback?.(
        statusOf('older', 6_000, { generation: 1, mediaType: 'video', isLoaded: false, isPlaying: true, isBuffering: true })
      );
      assert.equal(r.touchedWrites.length, 1);
    });

    it('(j) Smart Skip seek clears the touch baseline synchronously before the seek promise resolves (Neon F1, Carbon F2, Astra F2)', async () => {
      const setup = async () => {
        const r = backlogRuntime();
        const key = r.noteKey(r.older, r.show);
        r.store.setState({
          settings: { ...(r.state().settings as object), smartSkipMode: 'auto' },
        });
        r.notes.setState({
          initialized: true,
          ensureAdTimestampsForEpisode: async () => [],
          adSegmentsByKey: {
            [key]: [{ startSec: 0, endSec: 45, sponsor: 'Acme', confidence: 0.95, source: 'ai' }],
          },
          adDurationSecByKey: { [key]: 3600 },
        });
        const seeks: number[] = [];
        let resolveSeek!: (accepted: boolean) => void;
        r.player.seekToMs = (ms: number) => {
          seeks.push(ms);
          return new Promise<boolean>((resolve) => {
            resolveSeek = resolve;
          });
        };
        r.player.loadAndPlay = async () => loadedAt(1);
        await r.playEpisode('older');
        return { r, seeks, finishSeek: (accepted: boolean) => resolveSeek(accepted) };
      };

      // Case 1: Smart Skip seeks 0 -> 45 s; a queued pre-seek tick and the 45 s landing status
      // arrive before the seek promise resolves -> no touch; late resolve preserves the 45 s
      // baseline, and later movement past 45 s touches once.
      const { r: r1, seeks: seeks1, finishSeek: finishSeek1 } = await setup();
      r1.player.onStatusCallback?.(statusOf('older', 0, { generation: 1 }));
      assert.deepEqual(seeks1, [45_000]);
      assert.equal((r1.saved('older') as unknown as Episode).listenerTouchedAt, undefined);

      // Queued pre-seek tick while the app seek is in flight does not touch or re-latch 0.
      r1.player.onStatusCallback?.(statusOf('older', 500, { generation: 1 }));
      assert.equal((r1.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      assert.deepEqual(r1.touchedWrites, []);

      // Playing status at 45 s lands BEFORE seekToMs resolves -> sets new baseline, does NOT touch.
      r1.player.onStatusCallback?.(statusOf('older', 45_000, { generation: 1 }));
      assert.equal((r1.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      assert.deepEqual(r1.touchedWrites, []);

      // Late seek promise resolution must not wipe the landed 45 s baseline.
      finishSeek1(true);
      await flush();
      assert.equal((r1.saved('older') as unknown as Episode).listenerTouchedAt, undefined);

      // Subsequent playback past 45 s confirms and touches once.
      r1.player.onStatusCallback?.(statusOf('older', 45_500, { generation: 1 }));
      const touched = r1.saved('older') as unknown as Episode;
      assert.ok((touched.listenerTouchedAt ?? 0) > 0);
      assert.equal(touched.updatedAt, 0);
      assert.equal(countsAsUnplayed(touched, r1.backlog()), true);
      assert.equal(r1.touchedWrites.length, 1);

      // Case 2: If the stream fails right after the 45 s landing (before resolving or advancing),
      // the episode stays untouched.
      const { r: r2, seeks: seeks2, finishSeek: finishSeek2 } = await setup();
      r2.player.onStatusCallback?.(statusOf('older', 0, { generation: 1 }));
      assert.deepEqual(seeks2, [45_000]);
      r2.player.onStatusCallback?.(statusOf('older', 45_000, { generation: 1 }));
      r2.player.onStatusCallback?.(
        statusOf('older', 45_000, { generation: 1, isLoaded: false, isPlaying: false, error: 'Stream failed' })
      );
      finishSeek2(true);
      await flush();
      assert.equal((r2.saved('older') as unknown as Episode).listenerTouchedAt, undefined);
      assert.equal(isBacklogEpisode(r2.saved('older') as unknown as Episode, r2.backlog()), true);
      assert.deepEqual(r2.touchedWrites, []);
    });
  });

  async function feedVideoRuntime() {
    const r = recordingRuntime();
    const ep = episodeFixture('dual', {
      alternateMediaType: 'video', alternateMediaUrl: 'https://cdn.example.org/v.mp4',
      alternateMimeType: 'video/mp4',
    });
    r.store.setState({ episodes: [ep, episodeFixture('next')], podcasts: [podcastFixture('show')] });
    const loads: Record<string, unknown>[] = [];
    r.player.loadAndPlay = async (p: Record<string, unknown>) => {
      loads.push(p);
      return loadedAt(loads.length);
    };
    r.player.getGeneration = () => loads.length;
    r.player.getActiveEpisodeId = () => (loads.at(-1)?.episode as { id: string })?.id;
    await r.playEpisode('dual');
    r.player.onStatusCallback?.(statusOf('dual', 90_000));
    await r.action<[string]>('switchCurrentEpisodeMediaVariant')('dual');
    const fail = () => r.player.onStatusCallback?.(statusOf('dual', 90_000, {
      generation: 2, mediaType: 'video', isPlaying: false, isLoaded: false,
      error: 'Video is unavailable for streaming right now. Please try again.',
    }));
    const playback = () => r.state().playback as Record<string, unknown>;
    return { ...r, fail, playback, loads };
  }

  it('feed video refused policy leaves the opening request and all outgoing state intact', async () => {
    for (const reason of ['Wi-Fi only', 'Playable Downloads']) {
      const r = await feedVideoRuntime();
      r.calls.length = 0;
      let resolve!: () => void;
      let entered!: () => void;
      const waiting = new Promise<void>((done) => { entered = done; });
      const allow = new Promise<void>((done) => { resolve = done; });
      r.player.loadAndPlay = async () => { entered(); await allow; return loadedAt(3); };
      const pending = r.playEpisode('dual', { stillWanted: () => true });
      await waiting;
      const before = r.intentMark();
      r.store.setState({
        episodes: (r.state().episodes as Record<string, unknown>[]).map((ep) => ep.id === 'next' && reason === 'Playable Downloads'
          ? { ...ep, downloadStatus: 'downloading' } : ep),
        settings: { ...r.state().settings as object, playableDownloads: false },
        silentStreamCacheById: { dual: true },
        cancelDownload: () => r.calls.push('cancel'),
      });
      r.downloads.canStreamOnCurrentNetwork = async () => ({ allowed: false, reason: 'Wi-Fi only' });
      await assert.rejects(r.playEpisode('next'), new RegExp(reason));
      resolve();
      await pending;
      assert.deepEqual(r.intentMark(), before);
      assert.deepEqual(r.calls, []);
      assert.equal(r.playback().isPlaying, true);
    }
  });

  it('feed video Play reloads the displayed episode when the player is opening another', async () => {
    const r = await feedVideoRuntime();
    r.action<[]>('pausePlayback')();
    const load = r.player.loadAndPlay;
    let release!: () => void;
    let opening!: () => void;
    const waiting = new Promise<void>((done) => { opening = done; });
    const gate = new Promise<void>((done) => { release = done; });
    r.player.loadAndPlay = async () => {
      r.player.getGeneration = () => 3;
      r.player.getActiveEpisodeId = () => 'next';
      r.player.loadAndPlay = load;
      opening();
      await gate;
      return { ...loadedAt(3), superseded: true };
    };
    const other = r.playEpisode('next');
    await waiting;
    r.calls.length = 0;
    await r.action<[]>('togglePlayPause')();
    release();
    await other;
    assert.deepEqual(r.calls, []);
    assert.equal(r.loads.length, 3);
    assert.equal((r.loads[2].episode as { id: string }).id, 'dual');
    assert.equal(r.loads[2].overrideMediaType, 'video');
    assert.equal(r.loads[2].startPositionMs, 90_000);
  });

  it('feed video preserves the live position and clip on failed variant and retry loads', async () => {
    for (const switchVariant of [true, false]) {
      const r = await feedVideoRuntime();
      const load = r.player.loadAndPlay;
      r.player.onStatusCallback?.(statusOf('dual', 2_400_000, { generation: 2, mediaType: 'video' }));
      r.store.setState({ playback: { ...r.playback(), clipEndMs: 2_450_000 } });
      r.player.loadAndPlay = async () => { throw new Error('cannot open'); };
      await assert.rejects(switchVariant
        ? r.action<[string]>('switchCurrentEpisodeMediaVariant')('dual')
        : r.playEpisode('dual'), /cannot open/);
      assert.equal(r.saved('dual')?.positionMs, 2_400_000);
      r.player.loadAndPlay = load;
      await r.action<[]>('togglePlayPause')();
      assert.equal(r.loads.at(-1)?.startPositionMs, 2_400_000);
      assert.equal(r.playback().clipEndMs, 2_450_000);
    }
  });

  it('feed video scrubbing during buffering hands playback to the finished download', async () => {
    const r = recordingRuntime();
    const ep = episodeFixture('movie', { mediaType: 'video', mimeType: 'video/mp4',
      mediaUrl: 'https://cdn.example.org/movie.mp4' });
    r.store.setState({ episodes: [ep], podcasts: [podcastFixture('show')] });
    const loads: Record<string, unknown>[] = [];
    r.player.loadAndPlay = async (params: Record<string, unknown>) => {
      loads.push(params);
      return { ...loadedAt(loads.length), playingLocal: loads.length > 1 };
    };
    r.downloads.canDownloadOnCurrentNetwork = async () => ({ allowed: true });
    r.downloads.localFileExists = (uri?: string) => uri === 'file:///movie.mp4';
    r.downloads.downloadEpisodeMedia = async () => ({
      cancelled: false, localFileUri: 'file:///movie.mp4', fileSizeBytes: 10,
    });
    r.database.updateEpisodeDownloadState = async () => {};
    await r.playEpisode('movie');
    await r.action<[string]>('downloadEpisode')('movie');
    r.store.setState({ playback: { ...r.state().playback as object, isPlaying: false, isBuffering: true } });
    await r.action<[number]>('seekToMs')(55_000);
    assert.equal(loads.length, 2);
    assert.equal(loads[1].startPositionMs, 55_000);
    assert.equal(loads[1].autoPlay, true);
  });

  it('feed video Audio Only keeps playing when the video is buffering', async () => {
    const r = await feedVideoRuntime();
    r.store.setState({ playback: { ...r.playback(), isPlaying: false, isBuffering: true } });
    await r.action<[string]>('switchCurrentEpisodeMediaVariant')('dual');
    assert.equal(r.loads.at(-1)?.autoPlay, true);
    assert.equal(r.playback().isPlaying, true);
    assert.equal(r.playback().activeMediaType, 'audio');
  });

  it('feed video keeps a committed startup when the next selection is refused', async () => {
    const r = await feedVideoRuntime();
    let cancelled = 0;
    r.player.cancelVideoStartup = () => { cancelled++; };
    r.downloads.canStreamOnCurrentNetwork = async () => ({ allowed: false, reason: 'cellular' });
    await assert.rejects(r.playEpisode('next'), /cellular/);
    assert.equal(cancelled, 0);
    assert.equal(r.playback().currentEpisodeId, 'dual');
  });

  it('feed video commits a new selection paused when pause arrives at the network handoff', async () => {
    const r = await feedVideoRuntime();
    let allowed = false;
    r.player.loadAndPlay = async (params: { beforeStream: () => Promise<boolean> }) => {
      r.action<[]>('pausePlayback')();
      allowed = await params.beforeStream();
      return { ...loadedAt(3), superseded: !allowed, paused: true };
    };
    await r.playEpisode('next');
    assert.equal(allowed, true);
    assert.deepEqual([r.playback().currentEpisodeId, r.playback().isPlaying], ['next', false]);
    await settle();
  });

  it('feed video explicit Play never pauses a buffering audio episode', async () => {
    const r = recordingRuntime();
    r.store.setState({ episodes: [episodeFixture('audio')] });
    r.player.loadAndPlay = async () => loadedAt(1);
    await r.playEpisode('audio');
    r.player.getGeneration = () => 1;
    r.player.getActiveEpisodeId = () => 'audio';
    r.player.onStatusCallback?.(statusOf('audio', 1000, { isPlaying: false, isBuffering: true }));
    r.calls.length = 0;
    await r.action<[]>('resumeAtPosition')();
    assert.deepEqual(r.calls, ['play']);
  });

  /** The real store on the real controller; only expo-audio's native player is a fake. */
  async function slowStart(positionMs = 0, os: 'ios' | 'android' = 'ios') {
    const native: string[] = [];
    let send: (status: Record<string, unknown>) => void = () => {};
    const idle = { isLoaded: false, playing: false, isBuffering: true, currentTime: positionMs / 1000, duration: 3600,
      didJustFinish: false, playbackRate: 1, error: null };
    const nativePlayer = {
      currentStatus: { ...idle } as Record<string, unknown>,
      get isLoaded() { return nativePlayer.currentStatus.isLoaded; },
      get playing() { return nativePlayer.currentStatus.playing; },
      duration: 3600, currentTime: 0, volume: 1, playbackRate: 1,
      addListener: (event: string, listener: typeof send) => {
        if (event === 'playbackStatusUpdate') send = listener;
        return { remove() {} };
      },
      play: () => native.push('play'),
      pause: () => native.push('pause'),
      replace: () => native.push('replace'),
      seekTo: async () => {},
      setPlaybackRate() {}, setAudioSamplingEnabled() {}, setActiveForLockScreen() {}, clearLockScreenControls() {},
    };
    const r = playbackRuntime({
      'expo-audio': { createAudioPlayer: () => nativePlayer, setAudioModeAsync: async () => {} },
      'react-native': {
        Platform: { OS: os, select: (options: Record<string, unknown>) => options[os] },
        AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
        NativeModules: {}, Alert: { alert() {} }, Linking: {}, Share: {},
        PermissionsAndroid: { PERMISSIONS: {}, RESULTS: {}, check: async () => true },
      },
    });
    for (const recorded of ['play', 'pause', 'seekToMs', 'stopAndClear']) delete r.player[recorded];
    r.database.loadArchivePlaybackProgress = async () => ({ wallet: null, entries: {} });
    r.database.saveArchivePlaybackProgress = async () => {};
    r.store.setState({ episodes: [episodeFixture('audio', { positionMs })] });
    const call = (name: string, ...args: unknown[]) =>
      (r.store.getState()[name] as (...args: unknown[]) => Promise<void>)(...args);
    /** The native player changes to this state and says so. */
    const status = (over: Record<string, unknown>) => {
      nativePlayer.currentStatus = { ...idle, ...over };
      send(nativePlayer.currentStatus);
    };
    await call('playEpisode', 'audio');
    return { ...r, native, status, call, tap: () => call('togglePlayPause'),
      playback: () => r.store.getState().playback as Record<string, unknown> };
  }

  for (const [where, positionMs, nativeFlag] of [['the start', 0, true], ['a saved position', 600_000, false]] as const) {
    it(`a second tap on a slow start from ${where} loads once and keeps waiting for sound`, async () => {
      const { native, status, tap, playback } = await slowStart(positionMs);
      assert.equal(playback().awaitingSoundEpisodeId, 'audio');
      status({ isLoaded: true, isBuffering: nativeFlag }); // starts the seek to a saved position
      await settle();
      status({ isLoaded: true, isBuffering: nativeFlag });
      assert.deepEqual([playback().isPlaying, playback().isBuffering], [false, nativeFlag], 'as the player says');
      assert.equal(playback().awaitingSoundEpisodeId, 'audio');
      native.length = 0;
      await tap();
      assert.deepEqual(native, ['play'], 'no pause and no second replace');
      assert.equal(playback().awaitingSoundEpisodeId, 'audio');
    });
  }

  it('the sleep timer that pauses a silent wait ends it, and leaves the native flag alone', async () => {
    const { status, call, playback } = await slowStart();
    status({ isLoaded: true });
    call('setSleepTimer', { type: 'duration', endsAtMs: Date.now() - 1, durationMinutes: 5 });
    status({ isLoaded: true });
    assert.deepEqual(
      [playback().sleepTimer, playback().awaitingSoundEpisodeId, playback().isBuffering],
      [{ type: 'off' }, null, true]
    );
  });

  it('a clip end or a chapter timer that pauses a rebuffer ends the wait with no later status', async () => {
    const sound = { isLoaded: true, playing: true, isBuffering: false };
    const rebuffer = (r: Awaited<ReturnType<typeof slowStart>>, currentTime: number) => {
      r.native.length = 0;
      // Loaded, so the store takes its position: a rebuffer that is not keeps the last one.
      r.status({ isLoaded: true, playing: true, currentTime });
    };
    const clip = await slowStart(0, 'android');
    clip.status(sound);
    await clip.call('playEpisodeClip', 'audio', 30_000, 60_000);
    clip.status({ ...sound, currentTime: 59 });
    rebuffer(clip, 59.5);
    assert.equal(clip.playback().awaitingSoundEpisodeId, 'audio');
    rebuffer(clip, 60);
    assert.deepEqual(clip.native, ['pause']);
    assert.equal(clip.playback().awaitingSoundEpisodeId, null, 'clip end');

    const timed = await slowStart(0, 'android');
    const chapters = [0, 60_000].map((startMs) => ({ id: `chapter-${startMs}`, title: String(startMs), startMs }));
    timed.store.setState({ episodes: [episodeFixture('audio', { chapters })] });
    timed.call('setSleepTimer', { type: 'end_of_chapter' });
    timed.status({ ...sound, currentTime: 59 });
    timed.status({ ...sound, currentTime: 59.5 });
    rebuffer(timed, 60);
    assert.deepEqual(timed.native, ['pause']);
    assert.equal(timed.playback().awaitingSoundEpisodeId, null, 'chapter timer');
  });

  it('F2: an outside pause during a rebuffer is recorded, so the outside resume is too', async () => {
    const r = await slowStart();
    const sound = { isLoaded: true, playing: true, isBuffering: false };
    r.status(sound);
    r.status({ isLoaded: true });
    r.status({ isLoaded: true, isBuffering: false });
    const mark = r.intentMark();
    const shownAfterPause = r.playback().awaitingSoundEpisodeId;
    r.status(sound);
    assert.equal(r.noActionSince(mark), false, 'the lock-screen Play is the listener\'s');
    assert.equal(shownAfterPause, null);
  });

  it('F1: Android foreground snapshots of a paused rebuffer add no listening toward Automatic Notes', async (t) => {
    const r = await slowStart(0, 'android');
    let captures = 0;
    r.notes.setState({ onEpisodeListened: async () => { captures += 1; } });
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    for (let tick = 0; tick <= 239; tick += 1) { // 119.5 s of sound
      if (tick) t.mock.timers.tick(500);
      r.status({ isLoaded: true, playing: true, isBuffering: false, currentTime: tick / 2 });
    }
    r.status({ playing: true, currentTime: 119.5 }); // ExoPlayer still says playing
    await r.tap();
    const setBackground = r.player.setAppInBackground as (inBackground: boolean) => void;
    for (let visit = 0; visit < 2; visit += 1) {
      t.mock.timers.tick(2_000);
      setBackground.call(r.player, true);
      setBackground.call(r.player, false);
    }
    assert.equal(captures, 0, 'no paid capture');
    assert.equal(r.playback().isBuffering, true, 'the native flag');
    assert.equal(r.playback().awaitingSoundEpisodeId, null);
  });

  it('F5: the tap after the sleep timer stops a stalled feed video still pauses, as before', async () => {
    const r = await feedVideoRuntime();
    const stalled = () => r.player.onStatusCallback?.(statusOf('dual', 91_000, {
      generation: 2, mediaType: 'video', isPlaying: false, isBuffering: true,
    }));
    stalled();
    r.action<[Record<string, unknown>]>('setSleepTimer')({ type: 'duration', endsAtMs: Date.now() - 1, durationMinutes: 5 });
    stalled();
    r.calls.length = 0;
    await r.action<[]>('togglePlayPause')();
    assert.deepEqual(r.calls, ['pause']);
  });

  it('feed video Archive recovery takes the final position and pause from the replacement', async () => {
    const r = await feedVideoRuntime();
    r.linkIs('https://store.example.com/archive');
    r.player.loadAndPlay = async () => ({ ...loadedAt(3), paused: true, videoPositionMs: 550_000 });
    r.fail();
    await settle();
    assert.equal(r.playback().positionMs, 550_000);
    assert.equal(r.playback().isPlaying, false);
  });

  it('feed video clears a displaced generation after Archive failure so Play reloads', async () => {
    const r = await feedVideoRuntime();
    r.linkIs('https://store.example.com/archive');
    const load = r.player.loadAndPlay;
    r.player.loadAndPlay = async () => {
      r.player.getActiveEpisodeId = () => null;
      throw new Error('handoff failed');
    };
    r.fail();
    await settle();
    r.player.loadAndPlay = load;
    await r.action<[]>('togglePlayPause')();
    assert.equal(r.loads.length, 3);
    assert.equal(r.loads[2].startPositionMs, 90_000);
    await settle();
  });

  it('feed video refreshes the synchronous fallback start after a scrub', async () => {
    const r = await feedVideoRuntime();
    r.linkIs('https://store.example.com/archive');
    const load = r.player.loadAndPlay;
    r.player.loadAndPlay = async () => {
      await r.action<[number]>('seekToMs')(510_000);
      r.player.loadAndPlay = load;
      throw new Error('handoff failed');
    };
    await r.playEpisode('dual');
    assert.equal(r.loads.at(-1)?.startPositionMs, 510_000);
    await settle();
  });

  it('feed video routes a scrub to a loading variant of this episode only', async () => {
    const r = await feedVideoRuntime();
    const seeks: number[] = [];
    r.player.isOpeningVideo = () => true;
    r.player.isOpeningRemoteVideo = () => false;
    r.player.getGeneration = () => 3;
    r.player.seekToMs = async (_ms: number, generation: number) => { seeks.push(generation); return true; };
    for (const id of ['next', 'dual']) {
      r.player.getCurrentOrLoadingEpisodeId = () => id;
      await r.action<[number]>('seekToMs')(120_000);
    }
    await settle();
    assert.deepEqual(seeks, [2, 3]);
  });

  it('feed video guards both primary and alternate URL handoffs after a network change', async () => {
    const r = await feedVideoRuntime();
    r.downloads.canStreamOnCurrentNetwork = async () => ({ allowed: false, reason: 'Wi-Fi only' });
    assert.equal(await (r.loads[0].beforeStream as () => Promise<boolean>)(), false, 'superseded');
    await assert.rejects(r.loads[1].beforeStream as () => Promise<boolean>, /Wi-Fi/);
  });

  it('feed video a denied resume or variant leaves an earlier network decision current', async () => {
    for (const variant of [false, true]) {
      const r = await feedVideoRuntime();
      r.action<[]>('pausePlayback')();
      r.store.setState({ settings: { ...r.state().settings as object, wifiOnlyStreaming: true } });
      const gate = wifiGate(r.downloads, 1);
      const policy = r.player.nativePlayPolicy as () => Promise<boolean>;
      const approved = policy();
      const mark = r.intentMark();
      await gate.reached;
      r.downloads.canStreamOnCurrentNetwork = async () => ({ allowed: false, reason: 'Wi-Fi only' });
      await assert.rejects(variant
        ? r.action<[string]>('switchCurrentEpisodeMediaVariant')('dual')
        : r.action<[]>('togglePlayPause')(), /Wi-Fi only/);
      gate.open();
      assert.equal(await approved, true);
      assert.deepEqual(r.intentMark(), mark);
    }
  });

  it('feed video native Play consults current Wi-Fi policy and ignores stale approvals', async () => {
    const r = await feedVideoRuntime();
    const policy = r.player.nativePlayPolicy as () => Promise<boolean> | undefined;
    r.store.setState({ settings: { ...r.state().settings as object, wifiOnlyStreaming: true } });
    r.downloads.canStreamOnCurrentNetwork = async () => ({ allowed: false, reason: 'Wi-Fi only' });
    assert.equal(await policy(), false);
    assert.equal(r.playback().playbackError, 'Wi-Fi only');
    r.downloads.canStreamOnCurrentNetwork = async () => ({ allowed: true });
    const approval = policy();
    r.action<[]>('pausePlayback')();
    assert.equal(await approval, false);
  });

  it('feed video checks Wi-Fi on timeout recovery and commits the Archive audio variant only on success', async () => {
    for (const blocked of [true, false]) {
      const r = await feedVideoRuntime();
      r.linkIs('https://store.example.com/audio');
      let handoffChecked = false;
      r.downloads.canStreamOnCurrentNetwork = async () => ({ allowed: !blocked });
      r.player.loadAndPlay = async (params: Record<string, unknown>) => {
        r.loads.push(params);
        handoffChecked = await (params.beforeStream as () => Promise<boolean>)();
        return loadedAt(3);
      };
      r.fail();
      await settle();
      assert.equal(r.loads.length, blocked ? 2 : 3);
      assert.equal(r.playback().isBuffering, false);
      assert.equal(r.playback().activeMediaType, blocked ? 'video' : 'audio');
      assert.equal(r.playback().usingAlternateMedia, blocked);
      assert.equal(handoffChecked, !blocked);
    }
  });

  it('feed video timeout cannot start Archive recovery while the next request waits on Wi-Fi', async () => {
    const r = await feedVideoRuntime();
    r.linkIs('https://store.example.com/audio');
    const gate = wifiGate(r.downloads, 1);
    const next = r.playEpisode('next');
    await gate.reached;
    r.fail();
    await settle();
    gate.open();
    await next;
    assert.equal(r.loads.length, 3);
    assert.equal(r.playback().currentEpisodeId, 'next');
  });

  it('feed video Play reloads a failed alternate at its position and pause clears buffering', async () => {
    for (const failed of [true, false]) {
      const r = await feedVideoRuntime();
      r.notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'failed' }) });
      if (failed) {
        r.fail();
        await settle();
      } else {
        await r.action<[]>('togglePlayPause')();
        assert.equal(r.playback().isBuffering, false);
      }
      r.player.needsVideoReload = () => true;
      await r.action<[]>('togglePlayPause')();
      assert.equal(r.loads.length, 3);
      assert.equal(r.loads[2].overrideMediaType, 'video');
      assert.equal(r.loads[2].startPositionMs, 90_000);
      r.action<[]>('pausePlayback')();
      assert.equal(r.playback().isBuffering, false);
      await settle();
    }
  });

  it('final preview – listening and completion never write hidden stats', async () => {
    const r = recordingRuntime();
    const writes: object[] = [];
    r.database.upsertStat = async (stat: object) => { writes.push(stat); };
    r.store.setState({ podcasts: [{ ...podcastFixture('show'), notSubscribed: true }],
      episodes: [episodeFixture('A', { isStarred: true })] });
    r.player.loadAndPlay = async () => loadedAt(1);
    await r.playEpisode('A');
    const clock = Date.now;
    let now = clock();
    try {
      Date.now = () => now;
      r.player.onStatusCallback?.(statusOf('A', HOUR - 5000));
      now += 2000;
      r.player.onStatusCallback?.(statusOf('A', HOUR - 3000));
      r.player.onStatusCallback?.(statusOf('A', HOUR, { isPlaying: false, didJustFinish: true }));
      await settle();
    } finally { Date.now = clock; }
    assert.equal(r.saved('A')?.isPlayed, true);
    assert.deepEqual(writes, []);
    assert.deepEqual(r.state().stats, {});
  });

  it('saves a paused lock-screen seek after an Archive stream completed (M1)', async () => {
    const { store, player, writes, state, playEpisode, saved } = recordingRuntime();
    store.setState({ episodes: [streamFixture()] });
    player.loadAndPlay = async () => loadedAt(1);
    await playEpisode(STREAM_ID);
    player.onStatusCallback?.(statusOf(STREAM_ID, HOUR - 10_000));
    player.onStatusCallback?.(statusOf(STREAM_ID, HOUR, { isPlaying: false, didJustFinish: true }));
    await settle();
    assert.deepEqual([saved(STREAM_ID)?.positionMs, saved(STREAM_ID)?.isPlayed], [HOUR, true]);
    // Paused at the end, the listener scrubs back to 10:00 on the lock screen.
    player.onStatusCallback?.(statusOf(STREAM_ID, 600_000, { isPlaying: false }));
    assert.equal(saved(STREAM_ID)?.positionMs, 600_000);
    (state().handleAppBackground as () => void)();
    await settle();
    assert.equal(writes.at(-1)?.[STREAM_KEY]?.positionMs, 600_000);
  });

  it('keeps a library play waiting for the network through a key change (M2)', async () => {
    const runtime = recordingRuntime();
    const { store, player, downloads, state, action, playEpisode } = runtime;
    store.setState({ episodes: [streamFixture(), episodeFixture('lib')] });
    player.loadAndPlay = async () => loadedAt(1);
    await playEpisode(STREAM_ID);
    // A Notes play of a library episode, still in its Wi-Fi Only check when the key changes.
    const gate = wifiGate(downloads, 1);
    player.loadAndPlay = async () => loadedAt(2);
    const mark = runtime.intentMark();
    const play = playEpisode('lib', { stillWanted: () => runtime.noActionSince(mark) });
    await gate.reached;
    await action<[]>('clearArchiveProgress')();
    gate.open();
    await play;
    const playback = state().playback as Record<string, unknown>;
    assert.deepEqual([playback.currentEpisodeId, playback.isPlaying], ['lib', true]);
    assert.equal(runtime.saved(STREAM_ID), undefined);
  });

  describe('whether a note’s play landed', () => {
    const local = { downloadStatus: 'downloaded', localFileUri: 'file:///downloads/lib.mp3' };
    function tapRuntime(over: Record<string, unknown> = {}, password = false) {
      const r = recordingRuntime();
      const show = podcastFixture('show');
      const settings = { ...(show.settings as object), hasPassword: password };
      r.store.setState({ podcasts: [{ ...show, settings }], episodes: [episodeFixture('lib', over), episodeFixture('two')] });
      r.downloads.localFileExists = (uri?: string) => Boolean(uri);
      let generation = 0;
      r.player.loadAndPlay = async () => loadedAt(++generation);
      const current = () => (r.state().playback as Record<string, unknown>).currentEpisodeId;
      return { ...r, current };
    }

    for (const [name, over, password] of [
      ['a stream', {}, false],
      ['a stream of a feed with a password', {}, true],
      ['a download', local, false],
      ['a download of a feed with a password', local, true],
    ] as const) {
      it(`is true for ${name}`, async () => {
        const r = tapRuntime(over, password);
        assert.equal(await r.playFromTap('lib', 5000), true);
        assert.equal(r.current(), 'lib');
      });
    }

    it('is false for the first of two taps, before and after it claimed its request', async () => {
      // Two checks before the load: at the first the request is not claimed yet.
      const before = tapRuntime();
      const gate = wifiGate(before.downloads, 1);
      const first = before.playFromTap('lib');
      await gate.reached;
      const second = before.playFromTap('two');
      assert.equal(await second, true);
      gate.open();
      assert.equal(await first, false);
      assert.equal(before.current(), 'two');

      const after = tapRuntime();
      let loading!: () => void;
      let finish!: () => void;
      const reached = new Promise<void>((resolve) => { loading = resolve; });
      const held = new Promise<void>((resolve) => { finish = resolve; });
      let loads = 0;
      after.player.loadAndPlay = async () => {
        const load = ++loads;
        if (load > 1) return loadedAt(load);
        loading();
        await held;
        return { ...loadedAt(load), superseded: true };
      };
      const slow = after.playFromTap('lib');
      await reached;
      assert.equal(await after.playFromTap('two'), true);
      finish();
      assert.equal(await slow, false);
      assert.equal(after.current(), 'two');
    });

    it('is false after a pause during the network check or the load', async () => {
      const early = tapRuntime();
      const gate = wifiGate(early.downloads, 1);
      const play = early.playFromTap('lib');
      await gate.reached;
      early.action<[]>('pausePlayback')();
      gate.open();
      assert.equal(await play, false);
      assert.notEqual(early.current(), 'lib');

      const late = tapRuntime();
      late.player.loadAndPlay = async () => {
        late.action<[]>('pausePlayback')();
        return loadedAt(1);
      };
      assert.equal(await late.playFromTap('lib'), false);
    });

    it('is false for a dropped load of the episode the store already shows', async () => {
      const r = tapRuntime();
      r.store.setState({ playback: { ...(r.state().playback as object), currentEpisodeId: 'lib' } });
      r.player.loadAndPlay = async () => ({ ...loadedAt(1), superseded: true });
      assert.equal(await r.playFromTap('lib'), false);
      assert.equal(r.current(), 'lib');
    });
  });

  it("never loads a restored copy's link from before a key change (M3)", async () => {
    const { store, player, advanceEpoch, downloads, state, playEpisode, linkIs } =
      recordingRuntime();
    store.setState({ episodes: [episodeFixture('restored', { guid: RESTORED_GUID })] });
    linkIs('https://store.example.com/old');
    const loads: unknown[] = [];
    player.loadAndPlay = async (params: { overrideMediaUrl?: string }) => {
      loads.push(params.overrideMediaUrl);
      return loadedAt(1);
    };
    // The key changes during the second network check, the one after the link came.
    const gate = wifiGate(downloads, 2);
    const play = playEpisode('restored');
    await gate.reached;
    advanceEpoch();
    gate.open();
    await play;
    assert.deepEqual(loads, []);
    assert.equal((state().playback as Record<string, unknown>).playbackError ?? null, null);
  });

  it('never falls back to an Archive link from before a key change (M3)', async () => {
    const { store, player, advanceEpoch, downloads, playEpisode, linkIs } = recordingRuntime();
    store.setState({ episodes: [episodeFixture('lib')] });
    linkIs('https://store.example.com/old');
    const loads: unknown[] = [];
    player.loadAndPlay = async (params: { overrideMediaUrl?: string }) => {
      loads.push(params.overrideMediaUrl ?? null);
      throw new Error('feed gone');
    };
    // Two checks before the first load; the third is the fallback's.
    const gate = wifiGate(downloads, 3);
    const play = playEpisode('lib');
    await gate.reached;
    advanceEpoch();
    gate.open();
    await assert.rejects(play, /feed gone/);
    assert.deepEqual(loads, [null]);
  });

  it('reloads a dead Archive stream with its Notes clip end (M4)', async () => {
    const { store, notes, player, state, action, linkIs } = recordingRuntime();
    store.setState({ episodes: [streamFixture()] });
    const starts: unknown[] = [];
    player.loadAndPlay = async (params: { startPositionMs?: number }) => {
      starts.push(params.startPositionMs);
      return loadedAt(starts.length);
    };
    // A Notes clip from 10:00 to 12:00, playing at 10:50.
    await action<[string, number, number]>('playEpisodeClip')(STREAM_ID, 600_000, 720_000);
    player.onStatusCallback?.(statusOf(STREAM_ID, 600_500));
    player.onStatusCallback?.(statusOf(STREAM_ID, 650_000));
    // Its link expires and no new one comes: the source is dead.
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'failed' }) });
    const expired = { isPlaying: false, isLoaded: false, error: 'expired' };
    player.onStatusCallback?.(statusOf(STREAM_ID, 650_000, expired));
    await settle();
    // Play gets a fresh link, and the clip still stops at 12:00.
    linkIs('https://store.example.com/new');
    await action<[]>('togglePlayPause')();
    const playback = state().playback as Record<string, unknown>;
    assert.deepEqual([starts, playback.clipEndMs], [[600_000, 650_000], 720_000]);
  });

  it('leaves the current episode untouched by Add to End (M5)', () => {
    const { store, state } = recordingRuntime();
    const playback = { ...(state().playback as object), currentEpisodeId: 'current' };
    store.setState({ episodes: [episodeFixture('current')], playback });
    const before = state().episodes;
    (state().addToQueueEnd as (id: string) => void)('current');
    assert.equal(state().episodes, before);
  });

  it("keeps a restored copy's played mark local through a refused replay and switch (gPodder, M6)", async () => {
    const { store, notes, player, epoch, state, action, playEpisode, linkIs, saved, database } = recordingRuntime();
    const writes: unknown[] = [];
    database.enqueueSyncAction = async (row: unknown) => { writes.push(row); };
    const settings = state().settings as { gpodder: object };
    store.setState({
      settings: { ...settings, gpodder: { ...settings.gpodder, enabled: true } },
      podcasts: [podcastFixture('show')],
      episodes: [episodeFixture('restored', { guid: RESTORED_GUID }), episodeFixture('next')],
    });
    linkIs('https://store.example.com/r');
    let generation = 0;
    player.loadAndPlay = async () => loadedAt(++generation);
    await playEpisode('restored');
    player.onStatusCallback?.(statusOf('restored', 600_000));
    // The listener marks it played at 10:00, then pauses there.
    await action<[string, boolean]>('setEpisodePlayed')('restored', true);
    (state().pausePlayback as () => void)();
    // Play again is refused for payment, then another episode plays.
    notes.setState({ getArchivedMediaUrl: async () => ({ kind: 'payment_due', epoch: epoch() }) });
    await assert.rejects(playEpisode('restored'), { name: 'ArchivePaymentDueError' });
    await playEpisode('next');
    assert.deepEqual([saved('restored')?.isPlayed, saved('restored')?.positionMs], [true, 600_000]);
    assert.deepEqual(state().syncActions, []);
    assert.deepEqual(writes, []);
  });

  it("keeps a feed episode's manual gPodder report through a refused replay (M6)", async () => {
    const { store, state, player, downloads, playEpisode, action } = recordingRuntime();
    const settings = state().settings as { gpodder: object };
    store.setState({
      settings: { ...settings, gpodder: { ...settings.gpodder, enabled: true } },
      podcasts: [podcastFixture('show')],
      episodes: [episodeFixture('feed'), episodeFixture('next')],
    });
    let generation = 0;
    player.loadAndPlay = async () => loadedAt(++generation);
    await playEpisode('feed');
    player.onStatusCallback?.(statusOf('feed', 600_000));
    await action<[string, boolean]>('setEpisodePlayed')('feed', true);
    (state().pausePlayback as () => void)();
    downloads.canStreamOnCurrentNetwork = async () => ({ allowed: false, reason: 'Wi-Fi only' });
    await assert.rejects(playEpisode('feed'), /Wi-Fi only/);
    downloads.canStreamOnCurrentNetwork = async () => ({ allowed: true });
    await playEpisode('next');
    const actions = state().syncActions as Record<string, unknown>[];
    const report = actions.find((a) => a.id === 'sync_play_feed');
    assert.deepEqual([report?.position, report?.total], [3_600, 3_600]);
  });
});

describe('Android vc7 adversarial review regression fixes', () => {
  it('clearArchiveProgress does not stopAndClear when audioController is already loading an unrelated library episode', async () => {
    const { store, player, calls } = playbackRuntime();
    const streamId = `archive:${'b'.repeat(64)}`;
    const stream = episodeFixture(streamId, { podcastId: 'archive-playback', guid: 'b'.repeat(64) });
    const libEp = episodeFixture('lib-video', { mediaType: 'video' });
    store.setState({
      episodes: [stream, libEp],
      playback: { ...(store.getState().playback as object), currentEpisodeId: streamId, isPlaying: true },
    });

    // Simulate library video already claiming audioController while store still holds streamId.
    player.getCurrentOrLoadingEpisodeId = () => 'lib-video';
    calls.length = 0;
    await (store.getState().clearArchiveProgress as () => Promise<void>)();
    assert.ok(!calls.includes('stopAndClear'), 'must not kill unrelated library load in flight');
    assert.equal((store.getState().playback as Record<string, unknown>).currentEpisodeId, null);

    // Conversely, when the controller still owns the Archive stream, clearArchiveProgress stops it.
    store.setState({
      episodes: [stream, libEp],
      playback: { ...(store.getState().playback as object), currentEpisodeId: streamId, isPlaying: true },
    });
    player.getCurrentOrLoadingEpisodeId = () => streamId;
    calls.length = 0;
    await (store.getState().clearArchiveProgress as () => Promise<void>)();
    assert.ok(calls.includes('stopAndClear'), 'must stop controller when it owns the removed Archive stream');
  });

  it('offline importFullBackupJson updates an existing show in place and skips a colliding moved-show id without overwriting SQLite', async () => {
    const { store, database, downloads } = playbackRuntime();
    downloads.canDownloadOnCurrentNetwork = async () => ({ allowed: true, offline: false });
    const upserted: Record<string, unknown>[] = [];
    const existingShowB = {
      id: 'pod_OLD',
      feedUrl: 'https://old.example.com/feed.xml',
      title: 'Show B at Old URL',
      author: 'Host B',
      description: '',
      artworkUrl: '',
      categories: [],
      explicit: false,
      lastRefreshedAt: 1,
      subscribedAt: 1000,
      updatedAt: 1000,
      settings: { speed: 1, skipIntroSeconds: 0, skipOutroSeconds: 0, autoDownload: false, hasPassword: false },
    };
    const existingShowNew = {
      ...existingShowB,
      id: 'pod_NEW',
      feedUrl: 'https://new.example.com/feed.xml',
      title: 'Show A already at New URL',
    };

    database.upsertPodcast = async (p: Record<string, unknown>) => {
      upserted.push(p);
    };
    database.loadPodcastFeedUrl = async (id: string) =>
      id === 'pod_OLD' ? 'https://old.example.com/feed.xml' : id === 'pod_NEW' ? 'https://new.example.com/feed.xml' : null;
    database.upsertPlaylist = async () => {};
    database.saveGlobalSettings = async () => {};
    database.patchPodcastSettings = async (id: string) => {
      const pod = (store.getState().podcasts as Record<string, unknown>[]).find(p => p.id === id);
      if (pod) upserted.push(pod);
    };

    // Case 1 (Path A): Library already has Show A at new.example (id pod_NEW), backup has moved Show A (id pod_OLD, feedUrl new.example).
    store.setState({ podcasts: [existingShowNew], episodes: [], playlists: [] });
    const origSubscribe = store.getState().subscribeToFeed;
    store.setState({
      subscribeToFeed: async () => {
        throw new Error('offline');
      },
    });
    const backupPathA = JSON.stringify({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      app: 'Spruce',
      settings: store.getState().settings,
      podcasts: [{ ...existingShowNew, id: 'pod_OLD', feedUrl: 'https://new.example.com/feed.xml', settings: { speed: 1.5 } }],
      playlists: [],
      episodeStates: [],
    });
    const resA = await (store.getState().importFullBackupJson as (j: string) => Promise<{ podcastsRestored: number; podcastsSkipped: number }>)(backupPathA);
    assert.equal(resA.podcastsRestored, 1);
    assert.equal(resA.podcastsSkipped, 0);
    assert.ok(
      upserted.some((p) => p.id === 'pod_NEW' && p.feedUrl === 'https://new.example.com/feed.xml') &&
        upserted.every((p) => p.id !== 'pod_OLD'),
      'must update existing pod_NEW in place rather than upserting pod_OLD'
    );

    // Case 2 (Path B): Library has Show B at old.example (id pod_OLD); backup has moved Show A (id pod_OLD, feedUrl moved.example).
    upserted.length = 0;
    store.setState({ podcasts: [existingShowB], episodes: [], playlists: [] });
    const backupPathB = JSON.stringify({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      app: 'Spruce',
      settings: store.getState().settings,
      podcasts: [{ ...existingShowB, id: 'pod_OLD', feedUrl: 'https://moved.example.com/feed.xml', title: 'Moved Show A' }],
      playlists: [],
      episodeStates: [],
    });
    const resB = await (store.getState().importFullBackupJson as (j: string) => Promise<{ podcastsRestored: number; podcastsSkipped: number }>)(backupPathB);
    assert.equal(resB.podcastsRestored, 0);
    assert.equal(resB.podcastsSkipped, 1);
    assert.ok(
      upserted.every((p) => p.feedUrl !== 'https://moved.example.com/feed.xml' && p.title !== 'Moved Show A'),
      'must skip moved-show collision instead of overwriting pod_OLD in SQLite'
    );
    const liveShowB = (store.getState().podcasts as Record<string, unknown>[]).find((p) => p.id === 'pod_OLD');
    assert.equal(liveShowB?.feedUrl, 'https://old.example.com/feed.xml');
    assert.equal(liveShowB?.title, 'Show B at Old URL');
    store.setState({ subscribeToFeed: origSubscribe });
  });

  it('wires commitRefreshedQueue after Pear merge and guards archiveDownload/archiveRestoreCommit with walletEpoch', () => {
    const storeSrc = fs.readFileSync(path.join(ROOT, 'src/store/usePineStore.ts'), 'utf8');
    const pearAt = storeSrc.indexOf('const applyRemotePearSnapshot = async');
    assert.ok(pearAt !== -1);
    const pearBody = storeSrc.slice(pearAt, pearAt + 1400);
    const statesAt = pearBody.indexOf('await applyMergedEpisodeStates(merged);');
    const refreshAt = pearBody.indexOf('commitRefreshedQueue();');
    assert.ok(statesAt !== -1 && refreshAt > statesAt, 'applyRemotePearSnapshot must refresh committed Up Next queue');

    const dlSrc = fs.readFileSync(path.join(ROOT, 'src/components/archive/archiveDownload.ts'), 'utf8');
    assert.ok(dlSrc.includes('stopOnWalletChange(run, epoch)'));
    assert.ok(dlSrc.includes('getArchivedMediaUrl(item.episodeKey, { ownKey: true })'));
    assert.ok(dlSrc.includes('await commitRestore(item, show, target, file, epoch);'));

    const commitSrc = fs.readFileSync(path.join(ROOT, 'src/components/archive/archiveRestoreCommit.ts'), 'utf8');
    assert.ok(commitSrc.includes('if (!walletEpoch.isCurrent(epoch))'));
  });
});

describe('1.0.2 review: a restore moves backup states only onto the show they belong to', () => {
  const X = 'https://x.example.com/feed.xml';
  const Y = 'https://y.example.com/feed.xml';
  const X_ID = stableId('pod', normalizeFeedUrl(X));
  const LIB_EP = 'lib-1';
  const stateAt = (podcastFeedUrl: string) => ({
    podcastFeedUrl,
    guid: '1',
    positionMs: 99_000,
    isPlayed: true,
    isStarred: false,
    bookmarks: [],
    updatedAt: Date.now(),
  });

  /** A library holding one show with id `id` at `feedUrl`, whose episode `1` is starred and unplayed. */
  function restoreRuntime(id: string, feedUrl: string) {
    const [cloudBackup, storeModule, , databaseModule, downloads] = loadInOrder([
      'engine/storage/cloudBackup.ts',
      STORE,
      NOTES,
      'engine/storage/database.ts',
      'engine/downloads/downloadManager.ts',
    ]);
    downloads.canDownloadOnCurrentNetwork = async () => ({ allowed: true, offline: false });
    const store = storeModule.usePineStore as StoreLike;
    const database = databaseModule.PineDatabase as Record<string, unknown>;
    const upserted: Record<string, unknown>[] = [];
    database.loadPodcastFeedUrl = async (asked: string) => (asked === id ? feedUrl : null);
    database.upsertPodcast = async (p: Record<string, unknown>) => {
      upserted.push(p);
    };
    database.upsertPlaylist = async () => {};
    database.saveGlobalSettings = async () => {};
    database.patchPodcastSettings = async (id: string) => {
      const pod = (store.getState().podcasts as Record<string, unknown>[]).find(p => p.id === id);
      if (pod) upserted.push(pod);
    };
    const show = { ...podcastFixture('lib'), id, feedUrl };
    store.setState({
      podcasts: [show],
      episodes: [episodeFixture(LIB_EP, { podcastId: id, guid: '1', isStarred: true })],
      playlists: [],
    });
    const libraryEpisode = () =>
      (store.getState().episodes as Record<string, unknown>[]).find((e) => e.id === LIB_EP);
    const offline = () =>
      store.setState({
        subscribeToFeed: async () => {
          throw new Error('offline');
        },
      });
    const restoreCloud = async (raw: Record<string, unknown>) => {
      cloudBackup.readCloudBackupSnapshot = async () =>
        parseCloudBackupSnapshot(
          JSON.stringify({
            schemaVersion: 1,
            app: 'Spruce',
            updatedAt: 1,
            deviceId: 'other-phone',
            categories: { podcasts: { included: true, backedUpAt: 1 }, episodes: { included: true, backedUpAt: 1 } },
            ...raw,
          })
        );
      return (store.getState().restoreFromCloudBackupSnapshot as () => Promise<Record<string, number>>)();
    };
    const importJson = (raw: Record<string, unknown>) =>
      (store.getState().importFullBackupJson as (j: string) => Promise<Record<string, number>>)(
        JSON.stringify({ schemaVersion: 1, app: 'Spruce', settings: store.getState().settings, playlists: [], ...raw })
      );
    return { store, upserted, libraryEpisode, offline, restoreCloud, importJson };
  }

  const untouched = (episode: Record<string, unknown> | undefined) =>
    assert.deepEqual([episode?.positionMs, episode?.isPlayed, episode?.isStarred], [0, false, true]);

  it('a cloud record with no id never moves its states onto the moved show at its old address (Astra F7, Neon F1, Carbon F1)', async () => {
    // Show A moved from X to Y and keeps X's id; the backup lists another show B at X, with no id.
    const runtime = restoreRuntime(X_ID, Y);
    const result = await runtime.restoreCloud({ podcasts: [{ feedUrl: X, title: 'B' }], episodeStates: [stateAt(X)] });
    assert.equal(result.podcastsSkipped, 1);
    untouched(runtime.libraryEpisode());
  });

  it("an offline fallback's id collision never moves a skipped show's states onto an unrelated show (Astra F6)", async () => {
    // The backup's A moved from X to Y and keeps X's id; this library has another show B at X.
    const backedUpA = { id: X_ID, feedUrl: Y, title: 'A' };
    for (const via of ['json', 'cloud'] as const) {
      const runtime = restoreRuntime(X_ID, X);
      runtime.offline();
      const result =
        via === 'json'
          ? await runtime.importJson({ podcasts: [backedUpA], episodeStates: [stateAt(Y)] })
          : await runtime.restoreCloud({ podcasts: [backedUpA], episodeStates: [stateAt(Y)] });
      assert.equal(result.podcastsSkipped, 1, via);
      untouched(runtime.libraryEpisode());
    }
  });

  it('a restore of the same played end forgets a place the check box took (1.0.6 round 1: Astra F4, Carbon F1, Neon F2)', async () => {
    const runtime = restoreRuntime(X_ID, X);
    runtime.store.setState({
      episodes: [episodeFixture(LIB_EP, { podcastId: X_ID, guid: '1', positionMs: 600_000 })],
    });
    const toggle = runtime.store.getState().toggleEpisodePlayed as (id: string) => Promise<void>;
    await toggle(LIB_EP);
    assert.deepEqual([runtime.libraryEpisode()?.positionMs, runtime.libraryEpisode()?.isPlayed], [3_600_000, true]);
    await runtime.restoreCloud({ podcasts: [], episodeStates: [{ ...stateAt(X), positionMs: 3_600_000 }] });
    await toggle(LIB_EP);
    assert.deepEqual([runtime.libraryEpisode()?.positionMs, runtime.libraryEpisode()?.isPlayed], [0, false]);
  });

  it('a JSON record with a blank feed address never writes a show without one (Carbon F7)', async () => {
    const runtime = restoreRuntime('pod_other', 'https://other.example.com/feed.xml');
    runtime.offline();
    await runtime.importJson({ podcasts: [{ id: 'blank', feedUrl: '   ', title: 'Blank' }], episodeStates: [] }).catch(() => {});
    assert.deepEqual(runtime.upserted.filter((p) => String(p.feedUrl).trim() === ''), []);
  });

  it('a JSON backup with a blank-feed record still restores its other shows (round 2: DeepSeek F1)', async () => {
    const runtime = restoreRuntime('pod_other', 'https://other.example.com/feed.xml');
    runtime.offline();
    const good = { id: 'good', feedUrl: X, title: 'Good' };
    await runtime.importJson({ podcasts: [{ id: 'blank', feedUrl: '', title: 'Blank' }, good], episodeStates: [] });
    const feeds = runtime.upserted.map((p) => String(p.feedUrl));
    assert.ok(feeds.includes(X), 'the good show is restored');
    assert.deepEqual(feeds.filter((f) => f.trim() === ''), []);
  });
});

describe('1.0.2 review: an Archive download never takes the library\'s file, or an old wallet\'s show', () => {
  const KEY = 'c'.repeat(64);
  const LINK = 'https://store.example.com/archived.mp3';
  const item = { episodeKey: KEY, bytes: 10, archivedAtMs: 1, monthlyCostMicros: 1, isShared: false, status: 'active' };
  const fileOf = (episodeId: string) => `file:///docs/pine_media/${episodeId.replace(/[^a-zA-Z0-9_-]/g, '_')}.mp3`;
  type Button = { text: string; onPress?: () => void };
  const settle = async () => {
    for (let i = 0; i < 30; i += 1) await flush();
  };

  /** The Archive screen's download, with the downloads, database and prompts it uses. */
  function archiveRuntime() {
    const alerts: { title: string; buttons: Button[] }[] = [];
    const reactNative = new Proxy(
      {},
      {
        get: (_target, prop) =>
          prop === 'Alert'
            ? { alert: (title: string, _message?: string, buttons: Button[] = []) => alerts.push({ title, buttons }) }
            : prop === '__esModule'
              ? true
              : stub(),
      }
    );
    const [archive, storeModule, notesModule, epochModule, downloads, databaseModule, background] = loadInOrder(
      [
        'components/archive/archiveDownload.ts',
        STORE,
        NOTES,
        'engine/notes/walletEpoch.ts',
        'engine/downloads/downloadManager.ts',
        'engine/storage/database.ts',
        'engine/refresh/backgroundTask.ts',
      ],
      { 'react-native': reactNative }
    );
    const store = storeModule.usePineStore as StoreLike;
    const notes = notesModule.usePineNotesStore as StoreLike;
    const walletEpoch = epochModule.walletEpoch as { current: () => number; advance: () => void };
    const database = databaseModule.PineDatabase as Record<string, unknown>;
    const deleted: string[] = [];
    const transfers: string[] = [];
    const dbWrites: Record<string, unknown>[] = [];
    downloads.canDownloadOnCurrentNetwork = async () => ({ allowed: true });
    downloads.cancelEpisodeDownload = () => {};
    downloads.deleteLocalMediaFile = (uri: string) => deleted.push(uri);
    downloads.downloadEpisodeMedia = async (episode: { id: string }) => {
      transfers.push(episode.id);
      return { cancelled: false, localFileUri: fileOf(episode.id), fileSizeBytes: 10 };
    };
    database.updateEpisodeDownloadState = async (state: Record<string, unknown>) => {
      dbWrites.push(state);
    };
    /** Each count the app icon badge was set to. */
    const badges: number[] = [];
    background.setAppBadgeCount = async (count: number) => {
      badges.push(count);
    };
    // The store's own, for a test that needs them; the others mark and badge nothing.
    const real = {
      setEpisodePlayed: store.getState().setEpisodePlayed as (id: string, played: boolean) => Promise<unknown>,
      refreshAppIconBadge: store.getState().refreshAppIconBadge as () => void,
    };
    store.setState({ setEpisodePlayed: async () => [], refreshAppIconBadge: () => {} });
    notes.setState({
      archivedEpisodes: [item],
      getArchivedMediaUrl: async () => ({ kind: 'ok', url: LINK, epoch: walletEpoch.current() }),
    });
    const download = (show: Record<string, unknown>) =>
      (archive.requestArchiveDownload as (i: unknown, s: unknown) => void)(item, {
        key: 'show',
        title: 'Show',
        episodes: [item],
        totalBytes: 10,
        newestArchivedAtMs: 1,
        ...show,
      });
    const episode = (id: string) => (store.getState().episodes as Record<string, unknown>[]).find((e) => e.id === id);
    return { store, notes, walletEpoch, downloads, database, deleted, transfers, dbWrites, alerts, download, episode, badges, real };
  }

  /** A restored copy of the archived episode, in the library and not downloaded. */
  function withLibraryCopy(runtime: ReturnType<typeof archiveRuntime>) {
    const copy = episodeFixture('copy', { guid: `archived-copy:${KEY}`, downloadStatus: 'none' });
    runtime.store.setState({ podcasts: [podcastFixture('show')], episodes: [copy] });
    return copy;
  }

  const libraryDownloaded = { downloadStatus: 'downloaded', downloadProgress: 1, localFileUri: fileOf('copy') };

  it('never deletes the library download that finished while the Archive waited for its link (Astra F8)', async () => {
    const runtime = archiveRuntime();
    withLibraryCopy(runtime);
    let sendLink: () => void = () => {};
    runtime.notes.setState({
      getArchivedMediaUrl: async () => {
        await new Promise<void>((resolve) => (sendLink = resolve));
        return { kind: 'ok', url: LINK, epoch: runtime.walletEpoch.current() };
      },
    });
    // Its database update is where the recovery key changes.
    runtime.database.updateEpisodeDownloadState = async (state: Record<string, unknown>) => {
      runtime.dbWrites.push(state);
      runtime.walletEpoch.advance();
    };
    runtime.download({ podcastId: 'show' });
    await settle();
    runtime.store.setState({ episodes: [{ ...runtime.episode('copy'), ...libraryDownloaded }] });
    sendLink();
    await settle();
    assert.ok(!runtime.deleted.includes(fileOf('copy')), 'the library file stays');
    assert.equal(runtime.episode('copy')?.downloadStatus, 'downloaded');
    assert.deepEqual(runtime.dbWrites, []);
  });

  it('leaves a library download that finished during the transfer as it is, and drops only its own file (Carbon F5)', async () => {
    const runtime = archiveRuntime();
    withLibraryCopy(runtime);
    runtime.downloads.downloadEpisodeMedia = async (episode: { id: string }) => {
      runtime.transfers.push(episode.id);
      runtime.store.setState({ episodes: [{ ...runtime.episode('copy'), ...libraryDownloaded }] });
      return { cancelled: false, localFileUri: fileOf(episode.id), fileSizeBytes: 10 };
    };
    runtime.download({ podcastId: 'show' });
    await settle();
    assert.equal(runtime.transfers.length, 1);
    assert.notEqual(runtime.transfers[0], 'copy', 'the Archive transfer has its own file');
    assert.deepEqual(runtime.deleted, [fileOf(runtime.transfers[0])]);
    assert.deepEqual(runtime.dbWrites, []);
    assert.equal(runtime.episode('copy')?.localFileUri, fileOf('copy'));
  });

  it('takes the file back when the key changes while the episode is marked unplayed (DeepSeek F5)', async () => {
    const runtime = archiveRuntime();
    withLibraryCopy(runtime);
    runtime.store.setState({
      setEpisodePlayed: async () => {
        runtime.walletEpoch.advance();
      },
    });
    runtime.download({ podcastId: 'show' });
    await settle();
    const own = fileOf(runtime.transfers[0]);
    assert.ok(runtime.deleted.includes(own), 'the Archive file goes');
    assert.equal(runtime.episode('copy')?.downloadStatus, 'none');
    assert.equal(runtime.dbWrites.at(-1)?.downloadStatus, 'none');
  });

  it("never adds an old wallet's show back when the key changes during the transfer (Carbon F4)", async () => {
    const runtime = archiveRuntime();
    runtime.store.setState({ podcasts: [], episodes: [] });
    const subscribed: string[] = [];
    runtime.store.setState({
      subscribeToFeed: async (feedUrl: string) => {
        subscribed.push(feedUrl);
        return podcastFixture('gone');
      },
    });
    runtime.downloads.downloadEpisodeMedia = async (episode: { id: string }) => {
      runtime.transfers.push(episode.id);
      runtime.walletEpoch.advance();
      return { cancelled: false, localFileUri: fileOf(episode.id), fileSizeBytes: 10 };
    };
    runtime.download({ title: 'Gone', feedUrl: 'https://feeds.example.com/gone.xml' });
    await settle();
    const prompt = runtime.alerts.find((a) => a.title.startsWith('Add'));
    prompt?.buttons.find((b) => b.text === 'Add Show')?.onPress?.();
    await settle();
    assert.deepEqual(subscribed, []);
    assert.deepEqual(runtime.deleted, runtime.transfers.map(fileOf));
  });

  it('never reuses or deletes the file an earlier restore of the same copy gave a library episode (round 2: Astra F8, Carbon F5)', async () => {
    const runtime = archiveRuntime();
    // An earlier restore gave this episode the copy's transfer file; the show has moved feeds since.
    const earlier = fileOf(`archive-transfer:${KEY}`);
    const kept = episodeFixture('kept', { podcastId: 'moved', downloadStatus: 'downloaded', localFileUri: earlier });
    runtime.store.setState({
      podcasts: [],
      episodes: [kept],
      importLocalMediaFile: async () =>
        episodeFixture('imported', { podcastId: 'imported-media', localFileUri: 'file:///docs/pine_media/imported.mp3' }),
    });
    runtime.database.deleteEpisode = async () => {};
    runtime.database.upsertEpisode = async () => {};
    runtime.download({ title: 'Moved' });
    await settle();
    runtime.alerts.find((a) => a.title.startsWith('Save to Imported'))?.buttons.find((b) => b.text === 'Save')?.onPress?.();
    await settle();
    assert.equal(runtime.transfers.length, 1);
    assert.notEqual(fileOf(runtime.transfers[0]), earlier, 'a new file for each restore');
    assert.ok(!runtime.deleted.includes(earlier), "the library episode's file stays");
    assert.equal(runtime.episode('kept')?.localFileUri, earlier);
  });

  it('gives each restore of the same copy its own file', async () => {
    const files = new Set<string>();
    for (let i = 0; i < 2; i += 1) {
      const runtime = archiveRuntime();
      withLibraryCopy(runtime);
      runtime.download({ podcastId: 'show' });
      await settle();
      files.add(fileOf(runtime.transfers[0]));
    }
    assert.equal(files.size, 2);
  });

  it('keeps a library download that started or finished during the Archive database write (round 2: Astra F9, Neon F4)', async () => {
    const libraryStates: Record<string, unknown>[] = [
      { downloadStatus: 'downloading', downloadProgress: 0 },
      { downloadStatus: 'downloaded', downloadProgress: 1, localFileUri: fileOf('copy'), fileSizeBytes: 10 },
    ];
    for (const library of libraryStates) {
      const runtime = archiveRuntime();
      withLibraryCopy(runtime);
      runtime.database.updateEpisodeDownloadState = async (state: Record<string, unknown>) => {
        runtime.dbWrites.push(state);
        // The listener's own download of the episode gets there while the Archive's write runs.
        if (runtime.dbWrites.length === 1) {
          runtime.store.setState({ episodes: [{ ...runtime.episode('copy'), ...library }] });
        }
      };
      runtime.download({ podcastId: 'show' });
      await settle();
      const own = fileOf(runtime.transfers[0]);
      const label = String(library.downloadStatus);
      assert.equal(runtime.episode('copy')?.downloadStatus, library.downloadStatus, label);
      assert.equal(runtime.episode('copy')?.localFileUri, library.localFileUri, label);
      assert.deepEqual(runtime.deleted, [own], label);
      // The database is the library's again: a download in progress saves as queued, so it resumes.
      const saved = runtime.dbWrites.at(-1);
      assert.equal(saved?.localFileUri, library.localFileUri, label);
      assert.equal(saved?.downloadStatus, library.downloadStatus === 'downloading' ? 'queued' : 'downloaded', label);
    }
  });

  it('a rollback puts back the played state and position the restore cleared (round 2: Astra F10, Carbon F6)', async () => {
    const runtime = archiveRuntime();
    const copy = withLibraryCopy(runtime);
    runtime.store.setState({ episodes: [{ ...copy, isPlayed: true, playedAt: 5, positionMs: 1_800_000 }] });
    const positionWrites: unknown[][] = [];
    runtime.database.updateEpisodePlaybackPosition = async (...args: unknown[]) => {
      positionWrites.push(args);
    };
    runtime.store.setState({
      // As the store marks it unplayed from the start; the recovery key changes meanwhile.
      setEpisodePlayed: async (id: string) => {
        runtime.store.setState({
          episodes: (runtime.store.getState().episodes as Record<string, unknown>[]).map((e) =>
            e.id === id ? { ...e, isPlayed: false, playedAt: undefined, positionMs: 0 } : e
          ),
        });
        runtime.walletEpoch.advance();
      },
    });
    runtime.download({ podcastId: 'show' });
    await settle();
    const episode = runtime.episode('copy');
    assert.deepEqual([episode?.isPlayed, episode?.playedAt, episode?.positionMs], [true, 5, 1_800_000]);
    assert.equal(episode?.downloadStatus, 'none');
    assert.deepEqual(positionWrites.at(-1), ['copy', 1_800_000, 3_600_000, true, 5]);
  });

  /**
   * gPodder on, the sync queue as SQLite keeps it, the store's own badge, and the store's own
   * mark, during which `meanwhile` runs, and then the recovery key changes.
   */
  function withSyncQueue(runtime: ReturnType<typeof archiveRuntime>, episodes: unknown[], meanwhile = async () => {}) {
    runtime.database.updateEpisodePlaybackPosition = async () => {};
    const savedQueue = new Map<string, { action: string }>();
    runtime.database.enqueueSyncAction = async (a: { id: string; action: string }) => {
      savedQueue.set(a.id, a);
    };
    runtime.database.markSyncActionsSynced = async (actions: { id: string }[]) => {
      for (const a of actions) savedQueue.delete(a.id);
    };
    const settings = runtime.store.getState().settings as Record<string, unknown>;
    runtime.store.setState({
      settings: { ...settings, showTabBadges: true, gpodder: { ...(settings.gpodder as object), enabled: true } },
      episodes,
      setEpisodePlayed: async (id: string, played: boolean) => {
        const other = meanwhile();
        const queued = await runtime.real.setEpisodePlayed(id, played);
        await other;
        runtime.walletEpoch.advance();
        return queued;
      },
      refreshAppIconBadge: runtime.real.refreshAppIconBadge,
    });
    const resets = () => ({
      inStore: (runtime.store.getState().syncActions as { action: string }[]).filter((a) => a.action === 'new'),
      saved: [...savedQueue.values()].filter((a) => a.action === 'new'),
    });
    return { resets };
  }

  const playedCopy = (copy: Record<string, unknown>) => ({ ...copy, isPlayed: true, playedAt: 5, positionMs: 1_800_000 });

  it('a rollback takes back the unplayed reset it queued for gPodder, and the badge counts as before (round 3: Carbon F5, Astra F8, GLM F2, DeepSeek F4)', async () => {
    const runtime = archiveRuntime();
    const copy = withLibraryCopy(runtime);
    const { resets } = withSyncQueue(runtime, [playedCopy(copy), episodeFixture('other', { updatedAt: 1 })]);
    runtime.real.refreshAppIconBadge();
    const badgeBefore = runtime.badges.at(-1);
    runtime.download({ podcastId: 'show' });
    await settle();
    const episode = runtime.episode('copy');
    assert.deepEqual([episode?.isPlayed, episode?.positionMs], [true, 1_800_000], 'rolled back');
    assert.deepEqual(resets(), { inStore: [], saved: [] });
    assert.equal(runtime.badges.at(-1), badgeBefore);
  });

  it('a rollback takes back only its own reset, never one another mark of the same audio queued meanwhile (round 4: Neon F7, Carbon F8)', async () => {
    const runtime = archiveRuntime();
    const copy = withLibraryCopy(runtime);
    // The same audio in another show (a cross-post): the listener marks it unplayed meanwhile.
    const twin = episodeFixture('twin', { mediaUrl: copy.mediaUrl, isPlayed: true, playedAt: 5 });
    const markTwin = async () => {
      await runtime.real.setEpisodePlayed('twin', false);
    };
    const { resets } = withSyncQueue(runtime, [playedCopy(copy), twin], markTwin);
    runtime.download({ podcastId: 'show' });
    await settle();
    assert.equal(runtime.episode('copy')?.isPlayed, true, 'rolled back');
    assert.equal(runtime.episode('twin')?.isPlayed, false);
    const { inStore, saved } = resets();
    assert.deepEqual([inStore.length, saved.length], [1, 1], "the listener's own reset stays queued");
  });
});

describe('1.0.2 review: a play never keeps an Archive link from before a key change (Carbon F6)', () => {
  const loadedAt = (generation: number) => ({ generation, effectiveRate: 1, superseded: false, playingLocal: false });

  function linkRuntime() {
    const runtime = playbackRuntime();
    runtime.database.loadArchivePlaybackProgress = async () => ({ wallet: null, entries: {} });
    runtime.database.saveArchivePlaybackProgress = async () => {};
    runtime.notes.setState({
      getArchivedMediaUrl: async () => ({ kind: 'ok', url: 'https://store.example.com/old', epoch: runtime.epoch() }),
    });
    const play = (id: string) =>
      (runtime.store.getState().playEpisode as (id: string) => Promise<void>)(id).catch(() => {});
    const playback = () => runtime.store.getState().playback as Record<string, unknown>;
    return { ...runtime, play, playback };
  }

  it("drops a restored copy's load when the key changes while it loads", async () => {
    const runtime = linkRuntime();
    runtime.store.setState({ episodes: [episodeFixture('restored', { guid: `archived-copy:${KEY_HEX}` })] });
    runtime.player.loadAndPlay = async () => {
      runtime.advanceEpoch();
      return loadedAt(1);
    };
    await runtime.play('restored');
    assert.ok(runtime.calls.includes('stopAndClear'));
    assert.equal(runtime.playback().isPlaying, false);
  });

  it('drops an Archive fallback load when the key changes while it loads', async () => {
    const runtime = linkRuntime();
    runtime.store.setState({ episodes: [episodeFixture('lib')] });
    let loads = 0;
    runtime.player.loadAndPlay = async () => {
      loads += 1;
      if (loads === 1) throw new Error('feed gone');
      runtime.advanceEpoch();
      return loadedAt(2);
    };
    await runtime.play('lib');
    assert.equal(loads, 2);
    assert.ok(runtime.calls.includes('stopAndClear'));
    assert.equal(runtime.playback().isPlaying, false);
  });
});

describe('1.0.2 review round 2: an app seek that never lands never hides a listener seek', () => {
  const HOUR = 3_600_000;
  const STREAM_KEY = 'a'.repeat(64);
  const STREAM_ID = `archive:${STREAM_KEY}`;
  /** Played at 10:00; the resume after a long pause rewinds 30 s, to 9:30. */
  const PLAYED_AT = 600_000;
  const REWIND_TO = 570_000;
  const statusOf = (positionMs: number, over: Record<string, unknown> = {}) => ({
    generation: 1,
    episodeId: STREAM_ID,
    mediaType: 'audio',
    positionMs,
    durationMs: HOUR,
    isPlaying: true,
    isBuffering: false,
    isLoaded: true,
    didJustFinish: false,
    effectivePlaybackRate: 1,
    error: null,
    ...over,
  });

  /** A session-only Archive stream, marked played at 10:00 by hand and paused, on a clock the test moves. */
  async function playedStream() {
    const runtime = playbackRuntime();
    runtime.database.loadArchivePlaybackProgress = async () => ({ wallet: null, entries: {} });
    runtime.database.saveArchivePlaybackProgress = async () => {};
    const settings = runtime.store.getState().settings as Record<string, unknown>;
    runtime.store.setState({
      settings: { ...settings, resumeBackSeconds: 30 },
      episodes: [episodeFixture(STREAM_ID, { podcastId: 'archive-playback', guid: STREAM_KEY })],
    });
    runtime.notes.setState({
      getArchivedMediaUrl: async () => ({ kind: 'ok', url: 'https://store.example.com/s', epoch: runtime.epoch() }),
    });
    runtime.player.loadAndPlay = async () => ({ generation: 1, effectiveRate: 1, superseded: false, playingLocal: false });
    const action = (name: string) => runtime.store.getState()[name] as (...args: unknown[]) => Promise<void>;
    await action('playEpisode')(STREAM_ID);
    runtime.player.getGeneration = () => 1;
    runtime.player.getActiveEpisodeId = () => STREAM_ID;
    runtime.player.onStatusCallback?.(statusOf(PLAYED_AT));
    await action('setEpisodePlayed')(STREAM_ID, true);
    (runtime.store.getState().pausePlayback as () => void)();
    const status = (positionMs: number, over?: Record<string, unknown>) =>
      runtime.player.onStatusCallback?.(statusOf(positionMs, over));
    const savedPosition = () =>
      (runtime.store.getState().episodes as Record<string, unknown>[]).find((e) => e.id === STREAM_ID)?.positionMs;
    return { ...runtime, action, status, savedPosition };
  }

  /** Runs `run` with `Date.now` moved forward by `clock.ms`. */
  async function withClock(run: (clock: { ms: number }) => Promise<void>): Promise<void> {
    const realNow = Date.now;
    const clock = { ms: 0 };
    Date.now = () => realNow() + clock.ms;
    try {
      await run(clock);
    } finally {
      Date.now = realNow;
    }
  }

  it('drops the marker of a rewind whose seek failed (Astra F13, Neon F5, DeepSeek F2)', () =>
    withClock(async (clock) => {
      const runtime = await playedStream();
      assert.equal(runtime.savedPosition(), HOUR);
      runtime.player.seekToMs = async () => {
        throw new Error('seek failed');
      };
      clock.ms += 60_000;
      await assert.rejects(runtime.action('togglePlayPause')(), /seek failed/);
      // Still paused at 10:00, the listener scrubs back to 9:30 on the lock screen.
      clock.ms += 1_000;
      runtime.status(PLAYED_AT, { isPlaying: false });
      runtime.status(REWIND_TO, { isPlaying: false });
      assert.equal(runtime.savedPosition(), REWIND_TO);
    }));

  it('drops the marker of a rewind the player could not seek, though the seek reported no error (round 3: Neon F3, Astra F7, DeepSeek F3)', () =>
    withClock(async (clock) => {
      const runtime = await playedStream();
      // As the controller answers when the native seek rejected.
      runtime.player.seekToMs = async () => false;
      clock.ms += 60_000;
      await runtime.action('togglePlayPause')();
      // Still at 10:00, the listener scrubs back to 9:30 on the lock screen.
      clock.ms += 1_000;
      runtime.status(PLAYED_AT, { isPlaying: false });
      runtime.status(REWIND_TO, { isPlaying: false });
      assert.equal(runtime.savedPosition(), REWIND_TO);
    }));

  it('drops the marker of a rewind that has not landed after a minute (Carbon F8, GLM F3)', () =>
    withClock(async (clock) => {
      const runtime = await playedStream();
      clock.ms += 60_000;
      // The native seek fails quietly: the player plays on from 10:00.
      await runtime.action('togglePlayPause')();
      for (let s = 0; s <= 61; s += 1) {
        runtime.status(PLAYED_AT + s * 1_000);
        if (s < 61) clock.ms += 1_000;
      }
      runtime.status(REWIND_TO);
      assert.equal(runtime.savedPosition(), REWIND_TO);
    }));

  it('a status with no real position never lands the rewind, and the rewind still keeps the end (Carbon F7)', () =>
    withClock(async (clock) => {
      const runtime = await playedStream();
      clock.ms += 60_000;
      await runtime.action('togglePlayPause')();
      // While the slow seek runs, the player reports no position: not loaded, then failed.
      runtime.status(0, { isLoaded: false, isPlaying: false });
      runtime.status(0, { error: 'range request failed' });
      // One more status from before the seek, then the seek lands.
      runtime.status(PLAYED_AT);
      assert.equal(runtime.savedPosition(), HOUR);
      runtime.status(REWIND_TO);
      assert.equal(runtime.savedPosition(), HOUR);
    }));
});

function chapterCacheFixture() {
  const files = new Map<string, Uint8Array>();
  const writes: string[] = [];
  class Directory {
    uri: string;
    constructor(parent: { uri: string }, name: string) { this.uri = parent.uri + '/' + name; }
    get exists() { return true; }
    list() { return [...files.keys()].filter(uri => uri.startsWith(this.uri + '/')).map(uri => new File(uri)); }
    create() {}
  }
  class File {
    get name() { return this.uri.split('/').pop()!; }
    uri: string;
    constructor(dir: Directory | string, name?: string) {
      this.uri = typeof dir === 'string' ? dir : dir.uri + '/' + name;
    }
    get exists() { return files.has(this.uri); }
    get size() { return files.get(this.uri)?.length ?? 0; }
    create() { files.set(this.uri, new Uint8Array()); }
    delete() { files.delete(this.uri); }
    async write(bytes: Uint8Array) { writes.push(this.uri); files.set(this.uri, bytes); }
    async move(target: File) { files.set(target.uri, files.get(this.uri)!); this.delete(); this.uri = target.uri; }
  }
  const Paths = { cache: { uri: 'file:///cache' } };
  return { files, writes, fs: { File, Directory, Paths } };
}

const downloadedAt = (id: string, at = 1) =>
  ({ downloadStatus: 'downloaded', localFileUri: `file:///${id}.mp3`, downloadedAt: at });

function chapterImageStore() {
  const disk = chapterCacheFixture();
  const [app, downloads, storage, readers, cache] = loadInOrder([
    STORE, 'engine/downloads/downloadManager.ts', 'engine/storage/database.ts',
    'engine/parser/id3Readers.ts', 'engine/storage/chapterImages.ts',
  ], {
    'expo-file-system': disk.fs,
    'expo-crypto': { CryptoDigestAlgorithm: { SHA256: 'SHA-256' }, digest: webcrypto.subtle.digest.bind(webcrypto.subtle) },
  });
  const saved: { chapters: Chapter[]; source: unknown }[] = [];
  downloads.canStreamOnCurrentNetwork = async () => ({ allowed: true });
  (storage.PineDatabase as ModuleExports).updateEpisodeChapters = async (_id: string, chapters: Chapter[], source: unknown) => {
    saved.push({ chapters, source });
  };
  for (const id of ['a', 'b']) disk.files.set(`file:///${id}.mp3`, new Uint8Array(100));
  const store = app.usePineStore as StoreLike;
  store.setState({ episodes: [episodeFixture('a', downloadedAt('a')), episodeFixture('b', downloadedAt('b'))] });
  const load = store.getState().loadChaptersForEpisode as (id: string) => Promise<void>;
  const list = () => (store.getState().episodes as { chapters: Chapter[] }[])[0].chapters;
  const missing = cache.isChapterImageMissing as (uri: string) => boolean;
  const resolve = cache.resolveChapterImageUri as (uri: string) => string;
  const sweep = () => (cache.sweepUnusedChapterImages as (episodes: unknown) => Promise<void>)(store.getState().episodes);
  return { ...disk, saved, store, readers, load, list, missing, resolve, sweep };
}

const whole = <T>(chapters: T[]) => ({ chapters, complete: true });

function illustratedChapters(extension: 'jpg' | 'png', bytes: Uint8Array) {
  return ['one', 'two'].map((title, index) => ({
    id: 'id3:' + title, startMs: index * 10000, title, picture: { extension, bytes },
  }));
}

it('Archive keeps chapters read while replacing the temporary import in SQLite', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const [app, storage, archive, downloads, epoch] = loadInOrder([
      STORE, 'engine/storage/database.ts', 'components/archive/archiveRestoreCommit.ts',
      'engine/downloads/downloadManager.ts', 'engine/notes/walletEpoch.ts',
    ], { 'expo-sqlite': { openDatabaseAsync: async () => expoSqliteOver(sqlite) } });
    downloads.deleteLocalMediaFile = () => {};
    const store = app.usePineStore as StoreLike;
    const db = storage.PineDatabase as {
      upsertPodcast(show: object): Promise<void>;
      upsertEpisode(episode: object): Promise<void>;
      deleteEpisode(id: string): Promise<void>;
      updateEpisodeChapters(id: string, chapters: Chapter[], source: object, previous: Chapter[]): Promise<void>;
    };
    const imported = episodeFixture('copy');
    const chapters = [{ id: 'id3:1', title: 'Opening', startMs: 0 }];
    const source = { kind: 'file', uri: 'file:///copy.mp3', sizeBytes: 50 };
    await db.upsertPodcast(podcastFixture('show'));
    await db.upsertEpisode(imported);
    store.setState({ episodes: [imported], importLocalMediaFile: async () => imported });
    const remove = db.deleteEpisode;
    db.deleteEpisode = async id => {
      await remove(id);
      // A completed chapter read publishes first, then patches a row currently absent.
      store.setState({ episodes: [{ ...imported, chapters, chaptersSource: source }] });
      await db.updateEpisodeChapters(id, chapters, source, []);
    };
    const restore = archive.commitRestore as (...args: unknown[]) => Promise<void>;
    await restore({ episodeKey: 'item', archivedAtMs: 10 }, { title: 'Show' }, { kind: 'imported' },
      { localFileUri: 'file:///incoming.mp3', fileSizeBytes: 50 },
      (epoch.walletEpoch as { current(): number }).current());
    const row = sqlite.prepare('SELECT * FROM episodes WHERE id = ?').get('copy');
    assert.equal(row?.chapters_json, JSON.stringify(chapters));
    assert.equal(row?.chapters_source_json, JSON.stringify(source));
    assert.deepEqual((store.getState().episodes as Episode[])[0].chapters, chapters);
  } finally { sqlite.close(); }
});

describe('bulk edits during feed refresh', () => {
  it('chapter review persists the live duration only for the bulk-unmarked playing row', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const [app, storage] = loadInOrder([STORE, 'engine/storage/database.ts'], {
        'expo-sqlite': { openDatabaseAsync: async () => expoSqliteOver(sqlite) },
      });
      const store = app.usePineStore as StoreLike;
      const db = storage.PineDatabase as { upsertPodcast(p: object): Promise<void>; upsertEpisode(e: object): Promise<void> };
      const show = podcastFixture('show');
      const playing = episodeFixture('live', { isPlayed: true, durationMs: 60000 });
      const other = episodeFixture('other', { isPlayed: true, durationMs: 60000 });
      await db.upsertPodcast(show);
      await db.upsertEpisode(playing);
      await db.upsertEpisode({ ...other, durationMs: 125000 });
      store.setState({ podcasts: [show], episodes: [playing, other],
        playback: { ...store.getState().playback as object, currentEpisodeId: 'live' },
        liveUnmark: () => ({ id: 'live', kept: { durationMs: 120000, positionMs: 80000 } }) });
      await (store.getState().batchMarkEpisodesPlayed as (ids: string[], played: boolean) => Promise<void>)(['live', 'other'], false);
      const row = sqlite.prepare('SELECT duration_ms, position_ms FROM episodes WHERE id = ?');
      assert.equal(row.get('live')?.position_ms, 80000);
      assert.equal(row.get('live')?.duration_ms, 120000);
      assert.equal(row.get('other')?.duration_ms, 125000);
    } finally { sqlite.close(); }
  });

  for (const [action, column] of [
    ['batchMarkEpisodesPlayed', 'is_played'],
    ['batchSetEpisodesLocked', 'is_starred'],
  ] as const) {
    it(action + ' keeps newer chapters already committed to SQLite', async () => {
      const sqlite = new DatabaseSync(':memory:');
      try {
        const [app, storage] = loadInOrder([STORE, 'engine/storage/database.ts'], {
          'expo-sqlite': { openDatabaseAsync: async () => expoSqliteOver(sqlite) },
        });
        const store = app.usePineStore as StoreLike;
        const db = storage.PineDatabase as {
          upsertPodcast(podcast: object): Promise<void>;
          upsertEpisode(episode: object): Promise<void>;
          upsertRefreshedEpisodesBatch(episodes: object[]): Promise<void>;
        };
        const show = podcastFixture('show');
        const old = episodeFixture('episode', { chapters: [{ id: 'psc_0_0', startMs: 0, title: 'Old' }] });
        await db.upsertPodcast(show);
        await db.upsertEpisode(old);
        store.setState({ podcasts: [show], episodes: [old], runRetentionCleanupForPodcast: async () => {} });

        // The refresh has committed, but its live merge is still waiting.
        const chapters = [{ id: 'psc_0_400', startMs: 400, title: 'Revised' }];
        await db.upsertRefreshedEpisodesBatch([{ ...old, chapters, title: 'Revised episode' }]);
        const edit = store.getState()[action] as (ids: string[], value: boolean) => Promise<void>;
        await edit(['episode'], true);
        const row = sqlite.prepare('SELECT * FROM episodes WHERE id = ?').get('episode');
        assert.equal(row?.[column], 1);
        assert.equal(row?.chapters_json, JSON.stringify(chapters));
        assert.equal(row?.title, 'Revised episode');
      } finally { sqlite.close(); }
    });
  }
});

describe('embedded chapters in the playback store', () => {
  it('chapter review protects completed pictures until publication and releases them later', async () => {
    const f = chapterImageStore();
    const frame = (value: number) => illustratedChapters('jpg', Uint8Array.of(255, 216, 255, value, 217));
    const first = frame(1)[0];
    const second = frame(2)[1];
    const uri = 'file:///cache/chapter-images/' +
      createHash('sha256').update(first.picture.bytes).digest('hex') + '.jpg';
    let swept = false;
    const bytes = second.picture.bytes;
    Object.defineProperty(second.picture, 'bytes', { get() {
      swept = true;
      void f.sweep();
      return bytes;
    } });
    f.readers.readLocalId3Chapters = async () => whole([first, second]);
    await Promise.all([f.load('a'), f.load('b')]);
    assert.ok(swept);
    assert.ok(f.files.has(uri));
    f.store.setState({ episodes: [] });
    await f.sweep();
    assert.ok(!f.files.has(uri));
  });

  it('stores one copy by SHA-256 across chapters and episodes under a cache marker, then restores one purged file', async () => {
    const f = chapterImageStore();
    const jpeg = Uint8Array.of(0, 255, 216, 255, 224, 255, 217, 0).subarray(1, 7);
    const name = createHash('sha256').update(jpeg).digest('hex') + '.jpg';
    const marker = 'chapter-image:' + name;
    const uri = 'file:///cache/chapter-images/' + name;
    f.readers.readLocalId3Chapters = async () => whole(illustratedChapters('jpg', jpeg));
    await Promise.all([f.load('a'), f.load('b')]);
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.files.get(uri), jpeg);
    assert.equal(f.saved.length, 2);
    for (const { chapters, source } of f.saved) {
      assert.equal((source as { kind: string }).kind, 'file');
      for (const c of chapters) {
        assert.equal(c.imageUrl, marker);
        assert.equal('picture' in c, false);
      }
    }
    // No absolute path is kept: the app container can move between launches.
    assert.equal(f.resolve(marker), uri);
    assert.equal(f.resolve('https://example.org/p.png'), 'https://example.org/p.png');
    assert.equal(f.missing(marker), false);
    assert.equal(f.missing('https://example.org/chapter-images/p.png'), false);
    f.files.delete(uri);
    assert.equal(f.missing(marker), true);
    await f.load('a');
    assert.equal(f.missing(marker), false);
    assert.equal(f.writes.length, 2);
    assert.equal(f.list()[0].imageUrl, marker);
    f.files.delete(uri);
    await f.load('a');
    assert.equal(f.writes.length, 2);
  });

  it('replaces pictures for a new download at the same path and keeps chapter data if the cache is full', async () => {
    const f = chapterImageStore();
    f.readers.readLocalId3Chapters = async () => whole(illustratedChapters('jpg', Uint8Array.of(255, 216, 255)));
    await f.load('a');
    const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
    const marker = 'chapter-image:' + createHash('sha256').update(png).digest('hex') + '.png';
    f.readers.readLocalId3Chapters = async () => whole(illustratedChapters('png', png));
    const [live] = f.store.getState().episodes as Record<string, unknown>[];
    f.store.setState({ episodes: [{ ...live, downloadedAt: 2 }] });
    await f.load('a');
    assert.equal(f.writes.length, 2);
    assert.equal(f.list()[0].imageUrl, marker);
    f.files.clear();
    f.files.set('file:///a.mp3', new Uint8Array(100));
    f.fs.File.prototype.write = async () => { throw new Error('full'); };
    f.store.setState({ episodes: [{ ...live, downloadedAt: 3 }] });
    await f.load('a');
    // The marker stays: the picture counts as missing, and a later read writes it again.
    assert.deepEqual(f.list()[0], { id: 'id3:one', startMs: 0, title: 'one', imageUrl: marker });
    assert.equal(f.list().length, 2);
    assert.equal(f.files.size, 1);
    assert.equal(f.missing(marker), true);
  });

  it('never reads a streamed enclosure, even while the player streams it', async () => {
    const f = chapterImageStore();
    let reads = 0;
    f.readers.readLocalId3Chapters = async () => { reads++; return whole([]); };
    const [, b] = f.store.getState().episodes as Record<string, unknown>[];
    f.store.setState({ episodes: [episodeFixture('a'), b] });
    await f.load('a');
    assert.equal(reads, 0);
    assert.deepEqual(f.saved, []);
  });

  it('chapter final – the live merge recovers timestamps using playback duration learned during refresh', async () => {
    const [app, parser, storage] = loadInOrder([STORE, 'engine/parser/feedParser.ts', 'engine/storage/database.ts']);
    const store = app.usePineStore as StoreLike;
    const podcast = { ...podcastFixture('show'), artworkUrl: 'https://example.org/art',
      settings: { ...DEFAULT_PODCAST_SETTINGS, hasPassword: true, username: 'user' } };
    const item = episodeFixture('listed', { durationMs: 300000, description: '00:00 Intro\n10:00 Interview' });
    store.setState({ podcasts: [podcast], episodes: [item] });
    parser.fetchAndParseFeed = async () => ({ parsed: { podcast, episodes: [item] } });
    Object.assign(storage.PineDatabase as object, {
      upsertPodcast: async () => store.setState({ episodes: [{ ...item, durationMs: 3600000 }] }),
      upsertRefreshedEpisodesBatch: async () => {},
    });
    await (store.getState().refreshPodcast as (id: string, force: boolean) => Promise<unknown>)('show', true);
    const live = (store.getState().episodes as Episode[])[0];
    assert.equal(live.durationMs, 3600000);
    assert.deepEqual(live.chapters.map(c => c.title), ['Intro', 'Interview']);
  });

  it('a feed refresh clears dropped inline chapters only for listed episodes and keeps a late JSON read', async () => {
    const [app, parser, storage] = loadInOrder([STORE, 'engine/parser/feedParser.ts', 'engine/storage/database.ts']);
    const store = app.usePineStore as StoreLike;
    const podcast = { ...podcastFixture('show'), artworkUrl: 'https://example.org/art',
      settings: { ...DEFAULT_PODCAST_SETTINGS, hasPassword: true, username: 'user' } };
    const old = [{ id: 'note_0_0', title: 'Old', startMs: 0 }];
    const fresh = [{ id: 'p20_0_0', title: 'New', startMs: 0 }];
    store.setState({ podcasts: [podcast], episodes: [
      episodeFixture('listed', { chapters: old }), episodeFixture('gone', { chapters: old }), episodeFixture('json'),
    ] });
    parser.fetchAndParseFeed = async () => ({ parsed: { podcast, episodes: [
      episodeFixture('listed'), episodeFixture('json'),
    ] } });
    Object.assign(storage.PineDatabase as object, {
      upsertPodcast: async () => {},
      upsertRefreshedEpisodesBatch: async () => {
        const episodes = store.getState().episodes as Episode[];
        store.setState({ episodes: episodes.map(e => e.id === 'json'
          ? { ...e, chapters: fresh, chaptersSource: { kind: 'json' } } : e) });
      },
    });
    await (store.getState().refreshPodcast as (id: string, force: boolean) => Promise<unknown>)('show', true);
    const episode = (id: string) => (store.getState().episodes as Episode[]).find(e => e.id === id)!;
    assert.deepEqual(episode('listed').chapters, []);
    assert.deepEqual(episode('gone').chapters, old);
    assert.deepEqual(episode('json').chapters, fresh);
    assert.deepEqual(episode('json').chaptersSource, { kind: 'json' });
  });

  it('a feed refresh keeps chapters read while it ran for an episode the feed no longer lists', async () => {
    const [app, parser, storage] = loadInOrder([STORE, 'engine/parser/feedParser.ts', 'engine/storage/database.ts']);
    const store = app.usePineStore as StoreLike;
    const chapters = (startMs: number) => [{ id: 'id3:ad', title: 'Sponsor: Acme', startMs }];
    const fresh = chapters(180_000);
    const source = { kind: 'file', uri: 'file:///old.mp3', sizeBytes: 5, downloadedAt: 2 };
    const old = episodeFixture('old', { chapters: chapters(120_000), chaptersSource: { kind: 'stream', mediaUrl: 'x' } });
    // A private feed: no directory lookups follow the refresh.
    const settings = { ...DEFAULT_PODCAST_SETTINGS, hasPassword: true, username: 'user' };
    const podcast = { ...podcastFixture('show'), artworkUrl: 'https://cdn.example.com/art.jpg', settings };
    store.setState({ podcasts: [podcast], episodes: [old, episodeFixture('listed')] });
    parser.fetchAndParseFeed = async () => ({ parsed: { podcast, episodes: [episodeFixture('listed')] } });
    (storage.PineDatabase as ModuleExports).upsertRefreshedEpisodesBatch = async () => {
      const episodes = store.getState().episodes as Record<string, unknown>[];
      store.setState({ episodes: episodes.map((e) => (e.id === 'old' ? { ...e, chapters: fresh, chaptersSource: source } : e)) });
    };
    await (store.getState().refreshPodcast as (id: string, force: boolean) => Promise<unknown>)('show', true);
    const after = (store.getState().episodes as Record<string, unknown>[]).find((e) => e.id === 'old');
    assert.equal(after?.chapters, fresh);
    assert.deepEqual(after?.chaptersSource, source);
  });
});

describe('1.0.3 review: Smart Skip trusts only the measured length of the file playing now', () => {
  const EP = 'dai-episode';
  const AD = { startSec: 120, endSec: 165, sponsor: 'AcmeVPN', confidence: 0.95, source: 'ai' };
  const loadedAt = (generation: number) => ({ generation, effectiveRate: 1, superseded: false, playingLocal: false });
  const status = (positionMs: number, durationMs: number, isPlaying = true) => ({
    generation: 1,
    episodeId: EP,
    mediaType: 'audio',
    positionMs,
    durationMs,
    isPlaying,
    isBuffering: false,
    isLoaded: true,
    didJustFinish: false,
    effectivePlaybackRate: 1,
    error: null,
  });

  /** A stream of `EP` playing, with `notesState` as the notes store; every seek is recorded. */
  async function streaming(
    notesState: (key: string) => Record<string, unknown>,
    episodeOver: Record<string, unknown> = {},
    local?: { packages: Record<string, unknown> }
  ) {
    const runtime = playbackRuntime(local?.packages);
    const { store, notes, player } = runtime;
    const episode = episodeFixture(EP, episodeOver);
    const podcast = podcastFixture('show');
    store.setState({ episodes: [episode], podcasts: [podcast] });
    const key = runtime.noteKey(episode, podcast);
    notes.setState({ initialized: true, ensureAdTimestampsForEpisode: async () => [], ...notesState(key) });
    const seeks: number[] = [];
    player.seekToMs = async (ms: number) => {
      seeks.push(ms);
      return true;
    };
    player.loadAndPlay = async () => ({ ...loadedAt(1), playingLocal: Boolean(local) });
    await (store.getState().playEpisode as (id: string) => Promise<void>)(EP);
    seeks.length = 0;
    const tick = (pos: number, dur: number, playing = true) => player.onStatusCallback?.(status(pos, dur, playing));
    return { ...runtime, key, seeks, tick };
  }

  const lookupCut = (durationSec: number) => (key: string) => ({
    adSegmentsByKey: { [key]: [AD] },
    adDurationSecByKey: { [key]: durationSec },
  });

  const chapterCut = (startMs: number) => [
    { id: 'id3:ad', title: 'Sponsor: Zocdoc', startMs },
    { id: 'id3:show', title: 'Back to the show', startMs: startMs + 45_000 },
  ];
  const fileUri = 'file:///downloads/dai-episode.mp3';
  /** The download of `EP` playing, `sizeBytes` long on disk. */
  const playingDownload = (chaptersSource: unknown, sizeBytes = 5000) => {
    class File {
      constructor(readonly uri: string) {}
      get exists() { return true; }
      get size() { return this.uri === fileUri ? sizeBytes : 0; }
    }
    const fsFake = new Proxy({}, { get: (_t, prop) => (prop === 'File' ? File : stub()) });
    const over = { ...downloadedAt('x', 7), localFileUri: fileUri, chapters: chapterCut(120_000), chaptersSource };
    return streaming(() => ({}), over, { packages: { 'expo-file-system': fsFake } });
  };
  const ownFile = { kind: 'file', uri: fileUri, sizeBytes: 5000, downloadedAt: 7 };

  async function withdrawingChapters() {
    const chapters = [{ id: 'psc_0', title: 'Opening', startMs: 0 }, { id: 'psc_1', title: 'Show', startMs: 60000 }];
    const r = await streaming(() => ({}), { chapters });
    const podcast = { ...podcastFixture('show'), artworkUrl: 'https://example.org/art',
      settings: { ...DEFAULT_PODCAST_SETTINGS, hasPassword: true, username: 'user' } };
    r.store.setState({ podcasts: [podcast] });
    r.parser.fetchAndParseFeed = async () => ({ parsed: { podcast, episodes: [episodeFixture(EP)] } });
    r.database.upsertPodcast = async () => {};
    r.database.upsertRefreshedEpisodesBatch = async () => {};
    r.player.restoreBaseVolume = () => {};
    const refresh = async () => {
      await (r.store.getState().refreshPodcast as (id: string, force: boolean) => Promise<unknown>)('show', true);
      assert.deepEqual((r.store.getState().episodes as Episode[])[0].chapters, []);
    };
    return { ...r, refresh };
  }

  it('chapter cutoff uses a playing duration before the episode list catches up', async () => {
    const r = await streaming(() => ({}), { durationMs: 300000 });
    const podcast = { ...podcastFixture('show'), artworkUrl: 'https://example.org/art',
      settings: { ...DEFAULT_PODCAST_SETTINGS, hasPassword: true, username: 'user' } };
    const item = episodeFixture(EP, { durationMs: 300000, description: '00:00 Intro\n10:00 Interview' });
    r.store.setState({ podcasts: [podcast], episodes: [item] });
    r.tick(2300, 3600000);
    assert.equal((r.store.getState().episodes as Episode[])[0].durationMs, 300000);
    r.parser.fetchAndParseFeed = async () => ({ parsed: { podcast, episodes: [item] } });
    r.database.upsertPodcast = async () => {};
    let written: Episode[] = [];
    r.database.upsertRefreshedEpisodesBatch = async (eps: Episode[]) => { written = eps; };
    await (r.store.getState().refreshPodcast as (id: string, force: boolean) => Promise<unknown>)('show', true);
    for (const ep of [written[0], (r.store.getState().episodes as Episode[])[0]]) {
      assert.equal(ep.durationMs, 3600000);
      assert.deepEqual(ep.chapters.map(c => c.title), ['Intro', 'Interview']);
    }
  });

  it('chapter cutoff clears a withdrawn boundary only when explicitly seeking past it', async () => {
    const r = await withdrawingChapters();
    r.tick(45000, 3600000);
    (r.store.getState().setSleepTimer as (mode: object) => void)({ type: 'end_of_chapter' });
    await r.refresh();
    await (r.store.getState().seekToMs as (ms: number) => Promise<void>)(75000);
    r.tick(75200, 3600000);
    assert.equal((r.store.getState().playback as { sleepTimer: { type: string } }).sleepTimer.type, 'end_of_chapter');
    assert.ok(!r.calls.includes('pause'));
  });

  it('chapter cutoff a seek ending after a chapter update uses the new boundary', async () => {
    const r = await withdrawingChapters();
    r.tick(45000, 3600000);
    (r.store.getState().setSleepTimer as (mode: object) => void)({ type: 'end_of_chapter' });
    r.player.seekToMs = async () => {
      const ep = (r.store.getState().episodes as Episode[])[0];
      r.store.setState({ episodes: [{ ...ep, chapters: [{ id: 'a', startMs: 0 }, { id: 'b', startMs: 83000 }] }] });
      return true;
    };
    await (r.store.getState().seekToMs as (ms: number) => Promise<void>)(50000);
    r.tick(60200, 3600000);
    assert.ok(!r.calls.includes('pause'));
    r.tick(83200, 3600000);
    assert.ok(r.calls.includes('pause'));
  });

  it('chapter final – an armed timer follows a replacement list after withdrawal', async () => {
    const r = await withdrawingChapters();
    r.tick(45000, 3600000);
    (r.store.getState().setSleepTimer as (mode: object) => void)({ type: 'end_of_chapter' });
    await r.refresh();
    const ep = (r.store.getState().episodes as Episode[])[0];
    r.store.setState({ episodes: [{ ...ep, chaptersUrl: 'https://example.org/list' }] });
    r.parser.fetchExternalChapters = async () => [{ id: 'p20_0', startMs: 0 }, { id: 'p20_1', startMs: 53000 }];
    let savedUrl: unknown;
    r.database.updateEpisodeChapters = async (...args: unknown[]) => { savedUrl = args[4]; };
    await (r.store.getState().loadChaptersForEpisode as (id: string) => Promise<void>)(EP);
    assert.equal(savedUrl, 'https://example.org/list');
    r.tick(53100, 3600000);
    assert.equal((r.store.getState().playback as { sleepTimer: { type: string } }).sleepTimer.type, 'off');
  });

  it('chapter review retains the armed sleep boundary after chapter withdrawal', async () => {
    const r = await withdrawingChapters();
    r.tick(55000, 3600000);
    (r.store.getState().setSleepTimer as (mode: object) => void)({ type: 'end_of_chapter' });
    await r.refresh();
    r.tick(59000, 3600000);
    assert.equal((r.store.getState().playback as { sleepTimer: { type: string } }).sleepTimer.type, 'end_of_chapter');
    r.tick(60100, 3600000);
    assert.equal((r.store.getState().playback as { sleepTimer: { type: string } }).sleepTimer.type, 'off');
    assert.ok(r.calls.includes('pause'));
  });

  it('recomputes Smart Skip when downloaded chapter times move without changing the count', async () => {
    const { store, tick, seeks } = await playingDownload(ownFile);
    tick(119_000, 3_600_000);
    const [episode] = store.getState().episodes as object[];
    store.setState({ episodes: [{ ...episode, chapters: chapterCut(180_000) }] });
    tick(125_000, 3_600_000);
    assert.deepEqual(seeks, []);
    tick(185_000, 3_600_000);
    assert.deepEqual(seeks, [225_000]);
  });

  const possibleStart = (store: StoreLike) =>
    (store.getState().playback as { activePossibleAdSegment?: { startSec: number } }).activePossibleAdSegment?.startSec;

  it('auto-skips embedded sponsor chapters only on the very file they were read from', async () => {
    const otherFiles = [
      { ...ownFile, sizeBytes: 4999 },
      { ...ownFile, downloadedAt: 6 },
      { ...ownFile, uri: 'file:///downloads/old.mp3' },
      undefined,
    ];
    for (const source of otherFiles) {
      const { store, tick, seeks } = await playingDownload(source);
      tick(125_000, 3_600_000);
      assert.deepEqual(seeks, []);
      // The Skip Ad button still offers it.
      assert.equal(possibleStart(store), 120);
    }
    // The download was deleted and the stream plays: the list shows, with the button only.
    const stream = await streaming(() => ({}), { chapters: chapterCut(120_000), chaptersSource: ownFile });
    stream.tick(125_000, 3_600_000);
    assert.deepEqual(stream.seeks, []);
    assert.equal(possibleStart(stream.store), 120);
    const own = await playingDownload(ownFile);
    own.tick(125_000, 3_600_000);
    assert.deepEqual(own.seeks, [165_000]);
  });

  it('gives Smart Skip nothing from a list a parser limit cut short, even on its own file', async () => {
    const { store, tick, seeks } = await playingDownload({ ...ownFile, partial: true });
    tick(125_000, 3_600_000);
    assert.deepEqual(seeks, []);
    assert.equal(possibleStart(store), undefined);
  });

  it('auto-skips embedded sponsor chapters on their own file while DAI alignments are not loaded, but blocks server fallback times and feed chapters', async () => {
    class File {
      constructor(readonly uri: string) {}
      get exists() { return true; }
      get size() { return this.uri === fileUri ? 5000 : 0; }
    }
    const fsFake = new Proxy({}, { get: (_t, prop) => (prop === 'File' ? File : stub()) });

    // Local download, daiAlignmentsLoaded: false, embedded sponsor chapter on its own file -> auto-skip.
    const emb = await streaming(
      () => ({ daiAlignmentsLoaded: false }),
      { ...downloadedAt('x', 7), localFileUri: fileUri, chapters: chapterCut(120_000), chaptersSource: ownFile },
      { packages: { 'expo-file-system': fsFake } }
    );
    emb.tick(125_000, 3_600_000);
    assert.deepEqual(emb.seeks, [165_000]);

    // Same state (daiAlignmentsLoaded: false) with server fallback times -> NO auto-skip (button only).
    const fallback = await streaming(
      (key) => ({ daiAlignmentsLoaded: false, ...lookupCut(3600)(key) }),
      { ...downloadedAt('x', 7), localFileUri: fileUri },
      { packages: { 'expo-file-system': fsFake } }
    );
    fallback.tick(125_000, 3_600_000);
    assert.deepEqual(fallback.seeks, []);
    assert.equal(possibleStart(fallback.store), 120);

    // Same state (daiAlignmentsLoaded: false) with obsolete feed sponsor chapter -> NO auto-skip (Astra F7).
    const feedChapters = [
      { id: 'feed:ad', title: 'Sponsor: FeedCo', startMs: 120_000 },
      { id: 'feed:show', title: 'Back to the show', startMs: 165_000 },
    ];
    const feed = await streaming(
      () => ({ daiAlignmentsLoaded: false }),
      { ...downloadedAt('x', 7), localFileUri: fileUri, chapters: feedChapters },
      { packages: { 'expo-file-system': fsFake } }
    );
    feed.tick(125_000, 3_600_000);
    assert.deepEqual(feed.seeks, []);
    assert.equal(possibleStart(feed.store), 120);
  });

  it('reads the download\'s chapters when the listener returns from alternate video to its file', async () => {
    const files = new Map([[fileUri, 5000]]);
    class File {
      constructor(readonly uri: string) {}
      get exists() { return files.has(this.uri); }
      get size() { return files.get(this.uri) ?? 0; }
    }
    const fsFake = new Proxy({}, { get: (_t, prop) => (prop === 'File' ? File : stub()) });
    const runtime = playbackRuntime({ 'expo-file-system': fsFake });
    const reads: string[] = [];
    runtime.readers.readLocalId3Chapters = async (uri: string) => {
      reads.push(uri);
      return { chapters: chapterCut(120_000), complete: true };
    };
    const ep = episodeFixture(EP, {
      alternateMediaType: 'video', alternateMediaUrl: 'https://cdn.example.org/v.mp4', alternateMimeType: 'video/mp4',
    });
    runtime.store.setState({ episodes: [ep], podcasts: [podcastFixture('show')] });
    runtime.notes.setState({ initialized: true, ensureAdTimestampsForEpisode: async () => [] });
    let local = false;
    let generation = 0;
    runtime.player.loadAndPlay = async (p: { episode: { id: string } }) => {
      generation += 1;
      runtime.player.getActiveEpisodeId = () => p.episode.id;
      return { ...loadedAt(generation), playingLocal: local };
    };
    runtime.player.getGeneration = () => generation;
    const action = (name: string) => runtime.store.getState()[name] as (id: string) => Promise<unknown>;
    await action('playEpisode')(EP);
    await action('switchCurrentEpisodeMediaVariant')(EP);
    // The download lands while the video plays: nothing is read under the video.
    const [live] = runtime.store.getState().episodes as Record<string, unknown>[];
    runtime.store.setState({ episodes: [{ ...live, ...downloadedAt('x', 7), localFileUri: fileUri }] });
    await action('loadChaptersForEpisode')(EP);
    assert.deepEqual(reads, []);
    local = true;
    await action('switchCurrentEpisodeMediaVariant')(EP);
    await flush();
    assert.deepEqual(reads, [fileUri]);
  });

  it('skips a fallback ad when the measured length matches the cut its times came from', async () => {
    const { seeks, tick } = await streaming(lookupCut(3600));
    tick(119_000, 3_600_000);
    tick(125_000, 3_600_000);
    assert.deepEqual(seeks, [165_000]);
  });

  it('stops skipping when the stream no longer reports a length (Astra F5)', async () => {
    const { seeks, tick } = await streaming(lookupCut(3600));
    tick(119_000, 3_600_000);
    tick(125_000, 0);
    assert.deepEqual(seeks, []);
  });

  it('compares unrounded lengths: 2.01 s off is no match, even after a 1.99 s match (Astra F6)', async () => {
    const { seeks, tick } = await streaming(lookupCut(3600));
    tick(119_000, 3_601_990);
    tick(125_000, 3_602_010);
    assert.deepEqual(seeks, []);
  });

  it('keeps a rewind into a possible ad when the length becomes known (Astra F7)', async () => {
    const { store, seeks, tick } = await streaming(lookupCut(3600));
    tick(190_000, 0);
    await (store.getState().seekToMs as (ms: number) => Promise<void>)(125_000);
    tick(126_000, 3_600_000);
    assert.deepEqual(seeks, [125_000]);
  });

  type Store = { getState: () => Record<string, unknown> };
  const lookupAds = (durationSec: number, startSec: number, endSec: number) => (key: string) => ({
    adSegmentsByKey: { [key]: [{ ...AD, startSec, endSec }] },
    adDurationSecByKey: { [key]: durationSec },
  });
  const buttonSpan = (store: Store) => {
    const seg = (store.getState().playback as { activePossibleAdSegment: { startSec: number; endSec: number } | null })
      .activePossibleAdSegment;
    return seg ? [seg.startSec, seg.endSec] : null;
  };
  const pressSkipAd = (store: Store) => (store.getState().skipActivePossibleAdSegment as () => Promise<void>)();
  const seekTo = (store: Store, ms: number) => (store.getState().seekToMs as (ms: number) => Promise<void>)(ms);

  it("keeps an ad past the feed's length on the Skip Ad button, and skips to its end (round 2: Astra F5)", async () => {
    // The feed says 3,600 s, the server measured 3,700 s, and the stream reports no length.
    const late = await streaming(lookupAds(3700, 3610, 3640));
    late.tick(3_615_000, 0);
    assert.deepEqual(buttonSpan(late.store), [3610, 3640]);
    await pressSkipAd(late.store);
    assert.deepEqual(late.seeks, [3_640_000]);

    const straddling = await streaming(lookupAds(3700, 3580, 3620));
    straddling.tick(3_590_000, 0);
    assert.deepEqual(buttonSpan(straddling.store), [3580, 3620]);
    await pressSkipAd(straddling.store);
    assert.deepEqual(straddling.seeks, [3_620_000]);

    // An ordinary seek still stops at the end the feed gives, while the player knows none.
    const scrub = await streaming(lookupAds(3700, 3610, 3640));
    scrub.tick(3_500_000, 0);
    await seekTo(scrub.store, 3_650_000);
    assert.deepEqual(scrub.seeks, [3_600_000]);
  });

  it("keeps a late ad on a 3,500 s feed, and never undoes a rewind into it once the length is known (round 2: Neon F2, Carbon F1)", async () => {
    const feed3500 = { durationMs: 3_500_000 };
    const carbon = await streaming(lookupAds(3600, 3520, 3550), feed3500);
    carbon.tick(3_525_000, 0);
    assert.deepEqual(buttonSpan(carbon.store), [3520, 3550]);
    await pressSkipAd(carbon.store);
    assert.deepEqual(carbon.seeks, [3_550_000]);

    const neon = await streaming(lookupAds(3600, 3495, 3540), feed3500);
    neon.tick(3_560_000, 0);
    await seekTo(neon.store, 3_496_000);
    assert.deepEqual(buttonSpan(neon.store), [3495, 3540]);
    neon.tick(3_497_000, 3_600_000);
    assert.deepEqual(neon.seeks, [3_496_000]);
  });

  const twoAds = (key: string) => ({
    adSegmentsByKey: { [key]: [AD, { ...AD, startSec: 300, endSec: 345 }] },
    adDurationSecByKey: { [key]: 3600 },
  });

  it('a rewind from the lock screen into an ad turns off auto-skip for that ad only, and keeps its Skip Ad button (round 2: Astra F4)', async () => {
    const { store, seeks, tick } = await streaming(twoAds);
    tick(190_000, 0);
    // The lock screen's rewind reaches the player only: the store sees the next status.
    tick(125_000, 0);
    tick(126_000, 3_600_000);
    assert.deepEqual(seeks, []);
    assert.deepEqual(buttonSpan(store), [120, 165]);
    await pressSkipAd(store);
    assert.deepEqual(seeks, [165_000]);

    tick(301_000, 3_600_000);
    assert.deepEqual(seeks, [165_000, 345_000]);
  });

  it('a rewind in the app into a possible ad keeps its Skip Ad button, also once the ad turns automatic (round 2: GLM F1)', async () => {
    const { store, seeks, tick } = await streaming(twoAds);
    tick(190_000, 0);
    await seekTo(store, 125_000);
    assert.deepEqual(buttonSpan(store), [120, 165]);
    tick(126_000, 3_600_000);
    assert.deepEqual(seeks, [125_000]);
    assert.deepEqual(buttonSpan(store), [120, 165]);
    await pressSkipAd(store);
    assert.deepEqual(seeks, [125_000, 165_000]);
  });

  it('a skip of the app itself, or playing on, is no rewind (round 2)', async () => {
    const { seeks, tick } = await streaming(twoAds);
    tick(119_000, 3_600_000);
    tick(121_000, 3_600_000);
    assert.deepEqual(seeks, [165_000]);
    tick(165_500, 3_600_000);
    tick(301_000, 3_600_000);
    assert.deepEqual(seeks, [165_000, 345_000]);
  });

  const undo = (store: Store) => (store.getState().undoLastSmartSkip as () => Promise<void>)();
  const PAUSED = false;

  it('a rewind into an ad auto-skip took offers its Skip Ad button; Undo still dismisses it (round 3: Carbon F1)', async () => {
    const inApp = await streaming(twoAds);
    inApp.tick(119_000, 3_600_000);
    inApp.tick(121_000, 3_600_000);
    inApp.tick(165_500, 3_600_000);
    assert.deepEqual(inApp.seeks, [165_000]);
    await seekTo(inApp.store, 130_000);
    inApp.tick(130_500, 3_600_000);
    assert.deepEqual(inApp.seeks, [165_000, 130_000]);
    assert.deepEqual(buttonSpan(inApp.store), [120, 165]);
    await pressSkipAd(inApp.store);
    assert.deepEqual(inApp.seeks, [165_000, 130_000, 165_000]);

    const lockScreen = await streaming(twoAds);
    lockScreen.tick(119_000, 3_600_000);
    lockScreen.tick(121_000, 3_600_000);
    lockScreen.tick(165_500, 3_600_000);
    lockScreen.tick(190_000, 3_600_000);
    lockScreen.tick(130_000, 3_600_000);
    assert.deepEqual(lockScreen.seeks, [165_000]);
    assert.deepEqual(buttonSpan(lockScreen.store), [120, 165]);

    const undone = await streaming(twoAds);
    undone.tick(119_000, 3_600_000);
    undone.tick(121_000, 3_600_000);
    undone.tick(165_500, 3_600_000);
    await undo(undone.store);
    undone.tick(120_500, 3_600_000);
    assert.deepEqual(undone.seeks, [165_000, 120_000]);
    assert.equal(buttonSpan(undone.store), null);
  });

  it('a 5 s rewind from the lock screen into an ad counts, paused or playing at 2x (round 3: Neon F1, Carbon F3)', async () => {
    const paused = await streaming(twoAds);
    paused.tick(145_000, 0, PAUSED);
    paused.tick(140_000, 0, PAUSED);
    paused.tick(141_000, 3_600_000);
    assert.deepEqual(paused.seeks, []);

    // Statuses every 0.5 s at 2x: the next one lands 4 s back.
    const fast = await streaming(twoAds);
    fast.tick(150_000, 0);
    fast.tick(151_000, 0);
    fast.tick(147_000, 0);
    fast.tick(148_000, 3_600_000);
    assert.deepEqual(fast.seeks, []);
  });

  it('a lock-screen rewind after a paused seek in the app is measured from that seek (round 3: Carbon F3)', async () => {
    const { store, seeks, tick } = await streaming(twoAds);
    tick(50_000, 0, PAUSED);
    await seekTo(store, 180_000);
    // No status while paused; then the lock screen rewinds into the ad.
    tick(135_000, 0, PAUSED);
    tick(136_000, 3_600_000);
    assert.deepEqual(seeks, [180_000]);
  });

  it('jitter under 2 s is no rewind: the ad is still skipped once its length is known (round 3)', async () => {
    const { seeks, tick } = await streaming(twoAds);
    tick(150_000, 0);
    tick(148_500, 0);
    tick(149_000, 3_600_000);
    assert.deepEqual(seeks, [165_000]);
  });

  it("Undo returns to an ad's start past the feed's length (round 3: Neon F2, Carbon F4)", async () => {
    // The feed says 3,600 s, the server measured 3,700 s, and the stream reports no length.
    const { store, seeks, tick } = await streaming(lookupAds(3700, 3610, 3640));
    tick(3_615_000, 0);
    await pressSkipAd(store);
    await undo(store);
    assert.deepEqual(seeks, [3_640_000, 3_610_000]);
  });

  it("never skips a note's ads on the feed's length; only the server-measured length counts (Astra F2, Neon F1, Carbon F1)", async () => {
    const note = (key: string, over: Record<string, unknown>) => {
      const n = { id: key, episodeKey: key, episodeId: EP, status: 'ready', durationSec: 3600, adSegments: [AD], updatedAt: 1, ...over };
      return { notes: [n], notesByKey: { [key]: n } };
    };
    const feedOnly = await streaming((key) => note(key, {}));
    feedOnly.tick(125_000, 3_600_000);
    assert.deepEqual(feedOnly.seeks, []);

    const measured = await streaming((key) => note(key, { measuredDurationSec: 3600.4 }));
    measured.tick(125_000, 3_600_000);
    assert.deepEqual(measured.seeks, [165_000]);
  });
});

describe('1.0.4 final check: a switch to a shorter video never starts past its end (Astra F8)', () => {
  const EP = 'video-variant';
  const AUDIO_MS = 3_600_000;
  /** Minute 57 of the audio; its MP4 lasts 56 minutes. */
  const AUDIO_AT_MS = 3_420_000;
  const VIDEO_MS = 3_360_000;
  const loadedAt = (generation: number) => ({ generation, effectiveRate: 1, superseded: false, playingLocal: false });

  async function switchedAt(positionMs: number) {
    const { store, player } = playbackRuntime();
    const episode = episodeFixture(EP, {
      alternateMediaUrl: 'https://cdn.example.com/v.mp4',
      alternateMediaType: 'video',
      alternateMimeType: 'video/mp4',
    });
    store.setState({ episodes: [episode], podcasts: [podcastFixture('show')] });
    const loads: Record<string, unknown>[] = [];
    player.loadAndPlay = async (params: Record<string, unknown>) => {
      loads.push(params);
      return loadedAt(loads.length);
    };
    await (store.getState().playEpisode as (id: string) => Promise<void>)(EP);
    player.onStatusCallback?.({
      generation: 1,
      episodeId: EP,
      mediaType: 'audio',
      positionMs,
      durationMs: AUDIO_MS,
      isPlaying: true,
      isBuffering: false,
      isLoaded: true,
      didJustFinish: false,
      effectivePlaybackRate: 1,
      error: null,
    });
    await (store.getState().switchCurrentEpisodeMediaVariant as (id: string) => Promise<unknown>)(EP);
    assert.equal(loads.length, 2);
    return loads[1] as { startPositionMs: number; startCheck?: Parameters<ReturnType<typeof createLoadStartGuard>['begin']>[1]; overrideMediaType: string };
  }

  /** Where the player's start seek goes once it has measured the video (the round-4 guard). */
  function startSeek(load: Awaited<ReturnType<typeof switchedAt>>, measuredMs: number): number {
    const guard = createLoadStartGuard();
    guard.begin(2, load.startCheck ?? null);
    return guard.seekTarget(2, load.startPositionMs, measuredMs, true);
  }

  it('starts inside the measured video when the audio position lies past its end', async () => {
    const load = await switchedAt(AUDIO_AT_MS);
    assert.equal(load.overrideMediaType, 'video');
    assert.equal(load.startPositionMs, AUDIO_AT_MS);
    assert.ok(startSeek(load, VIDEO_MS) < VIDEO_MS, 'never a seek past the end, which would finish the episode');
  });

  it('keeps the audio position exactly when the video is long enough', async () => {
    const load = await switchedAt(AUDIO_AT_MS);
    assert.equal(startSeek(load, AUDIO_MS), AUDIO_AT_MS);
  });
});

describe('Inline YouTube: the store hands play, pause and seek to the video playing inline', () => {
  it('routes the player\'s, lock screen\'s and CarPlay\'s controls to the video, never the podcast', async () => {
    const [, storeModule, playerModule, inlineModule] = loadInOrder([
      NOTES,
      STORE,
      'engine/playback/audioController.ts',
      'engine/playback/inlineYoutube.ts',
    ]);
    const store = storeModule.usePineStore as StoreLike;
    const player = playerModule.audioController as Player;
    const podcastCalls: string[] = [];
    player.pause = () => podcastCalls.push('pause');
    player.play = () => podcastCalls.push('play');
    player.seekToMs = async (ms: number) => {
      podcastCalls.push(`seek ${ms}`);
      return true;
    };
    store.setState({ episodes: [episodeFixture('A')], podcasts: [podcastFixture('show')] });
    const video: string[] = [];
    const create = inlineModule.createInlineVideoSession as (deps: Record<string, unknown>) => Record<string, (...args: unknown[]) => unknown>;
    const session = create({
      pauseAudio: () => {},
      returnToAudio: async () => {},
      showAudioPosition: () => {},
      openExternally: async () => {},
      showHud: () => {},
      now: () => 0,
      schedule: () => () => {},
      onChange: () => {},
    });
    const source = { kind: 'youtube', url: 'https://youtu.be/dQw4w9WgXcQ', youtubeVideoId: 'dQw4w9WgXcQ' };
    const timing = { chapterOffsets: [], nudgeSec: 0, savesShowOffset: false };
    assert.equal(session.start({ episodeId: 'A', podcastId: 'show', source, timing, audioPositionSec: 600 }), true);
    session.attach({
      play: () => video.push('play'),
      pause: () => video.push('pause'),
      seekTo: (sec: number) => video.push(`seek ${sec}`),
    });
    // Ready, it plays; the listener paused it with YouTube's own control: Play plays it again.
    session.handle({ type: 'ready' });
    session.handle({ type: 'state', time: 597, state: 1, vid: 'dQw4w9WgXcQ' });
    session.handle({ type: 'state', time: 597, state: 2, vid: 'dQw4w9WgXcQ' });
    const state = () => store.getState();
    await (state().togglePlayPause as () => Promise<void>)();
    (state().pausePlayback as () => void)();
    await (state().seekToMs as (ms: number) => Promise<void>)(120_000);
    assert.deepEqual(video, ['play', 'play', 'pause', 'seek 120']);
    assert.deepEqual(podcastCalls, [], 'the podcast player is untouched while the video plays');
    session.abandon();
    assert.equal((inlineModule.currentInlineTransport as () => unknown)(), null, 'the podcast takes its controls back');
  });
});

describe('Inline YouTube review F4: the podcast\'s live place follows the video', () => {
  it('a skip while the video plays counts from the video\'s place, not where the podcast paused', async () => {
    const [, storeModule, playerModule, downloadsModule, inlineModule] = loadInOrder([
      NOTES,
      STORE,
      'engine/playback/audioController.ts',
      'engine/downloads/downloadManager.ts',
      'engine/playback/inlineYoutube.ts',
    ]);
    downloadsModule.canStreamOnCurrentNetwork = async () => ({ allowed: true });
    const store = storeModule.usePineStore as StoreLike;
    const player = playerModule.audioController as Player;
    player.pause = () => {};
    player.play = () => {};
    player.seekToMs = async () => true;
    player.loadAndPlay = async () => ({ generation: 1, effectiveRate: 1, superseded: false, playingLocal: false });
    store.setState({ episodes: [episodeFixture('A')], podcasts: [podcastFixture('show')] });
    const state = () => store.getState();
    await (state().playEpisode as (id: string) => Promise<void>)('A');
    (state().pausePlayback as () => void)();
    const video: string[] = [];
    const create = inlineModule.createInlineVideoSession as (deps: Record<string, unknown>) => Record<string, (...args: unknown[]) => unknown>;
    const session = create({
      pauseAudio: () => {},
      returnToAudio: async () => {},
      showAudioPosition: (episodeId: string, audioSec: number) =>
        (state().showInlineVideoPosition as (id: string, ms: number) => void)(episodeId, audioSec * 1000),
      openExternally: async () => {},
      showHud: () => {},
      now: () => 0,
      schedule: () => () => {},
      onChange: () => {},
    });
    const source = { kind: 'youtube', url: 'https://youtu.be/dQw4w9WgXcQ', youtubeVideoId: 'dQw4w9WgXcQ' };
    session.start({ episodeId: 'A', podcastId: 'show', source, timing: { chapterOffsets: [], nudgeSec: 0, savesShowOffset: false }, audioPositionSec: 0 });
    session.attach({ play: () => {}, pause: () => {}, seekTo: (sec: number) => video.push(`seek ${sec}`) });
    session.handle({ type: 'time', time: 0, state: 1, vid: 'dQw4w9WgXcQ' });
    session.handle({ type: 'time', time: 1500, state: 1, vid: 'dQw4w9WgXcQ' });
    assert.equal((state().playback as { positionMs: number }).positionMs, 1_500_000);
    await (state().skipForward as () => Promise<void>)();
    assert.deepEqual(video, ['seek 1530'], 'from the video\'s 25:00, not the podcast\'s 0:00');
    session.abandon();
  });
});

describe('Inline YouTube final check: stopping the video keeps its place for the podcast (Neon F6, Carbon F5)', () => {
  async function checkVideoPlace(unmark: boolean | 'bulk' | 'unchanged') {
    const [, storeModule, playerModule, downloadsModule, inlineModule] = loadInOrder([
      NOTES,
      STORE,
      'engine/playback/audioController.ts',
      'engine/downloads/downloadManager.ts',
      'engine/playback/inlineYoutube.ts',
    ]);
    downloadsModule.canStreamOnCurrentNetwork = async () => ({ allowed: true });
    const store = storeModule.usePineStore as StoreLike;
    const player = playerModule.audioController as Player;
    const seeks: number[] = [];
    player.pause = () => {};
    player.play = () => {};
    player.seekToMs = async (ms: number) => {
      seeks.push(ms);
      return true;
    };
    player.loadAndPlay = async () => ({ generation: 1, effectiveRate: 1, superseded: false, playingLocal: false });
    store.setState({ episodes: [episodeFixture('A')], podcasts: [podcastFixture('show')] });
    const state = () => store.getState();
    await (state().playEpisode as (id: string) => Promise<void>)('A');
    (state().pausePlayback as () => void)();
    const create = inlineModule.createInlineVideoSession as (deps: Record<string, unknown>) => Record<string, (...args: unknown[]) => unknown>;
    const session = create({
      pauseAudio: () => {},
      returnToAudio: async () => {},
      showAudioPosition: (episodeId: string, audioSec: number) =>
        (state().showInlineVideoPosition as (id: string, ms: number) => void)(episodeId, audioSec * 1000),
      openExternally: async () => {},
      showHud: () => {},
      now: () => 0,
      schedule: () => () => {},
      onChange: () => {},
    });
    const source = { kind: 'youtube', url: 'https://youtu.be/dQw4w9WgXcQ', youtubeVideoId: 'dQw4w9WgXcQ' };
    session.start({ episodeId: 'A', podcastId: 'show', source, timing: { chapterOffsets: [], nudgeSec: 0, savesShowOffset: false }, audioPositionSec: 0 });
    session.attach({ play: () => {}, pause: () => {}, seekTo: () => {} });
    // The first report saves the place; the next within 10 s only shows it.
    session.handle({ type: 'time', time: 600, state: 1, vid: 'dQw4w9WgXcQ' });
    session.handle({ type: 'time', time: 1500, state: 1, vid: 'dQw4w9WgXcQ' });
    seeks.length = 0;
    let land!: (ok: boolean) => void;
    const pending = new Promise<boolean>(resolve => { land = resolve; });
    player.seekToMs = (ms: number) => { seeks.push(ms); return pending; };
    if (typeof unmark === 'string') {
      const before = state().episodes;
      if (unmark === 'bulk') store.setState({ episodes: [{ ...(before as object[])[0], isPlayed: true }] });
      await (state().batchMarkEpisodesPlayed as (ids: string[], played: boolean) => Promise<void>)(['A'], false);
      if (unmark === 'unchanged') {
        assert.equal(state().episodes, before);
        assert.ok((inlineModule.currentInlineTransport as () => unknown)());
        assert.deepEqual(seeks, []);
        return;
      }
    } else if (unmark) await (state().setEpisodePlayed as (id: string, played: boolean) => Promise<void>)('A', false);
    else (state().stopInlineVideoHere as () => void)();
    if (unmark) {
      player.onStatusCallback?.({ episodeId: 'A', generation: 1, isLoaded: true, isPlaying: false,
        positionMs: 3_500_000, durationMs: 3_600_000, mediaType: 'audio' });
      assert.equal((state().episodes as { isPlayed: boolean }[])[0].isPlayed, false);
      assert.equal((state().playback as { positionMs: number }).positionMs, 1_500_000);
    }
    land(true);
    await flush();
    const episodes = state().episodes as { id: string; positionMs: number }[];
    assert.equal((inlineModule.currentInlineTransport as () => unknown)(), null);
    assert.equal(episodes.find((e) => e.id === 'A')?.positionMs, 1_500_000);
    assert.deepEqual(seeks, [1_500_000]);
  }

  it("commits the video's place and moves the paused podcast there", () => checkVideoPlace(false));
  it('Mark Unplayed hands back inline video and keeps the mapped point', () => checkVideoPlace(true));
  it('bulk unmark ignores stale native time during handback', () => checkVideoPlace('bulk'));
  it('bulk unmark leaves an unplayed inline episode alone', () => checkVideoPlace('unchanged'));

  it('a stale variant tap cannot load behind YouTube, and a fresh episode stops it before loading', async () => {
    const [, storeModule, playerModule, downloads, transport] = loadInOrder([
      NOTES, STORE, 'engine/playback/audioController.ts', 'engine/downloads/downloadManager.ts',
      'engine/playback/inlineYoutubeTransport.ts',
    ]);
    const store = storeModule.usePineStore as StoreLike;
    const player = playerModule.audioController as Player;
    const calls: string[] = [];
    downloads.canStreamOnCurrentNetwork = async () => ({ allowed: true });
    player.seekToMs = async () => true;
    player.loadAndPlay = async () => {
      calls.push('load');
      return { generation: 1, effectiveRate: 1, superseded: false, playingLocal: false };
    };
    store.setState({
      episodes: [episodeFixture('A', {
        alternateMediaType: 'video', alternateMediaUrl: 'https://cdn.example.com/a.mp4',
      }), episodeFixture('B', { mediaType: 'video', mediaUrl: 'https://cdn.example.com/b.mp4' })],
      podcasts: [podcastFixture('show')],
      playback: { ...(store.getState().playback as object), currentEpisodeId: 'A' },
    });
    const inline = transport as typeof import('../playback/inlineYoutubeTransport');
    const video = {
      isPlaying: () => true,
      isMainPlaying: () => true,
      startedAt: () => 0,
      pause: () => calls.push('pause'),
      togglePlay: () => calls.push('toggle'),
      seekToAudioMs: () => {},
      handBack: async () => {},
      stop: () => {
        calls.push('stop');
        inline.releaseInlineTransport(video);
      },
    };
    inline.takeInlineTransport(video);
    const state = store.getState();
    await (state.togglePlayPause as () => Promise<void>)();
    (state.pausePlayback as () => void)();
    assert.equal(await (state.switchCurrentEpisodeMediaVariant as (id: string) => Promise<unknown>)('A'), null);
    assert.deepEqual(calls, ['toggle', 'pause']);
    await (state.playEpisode as (id: string) => Promise<void>)('B');
    await flush();
    assert.deepEqual(calls, ['toggle', 'pause', 'stop', 'load']);
    assert.equal(inline.currentInlineTransport(), null);
  });

  it('a playing status from before the pause never ends a video just started (Neon F3)', async () => {
    const [, storeModule, playerModule, downloadsModule, inlineModule] = loadInOrder([
      NOTES,
      STORE,
      'engine/playback/audioController.ts',
      'engine/downloads/downloadManager.ts',
      'engine/playback/inlineYoutube.ts',
    ]);
    downloadsModule.canStreamOnCurrentNetwork = async () => ({ allowed: true });
    const store = storeModule.usePineStore as StoreLike;
    const player = playerModule.audioController as Player;
    player.pause = () => {};
    player.play = () => {};
    player.seekToMs = async () => true;
    player.loadAndPlay = async () => ({ generation: 1, effectiveRate: 1, superseded: false, playingLocal: false });
    store.setState({ episodes: [episodeFixture('A')], podcasts: [podcastFixture('show')] });
    const state = () => store.getState();
    await (state().playEpisode as (id: string) => Promise<void>)('A');
    const create = inlineModule.createInlineVideoSession as (deps: Record<string, unknown>) => Record<string, (...args: unknown[]) => unknown>;
    let handedBack = 0;
    const session = create({
      pauseAudio: () => (state().pausePlayback as () => void)(),
      returnToAudio: async () => {
        handedBack += 1;
      },
      showAudioPosition: () => {},
      openExternally: async () => {},
      showHud: () => {},
      now: () => Date.now(),
      schedule: () => () => {},
      onChange: () => {},
    });
    const source = { kind: 'youtube', url: 'https://youtu.be/dQw4w9WgXcQ', youtubeVideoId: 'dQw4w9WgXcQ' };
    session.start({ episodeId: 'A', podcastId: 'show', source, timing: { chapterOffsets: [], nudgeSec: 0, savesShowOffset: false }, audioPositionSec: 0 });
    const status = (isPlaying: boolean) => ({
      generation: 1, episodeId: 'A', mediaType: 'audio', positionMs: 60_000, durationMs: 3_600_000,
      isPlaying, isBuffering: false, isLoaded: true, didJustFinish: false, effectivePlaybackRate: 1, error: null,
    });
    player.onStatusCallback?.(status(true));
    await flush();
    assert.equal(handedBack, 0, 'the echo of the play before the pause');
    player.onStatusCallback?.(status(false));
    player.onStatusCallback?.(status(true));
    await flush();
    assert.equal(handedBack, 1, 'a play after the pause landed is the listener\'s');
    session.abandon();
  });
});

describe('Free-space final check: a failed import save deletes the imported file (Astra follow-up F1)', () => {
  const COPY = 'file:///doc/pine_media/imported_x.mp3';
  const URL_DOWNLOAD = 'file:///doc/pine_media/impurl_x.mp3';
  const LOCAL_FILE = { uri: 'file:///inbox/talk.mp3', name: 'talk.mp3', mimeType: 'audio/mpeg', size: 10 };
  const MEDIA_URL = { url: 'https://cdn.example.com/talk.mp3' };
  const diskFull = async () => {
    throw new Error('disk full');
  };

  /** The real store; the file steps succeed, every database write succeeds unless a test fails one. */
  function importRuntime() {
    const r = playbackRuntime();
    const deleted: string[] = [];
    r.downloads.deleteLocalMediaFile = (uri: string) => deleted.push(uri);
    r.downloads.copyImportedMediaFile = async () => ({ localFileUri: COPY, fileSizeBytes: 10 });
    r.downloads.downloadDirectMediaToLibrary = async () => ({
      normalizedUrl: MEDIA_URL.url,
      localFileUri: URL_DOWNLOAD,
      fileSizeBytes: 10,
      title: 'Talk',
      filename: 'talk.mp3',
      mimeType: 'audio/mpeg',
      mediaType: 'audio',
    });
    r.database.upsertPodcast = async () => {};
    r.database.upsertEpisode = async () => {};
    r.store.setState({ episodes: [], podcasts: [], loadChaptersForEpisode: async () => {} });
    const importLocal = () =>
      (r.store.getState().importLocalMediaFile as (file: typeof LOCAL_FILE) => Promise<unknown>)(LOCAL_FILE);
    const importUrl = () =>
      (r.store.getState().importMediaFromUrl as (params: typeof MEDIA_URL) => Promise<unknown>)(MEDIA_URL);
    const episodeCount = () => (r.store.getState().episodes as unknown[]).length;
    return { database: r.database, deleted, importLocal, importUrl, episodeCount };
  }

  it('a local import whose episode write fails deletes its copy and rethrows', async () => {
    const r = importRuntime();
    r.database.upsertEpisode = diskFull;
    await assert.rejects(r.importLocal(), /disk full/);
    assert.deepEqual(r.deleted, [COPY]);
    assert.equal(r.episodeCount(), 0);
  });

  it('a saved local import keeps its copy', async () => {
    const r = importRuntime();
    await r.importLocal();
    assert.deepEqual(r.deleted, []);
    assert.equal(r.episodeCount(), 1);
  });

  it('a URL import whose show or episode write fails deletes its download and rethrows', async () => {
    for (const write of ['upsertPodcast', 'upsertEpisode']) {
      const r = importRuntime();
      r.database[write] = diskFull;
      await assert.rejects(r.importUrl(), /disk full/, write);
      assert.deepEqual(r.deleted, [URL_DOWNLOAD], write);
      assert.equal(r.episodeCount(), 0, write);
    }
  });
});

describe('Perf quick wins R1: Cloud Backup remote sync & startup validation (F1, F2, F3)', () => {
  const flushTimers = () => new Promise<void>((r) => setTimeout(r, 320));

  function makeFakeFs(files: Record<string, string>) {
    class FakeFile {
      uri: string;
      name: string;
      constructor(base: { uri?: string } | string, name?: string) {
        this.name = name ?? String(base).split('/').pop() ?? '';
        this.uri = name ? `${typeof base === 'string' ? base : base.uri}/${name}` : String(base);
      }
      get exists() {
        return Object.prototype.hasOwnProperty.call(files, this.name);
      }
      get size() {
        return files[this.name]?.length ?? 0;
      }
      async text() {
        if (!this.exists) throw new Error('ENOENT');
        return files[this.name];
      }
      create() {}
      async write(content: string) {
        files[this.name] = content;
      }
      move(dest: FakeFile) {
        files[dest.name] = files[this.name];
        delete files[this.name];
      }
      delete() {
        delete files[this.name];
      }
    }
    class FakeDirectory {
      uri: string;
      constructor(base: { uri?: string } | string, name?: string) {
        this.uri = name ? `${typeof base === 'string' ? base : base.uri}/${name}` : String(base);
      }
      get exists() {
        return true;
      }
      create() {}
      list() {
        return [];
      }
    }
    return {
      File: FakeFile,
      Directory: FakeDirectory,
      Paths: { document: { uri: 'file:///doc' }, cache: { uri: 'file:///cache' } },
    };
  }

  it('F1: Pear remote playlist delete/edit, episode state, podcast settings, and gPodder remote actions schedule Cloud Backup while cursor-only syncs stay skipped', async () => {
    const [cloudBackup, storeModule, , databaseModule, gpodderModule, secretsModule] = loadInOrder([
      'engine/storage/cloudBackup.ts',
      STORE,
      NOTES,
      'engine/storage/database.ts',
      'engine/sync/gpodderSync.ts',
      'engine/storage/secureSecrets.ts',
    ]);
    const store = storeModule.usePineStore as StoreLike;
    const database = databaseModule.PineDatabase as Record<string, unknown>;
    database.saveSettings = async () => {};
    database.saveSyncTombstones = async () => {};
    database.upsertPlaylist = async () => {};
    database.deletePlaylist = async () => {};
    database.updatePodcastSettings = async () => {};
    database.updateEpisodeUserStatesBatch = async () => {};
    database.upsertPendingEpisodeStates = async () => {};
    database.deletePendingEpisodeStates = async () => {};
    database.loadGPodderPendingAdds = async () => [];
    database.saveGPodderPendingAdds = async () => {};
    database.markSyncActionsSynced = async () => {};
    database.clearSubscriptionDeltas = async () => {};

    let backupWrites = 0;
    cloudBackup.writeCloudBackupSnapshot = async () => {
      backupWrites++;
      return { backedUpAt: Date.now(), sizeBytes: 128, written: true };
    };

    const show = {
      ...podcastFixture('pod_1'),
      feedUrl: 'https://feeds.example.com/show.xml',
      subscribedAt: 1000,
      updatedAt: 1000,
    };
    const ep = episodeFixture('ep_1', {
      podcastId: 'pod_1',
      guid: 'g1',
      isPlayed: false,
      positionMs: 0,
      updatedAt: 1000,
    });
    const customPl = {
      id: 'pl_custom',
      name: 'Commute',
      icon: 'car',
      isSmart: false,
      isBuiltIn: false,
      sortOrder: 'manual',
      continuousPlay: true,
      manualEpisodeIds: ['ep_1'],
      displayOrder: 5,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const baseSettings = store.getState().settings as Record<string, unknown>;
    const gpodderCfg = {
      ...(baseSettings.gpodder as Record<string, unknown>),
      enabled: true,
      serverUrl: 'https://gpodder.example.test',
      username: 'alice',
      deviceId: 'dev-a',
      hasPassword: true,
      lastSyncedAt: 1000,
      lastSubscriptionsTimestamp: 10,
      lastActionsTimestamp: 10,
    };
    store.setState({
      initialized: true,
      podcasts: [show],
      episodes: [ep],
      playlists: [customPl],
      settings: {
        ...baseSettings,
        gpodder: gpodderCfg,
        cloudBackup: {
          settings: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
          episodes: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
          podcasts: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
          playlists: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
        },
      },
    });
    (secretsModule.SecureSecrets as Record<string, unknown>).getGPodderPassword = async () => 'secret';

    // 1. gPodder cursor-only sync (no remote changes) must NOT schedule Cloud Backup.
    gpodderModule.performGPodderSync = async () => ({
      addedFeedUrls: [],
      removedFeedUrls: [],
      remoteActions: [],
      actionsUploaded: [],
      subscriptionsPushed: false,
      subscriptionsTimestamp: 11,
      actionsTimestamp: 11,
    });
    await (store.getState().syncWithGPodder as () => Promise<unknown>)();
    (store.getState().handleAppBackground as () => void)();
    await flush();
    assert.equal(backupWrites, 0, 'cursor-only gPodder sync should not schedule Cloud Backup');

    // 2. gPodder remote action marking ep_1 played MUST schedule Cloud Backup.
    gpodderModule.performGPodderSync = async () => ({
      addedFeedUrls: [],
      removedFeedUrls: [],
      remoteActions: [
        {
          podcast: 'https://feeds.example.com/show.xml',
          episode: 'https://cdn.example.com/ep_1.mp3',
          guid: 'g1',
          action: 'play',
          timestamp: '2026-12-20T00:00:00Z',
          position: 3600,
          total: 3600,
        },
      ],
      actionsUploaded: [],
      subscriptionsPushed: false,
      subscriptionsTimestamp: 12,
      actionsTimestamp: 12,
    });
    await (store.getState().syncWithGPodder as () => Promise<unknown>)();
    (store.getState().handleAppBackground as () => void)();
    await flush();
    assert.equal(backupWrites, 1, 'gPodder remote episode state change must schedule Cloud Backup');

    // 3. gPodder unmatched remote action adding a pending episode state MUST schedule Cloud Backup.
    gpodderModule.performGPodderSync = async () => ({
      addedFeedUrls: [],
      removedFeedUrls: [],
      remoteActions: [
        {
          podcast: 'https://feeds.example.com/show.xml',
          episode: 'https://cdn.example.com/unfetched_ep.mp3',
          guid: 'g-unfetched',
          action: 'play',
          timestamp: '2026-12-20T00:01:00Z',
          position: 1200,
          total: 3600,
        },
      ],
      actionsUploaded: [],
      subscriptionsPushed: false,
      subscriptionsTimestamp: 13,
      actionsTimestamp: 13,
    });
    await (store.getState().syncWithGPodder as () => Promise<unknown>)();
    (store.getState().handleAppBackground as () => void)();
    await flush();
    assert.equal(backupWrites, 2, 'gPodder unmatched remote action (pending state) must schedule Cloud Backup');

    // 4. Remote podcast settings edit (fromRemote: true, as Pear applyPeerSettings calls) MUST schedule Cloud Backup.
    await (
      store.getState().updatePodcastSettings as (
        id: string,
        patch: Record<string, unknown>,
        pw?: string,
        opts?: { fromRemote?: boolean; remoteUpdatedAt?: number }
      ) => Promise<void>
    )('pod_1', { playbackSpeed: 1.5 }, undefined, { fromRemote: true, remoteUpdatedAt: 2000 });
    (store.getState().handleAppBackground as () => void)();
    await flush();
    assert.equal(backupWrites, 3, 'remote podcast settings update must schedule Cloud Backup');
  });

  it('F1 (Pear): peer deleting a custom playlist or updating episode state schedules Cloud Backup', async () => {
    let onRemoteSnapshot: ((snap: unknown) => void) | undefined;
    const registry = new Map<string, { exports: ModuleExports }>();
    const loadShared = (rel: string): ModuleExports => {
      const full = path.join(SRC, rel);
      const load = (file: string): ModuleExports => {
        const cached = registry.get(file);
        if (cached) return cached.exports;
        const mod = { exports: {} as ModuleExports };
        registry.set(file, mod);
        if (file.endsWith('.json')) {
          mod.exports = JSON.parse(fs.readFileSync(file, 'utf8'));
          return mod.exports;
        }
        const requireFn = (spec: string): unknown => {
          if (spec.startsWith('.')) return load(resolveRelative(file, spec));
          return REAL_PACKAGES.test(spec) ? requireFromRoot(spec) : stub();
        };
        const timerNames = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
        const run = new Function('require', 'module', 'exports', ...timerNames, compile(file));
        run(requireFn, mod, mod.exports, ...timerNames.map((name) => appTimers[name]));
        return mod.exports;
      };
      return load(full);
    };

    const pearMod = loadShared('engine/sync/pearSyncClient.ts');
    const pearInst = pearMod.pearSyncClient as {
      setListeners: (l: { onRemoteSnapshot?: (snap: unknown) => void }) => void;
    };
    const origSet = pearInst.setListeners.bind(pearInst);
    pearInst.setListeners = (l) => {
      onRemoteSnapshot = l.onRemoteSnapshot;
      origSet(l);
    };
    const cbMod = loadShared('engine/storage/cloudBackup.ts');
    const dbMod = loadShared('engine/storage/database.ts');
    loadShared(NOTES);
    const stMod = loadShared(STORE);

    const database = dbMod.PineDatabase as Record<string, unknown>;
    database.saveSettings = async () => {};
    database.saveSyncTombstones = async () => {};
    database.upsertPlaylist = async () => {};
    database.deletePlaylist = async () => {};
    database.updateEpisodeUserStatesBatch = async () => {};

    let writes = 0;
    cbMod.writeCloudBackupSnapshot = async () => {
      writes++;
      return { backedUpAt: Date.now(), sizeBytes: 128, written: true };
    };

    const store = stMod.usePineStore as StoreLike;
    const show = {
      ...podcastFixture('pod_1'),
      feedUrl: 'https://feeds.example.com/show.xml',
      subscribedAt: 1000,
    };
    const ep = episodeFixture('ep_1', { podcastId: 'pod_1', guid: 'g1', isPlayed: false, updatedAt: 1000 });
    const customPl = {
      id: 'pl_custom',
      name: 'Commute',
      icon: 'car',
      isSmart: false,
      isBuiltIn: false,
      sortOrder: 'manual',
      continuousPlay: true,
      manualEpisodeIds: [],
      displayOrder: 5,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const baseSettings = store.getState().settings as Record<string, unknown>;
    store.setState({
      initialized: true,
      podcasts: [show],
      episodes: [ep],
      playlists: [customPl],
      settings: {
        ...baseSettings,
        cloudBackup: {
          settings: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
          episodes: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
          podcasts: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
          playlists: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
        },
      },
    });
    assert.ok(onRemoteSnapshot, 'Pear listener must be registered');

    // Peer deletes custom playlist -> must schedule Cloud Backup.
    (onRemoteSnapshot as (snap: unknown) => void)({
      version: 1,
      deviceId: 'peer-device',
      generatedAt: 5000,
      subscriptions: {
        'https://feeds.example.com/show.xml': {
          feedUrl: 'https://feeds.example.com/show.xml',
          title: 'show',
          subscribedAt: 1000,
          updatedAt: 1000,
          settings: DEFAULT_PODCAST_SETTINGS,
          settingsUpdatedAt: 1000,
          deleted: false,
        },
      },
      episodes: {},
      playlists: {
        pl_custom: {
          id: 'pl_custom',
          deleted: true,
          updatedAt: 5000,
        },
      },
      deletedBookmarks: {},
    });
    await flush();
    await flush();
    (store.getState().handleAppBackground as () => void)();
    await flush();
    assert.equal(writes, 1, 'Pear remote playlist deletion must schedule Cloud Backup');

    // Peer marks episode played -> must schedule Cloud Backup.
    (onRemoteSnapshot as (snap: unknown) => void)({
      version: 1,
      deviceId: 'peer-device',
      generatedAt: 6000,
      subscriptions: {
        'https://feeds.example.com/show.xml': {
          feedUrl: 'https://feeds.example.com/show.xml',
          title: 'show',
          subscribedAt: 1000,
          updatedAt: 1000,
          settings: DEFAULT_PODCAST_SETTINGS,
          settingsUpdatedAt: 1000,
          deleted: false,
        },
      },
      episodes: {
        'https://feeds.example.com/show.xml::g1': {
          podcastFeedUrl: 'https://feeds.example.com/show.xml',
          guid: 'g1',
          positionMs: 3_600_000,
          isPlayed: true,
          playedAt: 6000,
          isStarred: false,
          bookmarks: [],
          updatedAt: 6000,
        },
      },
      playlists: {
        pl_custom: {
          id: 'pl_custom',
          deleted: true,
          updatedAt: 5000,
        },
      },
      deletedBookmarks: {},
    });
    await flush();
    await flush();
    (store.getState().handleAppBackground as () => void)();
    await flush();
    assert.equal(writes, 2, 'Pear remote episode played state must schedule Cloud Backup');

    // Zero-diff Pear snapshot (only deletedBookmarks tombstone for unknown bookmark) must NOT schedule Cloud Backup.
    (onRemoteSnapshot as (snap: unknown) => void)({
      version: 1,
      deviceId: 'peer-device',
      generatedAt: 7000,
      subscriptions: {
        'https://feeds.example.com/show.xml': {
          feedUrl: 'https://feeds.example.com/show.xml',
          title: 'show',
          subscribedAt: 1000,
          updatedAt: 1000,
          settings: DEFAULT_PODCAST_SETTINGS,
          settingsUpdatedAt: 1000,
          deleted: false,
        },
      },
      episodes: {},
      playlists: {},
      deletedBookmarks: { bm_unknown: 7000 },
    });
    await flush();
    await flush();
    (store.getState().handleAppBackground as () => void)();
    await flush();
    assert.equal(writes, 2, 'tombstone-only Pear merge must not schedule Cloud Backup');
  });

  it('F2: truncated primary backup ending in } still falls through to .bak and restores Notes credit key', async () => {
    const recoveryKey = `pine_${'b'.repeat(64)}`;
    const validBak = JSON.stringify({
      schemaVersion: 1,
      app: 'Spruce',
      updatedAt: 1000,
      deviceId: 'old-device',
      categories: {
        settings: { included: true, backedUpAt: 1000 },
        episodes: { included: true, backedUpAt: 1000 },
        podcasts: { included: true, backedUpAt: 1000 },
        playlists: { included: true, backedUpAt: 1000 },
      },
      notesCreditKey: recoveryKey,
    });
    const fakeFs = makeFakeFs({
      // Truncated right after inner object `categories: {}` — starts with `{`, ends with `}`, no `"notesCreditKey"`!
      'pine_cloud_backup.json': '{"schemaVersion":1,"app":"Spruce","categories":{}',
      'pine_cloud_backup.json.bak': validBak,
    });
    const [cloudBackup, notesStorage, storeModule, notesModule, databaseModule] = loadInOrder(
      [
        'engine/storage/cloudBackup.ts',
        'engine/notes/notesStorage.ts',
        STORE,
        NOTES,
        'engine/storage/database.ts',
      ],
      { 'expo-file-system': fakeFs }
    );
    void cloudBackup;
    notesStorage.loadPersistedCreditKey = async () => null;
    const database = databaseModule.PineDatabase as Record<string, unknown>;
    const show = { ...podcastFixture('pod_1'), feedUrl: 'https://feeds.example.com/show.xml' };
    const baseSettings = (storeModule.usePineStore as StoreLike).getState().settings as Record<string, unknown>;
    database.loadAll = async () => ({
      podcasts: [show],
      episodes: [],
      playlists: [],
      settings: { ...baseSettings, autoRefreshIntervalMinutes: 0 },
      syncActions: [],
      subscriptionDeltas: [],
      tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {}, deletedBookmarks: {} },
      v4vCheckCache: { feedCheckedAt: {}, dirNegativeAt: {} },
      stats: {},
      lastEpisodeId: null,
      lastQueueIds: [],
      lastPlaylistId: null,
      lastQueueEdits: null,
      lastPassedIds: null,
      lastFallbackIds: null,
      lastQueueWrapped: false,
      logs: [],
      smartSpeedSavedSeconds: 0,
    });
    database.loadFeedListings = async () => ({});
    database.loadArchivePlaybackProgress = async () => ({});
    database.loadPendingEpisodeStates = async () => [];
    database.deletePendingEpisodeStates = async () => {};
    database.loadDirectoryIdentities = async () => ({});
    database.saveDirectoryIdentities = async () => {};
    database.saveSettings = async () => {};
    database.upsertPodcast = async () => {};

    const adopted: string[] = [];
    (notesModule.usePineNotesStore as StoreLike).setState({
      initialized: true,
      initializeNotes: async () => {},
      wallet: { ...((notesModule.usePineNotesStore as StoreLike).getState().wallet as object), creditKey: null },
      adoptBackupCreditKey: async (key: string) => {
        adopted.push(key);
        return 'verified';
      },
    });

    await ((storeModule.usePineStore as StoreLike).getState().initialize as () => Promise<void>)();
    await flushTimers();
    await flush();
    assert.deepEqual(adopted, [recoveryKey], 'must fall through truncated primary to .bak and recover credit key');
  });

  it('F3: populated library with local Notes key still repairs a nonempty corrupt primary backup on startup', async () => {
    const fakeFs = makeFakeFs({
      'pine_cloud_backup.json': '{"schemaVersion":1,"app":"Spruce","corrupt":',
    });
    const [cloudBackup, notesStorage, storeModule, notesModule, databaseModule] = loadInOrder(
      [
        'engine/storage/cloudBackup.ts',
        'engine/notes/notesStorage.ts',
        STORE,
        NOTES,
        'engine/storage/database.ts',
      ],
      { 'expo-file-system': fakeFs }
    );
    notesStorage.loadPersistedCreditKey = async () => `pine_${'a'.repeat(40)}`;
    const database = databaseModule.PineDatabase as Record<string, unknown>;
    const show = { ...podcastFixture('pod_1'), feedUrl: 'https://feeds.example.com/show.xml' };
    const baseSettings = (storeModule.usePineStore as StoreLike).getState().settings as Record<string, unknown>;
    database.loadAll = async () => ({
      podcasts: [show],
      episodes: [],
      playlists: [],
      settings: {
        ...baseSettings,
        autoRefreshIntervalMinutes: 0,
        cloudBackup: {
          settings: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
          episodes: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
          podcasts: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
          playlists: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
        },
      },
      syncActions: [],
      subscriptionDeltas: [],
      tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {}, deletedBookmarks: {} },
      v4vCheckCache: { feedCheckedAt: {}, dirNegativeAt: {} },
      stats: {},
      lastEpisodeId: null,
      lastQueueIds: [],
      lastPlaylistId: null,
      lastQueueEdits: null,
      lastPassedIds: null,
      lastFallbackIds: null,
      lastQueueWrapped: false,
      logs: [],
      smartSpeedSavedSeconds: 0,
    });
    database.loadFeedListings = async () => ({});
    database.loadArchivePlaybackProgress = async () => ({});
    database.loadPendingEpisodeStates = async () => [];
    database.deletePendingEpisodeStates = async () => {};
    database.loadDirectoryIdentities = async () => ({});
    database.saveDirectoryIdentities = async () => {};
    database.saveSettings = async () => {};

    let repaired = 0;
    cloudBackup.writeCloudBackupSnapshot = async () => {
      repaired++;
      return { backedUpAt: Date.now(), sizeBytes: 128, written: true };
    };
    (notesModule.usePineNotesStore as StoreLike).setState({
      initialized: true,
      wallet: {
        ...((notesModule.usePineNotesStore as StoreLike).getState().wallet as object),
        creditKey: `pine_${'a'.repeat(40)}`,
      },
    });

    await ((storeModule.usePineStore as StoreLike).getState().initialize as () => Promise<void>)();
    await flushTimers();
    await flush();
    ((storeModule.usePineStore as StoreLike).getState().handleAppBackground as () => void)();
    await flush();
    assert.equal(repaired, 1, 'corrupt primary backup must be repaired on startup');
  });

  it('F7: HTTP 304 feed refresh still runs scoped retention cleanup for time-expired played downloads', async () => {
    const [feedParser, storeModule, , databaseModule, downloads] = loadInOrder([
      'engine/parser/feedParser.ts',
      STORE,
      NOTES,
      'engine/storage/database.ts',
      'engine/downloads/downloadManager.ts',
    ]);
    const deletedUris: string[] = [];
    const clearedIds: string[][] = [];
    downloads.deleteLocalMediaFile = (uri: string | undefined) => {
      if (uri) deletedUris.push(uri);
    };
    const database = databaseModule.PineDatabase as Record<string, unknown>;
    database.upsertPodcast = async () => {};
    database.clearDownloadsBatch = async (ids: string[]) => {
      clearedIds.push([...ids]);
    };
    feedParser.fetchAndParseFeed = async () => ({
      notModified: true,
      parsed: null,
      etag: '"v1"',
      lastModified: null,
      finalUrl: 'https://feeds.example.com/show.xml',
    });

    const store = storeModule.usePineStore as StoreLike;
    const now = Date.now();
    const show = {
      ...podcastFixture('pod_304'),
      feedUrl: 'https://feeds.example.com/show.xml',
      artworkUrl: 'https://cdn.example.com/art.jpg',
      valueBlock: { type: 'lightning', method: 'keysend', recipients: [] },
      settings: {
        ...DEFAULT_PODCAST_SETTINGS,
        autoDeletePlayed: 'after_24h',
        episodesToKeep: 'all',
      },
    };
    const expiredEp = episodeFixture('ep_expired', {
      podcastId: 'pod_304',
      isPlayed: true,
      playedAt: now - 25 * 3_600_000,
      isStarred: false,
      downloadStatus: 'downloaded',
      localFileUri: 'file:///doc/pine_media/ep_expired.mp3',
    });
    store.setState({
      initialized: true,
      podcasts: [show],
      episodes: [expiredEp],
    });

    await (store.getState().refreshPodcast as (id: string) => Promise<unknown>)('pod_304');
    assert.deepEqual(deletedUris, ['file:///doc/pine_media/ep_expired.mp3'], '304 must delete expired download');
    assert.deepEqual(clearedIds, [['ep_expired']]);
  });

  it('F8: headless background refresh awaits updated badge submission before returning', async () => {
    let registeredExec: (() => Promise<void>) | null = null;
    const badgeCalls: number[] = [];
    let releaseBadgeWrite!: () => void;
    const badgeGate = new Promise<void>((r) => {
      releaseBadgeWrite = r;
    });
    const fakeNotifications = {
      getPermissionsAsync: async () => ({
        granted: true,
        status: 'granted',
        ios: { allowsBadge: true },
      }),
      setBadgeCountAsync: async (n: number) => {
        if (n > 0) await badgeGate;
        badgeCalls.push(n);
      },
    };
    const [bgTask, feedParser, storeModule, , databaseModule, downloads] = loadInOrder(
      [
        'engine/refresh/backgroundTask.ts',
        'engine/parser/feedParser.ts',
        STORE,
        NOTES,
        'engine/storage/database.ts',
        'engine/downloads/downloadManager.ts',
      ],
      {
        'expo-notifications': fakeNotifications,
        'react-native': {
          Platform: { OS: 'ios' },
          AppState: { currentState: 'background', addEventListener: () => ({ remove: () => {} }) },
        },
      }
    );
    const origSetExec = bgTask.setBackgroundRefreshExecutor as (fn: () => Promise<void>) => void;
    bgTask.setBackgroundRefreshExecutor = (fn: () => Promise<void>) => {
      registeredExec = fn;
      origSetExec(fn);
    };
    downloads.canDownloadOnCurrentNetwork = async () => ({ allowed: true, offline: false });

    const database = databaseModule.PineDatabase as Record<string, unknown>;
    const show = {
      ...podcastFixture('pod_bg'),
      feedUrl: 'https://feeds.example.com/bg.xml',
      artworkUrl: 'https://cdn.example.com/art.jpg',
      valueBlock: { type: 'lightning', method: 'keysend', recipients: [] },
      subscribedAt: 1000,
      lastRefreshedAt: 1000,
      nextRefreshAt: 1000,
    };
    const baseSettings = (storeModule.usePineStore as StoreLike).getState().settings as Record<string, unknown>;
    database.loadAll = async () => ({
      podcasts: [show],
      episodes: [],
      playlists: [],
      settings: {
        ...baseSettings,
        showTabBadges: true,
        autoRefreshIntervalMinutes: 15,
        wifiOnlyRefresh: false,
      },
      syncActions: [],
      subscriptionDeltas: [],
      tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {}, deletedBookmarks: {} },
      v4vCheckCache: { feedCheckedAt: {}, dirNegativeAt: {} },
      stats: {},
      lastEpisodeId: null,
      lastQueueIds: [],
      lastPlaylistId: null,
      lastQueueEdits: null,
      lastPassedIds: null,
      lastFallbackIds: null,
      lastQueueWrapped: false,
      logs: [],
      smartSpeedSavedSeconds: 0,
    });
    database.loadFeedListings = async () => ({});
    database.loadArchivePlaybackProgress = async () => ({});
    database.loadPendingEpisodeStates = async () => [];
    database.deletePendingEpisodeStates = async () => {};
    database.loadDirectoryIdentities = async () => ({});
    database.saveDirectoryIdentities = async () => {};
    database.upsertPodcast = async () => {};
    database.upsertRefreshedEpisodesBatch = async () => {};
    database.upsertEpisodesBatch = async () => {};

    const now = Date.now();
    feedParser.fetchAndParseFeed = async () => ({
      notModified: false,
      etag: '"v2"',
      lastModified: null,
      finalUrl: show.feedUrl,
      parsed: {
        podcast: {
          title: 'BG Show',
          author: 'Author',
          description: '',
          artworkUrl: 'https://cdn.example.com/art.jpg',
          categories: [],
          explicit: false,
        },
        episodes: [
          episodeFixture('ep_bg_new', {
            podcastId: 'pod_bg',
            guid: 'bg-new-1',
            pubDate: now,
            addedAt: now,
            isPlayed: false,
          }),
        ],
        fallbackGuids: new Set<string>(),
      },
    });

    // First initialize registers the background refresh executor; let initial badge write pass after exec starts.
    const store = storeModule.usePineStore as StoreLike;
    await (store.getState().initialize as (opts?: { headless?: boolean }) => Promise<void>)({ headless: true });
    assert.ok(registeredExec, 'background refresh executor must be registered');

    let execDone = false;
    const execPromise = (registeredExec as () => Promise<void>)().then(() => {
      execDone = true;
    });

    // Wait briefly (less than 100ms coalesce delay) while badgeGate blocks native setBadgeCountAsync.
    await new Promise<void>((r) => setTimeout(r, 30));
    assert.equal(execDone, false, 'headless refresh must not complete before badge write finishes');
    releaseBadgeWrite();
    await execPromise;
    assert.equal(execDone, true);
    assert.equal(badgeCalls.at(-1), 1, 'latest unplayed badge count (1) must be submitted before returning');
  });
});

describe('Perf quick wins R2: Android badge notification safety (F1), background badge sync (F4), and global speed apply (F8)', () => {
  const settle = async () => {
    for (let i = 0; i < 6; i++) await flush();
  };

  it('F1a: Android refresh with showTabBadges disabled delivers episode alert without firing delayed setBadgeCountAsync(0); turning badges off still clears', async () => {
    const events: string[] = [];
    const fakeNotifications = {
      getPermissionsAsync: async () => ({ granted: true, status: 'granted' }),
      setBadgeCountAsync: async (n: number) => {
        events.push(`badge:${n}`);
      },
      scheduleNotificationAsync: async (req: { content?: { title?: string } }) => {
        events.push(`notify:${req?.content?.title ?? ''}`);
        return 'notif-1';
      },
    };
    const [, coldRefresh, feedParser, storeModule, , databaseModule, downloads] = loadInOrder(
      [
        'engine/refresh/backgroundTask.ts',
        'engine/refresh/coldRefresh.ts',
        'engine/parser/feedParser.ts',
        STORE,
        NOTES,
        'engine/storage/database.ts',
        'engine/downloads/downloadManager.ts',
      ],
      {
        'expo-notifications': fakeNotifications,
        'react-native': {
          Platform: { OS: 'android' },
          AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
        },
      }
    );
    coldRefresh.alreadyNotified = async () => new Set<string>();
    downloads.canDownloadOnCurrentNetwork = async () => ({ allowed: true, offline: false });

    const database = databaseModule.PineDatabase as Record<string, unknown>;
    database.loadPendingEpisodeStates = async () => [];
    database.deletePendingEpisodeStates = async () => {};
    database.upsertPodcast = async () => {};
    database.upsertRefreshedEpisodesBatch = async () => {};
    database.upsertEpisodesBatch = async () => {};
    database.saveSettings = async () => {};

    const now = Date.now();
    const showId = 'pod_and_f1a';
    const show = {
      ...podcastFixture(showId),
      title: 'Android Alert Show',
      feedUrl: 'https://feeds.example.com/and-f1a.xml',
      artworkUrl: 'https://cdn.example.com/art.jpg',
      valueBlock: { type: 'lightning', method: 'keysend', recipients: [{ name: 'Host', type: 'node', address: '02abc', split: 100 }] },
      subscribedAt: now - 60_000,
      lastRefreshedAt: now - 60_000,
      settings: { ...DEFAULT_PODCAST_SETTINGS, notificationsEnabled: true },
    };
    const existingEp = episodeFixture('ep_old', {
      podcastId: showId,
      guid: 'old-guid',
      pubDate: now - 30_000,
      addedAt: now - 30_000,
      isPlayed: true,
    });

    feedParser.fetchAndParseFeed = async () => ({
      notModified: false,
      etag: '"v2"',
      lastModified: null,
      finalUrl: show.feedUrl,
      parsed: {
        podcast: {
          id: showId,
          feedUrl: show.feedUrl,
          title: show.title,
          author: 'Author',
          description: '',
          artworkUrl: show.artworkUrl,
          valueBlock: show.valueBlock,
          categories: [],
          explicit: false,
        },
        episodes: [
          existingEp,
          episodeFixture('ep_new_f1a', {
            podcastId: showId,
            guid: 'new-guid-f1a',
            title: 'Fresh Episode',
            pubDate: now,
            addedAt: now,
            isPlayed: false,
          }),
        ],
        fallbackGuids: new Set<string>(),
      },
    });

    const store = storeModule.usePineStore as StoreLike;
    store.setState({
      initialized: true,
      podcasts: [show],
      episodes: [existingEp],
      settings: { ...(store.getState().settings as object), showTabBadges: false },
    });

    await (store.getState().refreshPodcast as (id: string, force?: boolean) => Promise<unknown>)(showId, true);
    // Wait longer than BADGE_SYNC_COALESCE_MS (100 ms) so any delayed timer would have fired.
    await new Promise<void>((r) => setTimeout(r, 140));
    await settle();

    assert.deepEqual(
      events,
      ['notify:Android Alert Show'],
      'Android refresh with badges disabled must deliver alert without calling setBadgeCountAsync(0)'
    );

    // Explicitly toggling badges on -> off still clears the Android badge to 0.
    const updateSettings = store.getState().updateGlobalSettings as (p: Record<string, unknown>) => Promise<void>;
    await updateSettings({ showTabBadges: true });
    await settle();
    await updateSettings({ showTabBadges: false });
    await settle();
    assert.deepEqual(events, ['notify:Android Alert Show', 'badge:1', 'badge:0']);
  });

  it('F1b: Android refresh with showTabBadges enabled and 0 unplayed finishes badge clear before scheduling episode alert', async () => {
    const events: string[] = [];
    let releaseBadgeZero!: () => void;
    const badgeZeroGate = new Promise<void>((r) => {
      releaseBadgeZero = r;
    });
    const fakeNotifications = {
      getPermissionsAsync: async () => ({ granted: true, status: 'granted' }),
      setBadgeCountAsync: async (n: number) => {
        if (n === 0) await badgeZeroGate;
        events.push(`badge:${n}`);
      },
      scheduleNotificationAsync: async (req: { content?: { title?: string } }) => {
        events.push(`notify:${req?.content?.title ?? ''}`);
        return 'notif-2';
      },
    };
    const [, coldRefresh, feedParser, storeModule, , databaseModule, downloads] = loadInOrder(
      [
        'engine/refresh/backgroundTask.ts',
        'engine/refresh/coldRefresh.ts',
        'engine/parser/feedParser.ts',
        STORE,
        NOTES,
        'engine/storage/database.ts',
        'engine/downloads/downloadManager.ts',
      ],
      {
        'expo-notifications': fakeNotifications,
        'react-native': {
          Platform: { OS: 'android' },
          AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
        },
      }
    );
    coldRefresh.alreadyNotified = async () => new Set<string>();
    downloads.canDownloadOnCurrentNetwork = async () => ({ allowed: true, offline: false });

    const database = databaseModule.PineDatabase as Record<string, unknown>;
    database.loadPendingEpisodeStates = async () => [];
    database.deletePendingEpisodeStates = async () => {};
    database.upsertPodcast = async () => {};
    database.upsertRefreshedEpisodesBatch = async () => {};
    database.upsertEpisodesBatch = async () => {};

    const now = Date.now();
    const showId = 'pod_and_f1b';
    // Future subscribedAt puts the newly discovered older episode in backlog -> unplayed count is 0,
    // while refreshNewEpisodeEffects still notifies (not first store, notificationsEnabled=true).
    const show = {
      ...podcastFixture(showId),
      title: 'Ordered Alert Show',
      feedUrl: 'https://feeds.example.com/and-f1b.xml',
      artworkUrl: 'https://cdn.example.com/art.jpg',
      valueBlock: { type: 'lightning', method: 'keysend', recipients: [{ name: 'Host', type: 'node', address: '02abc', split: 100 }] },
      subscribedAt: now + 60_000,
      lastRefreshedAt: now - 60_000,
      settings: { ...DEFAULT_PODCAST_SETTINGS, notificationsEnabled: true },
    };
    const existingEp = episodeFixture('ep_existing_f1b', {
      podcastId: showId,
      guid: 'existing-f1b',
      pubDate: now - 5_000,
      addedAt: now - 5_000,
      isPlayed: true,
    });

    feedParser.fetchAndParseFeed = async () => ({
      notModified: false,
      etag: '"v2"',
      lastModified: null,
      finalUrl: show.feedUrl,
      parsed: {
        podcast: {
          id: showId,
          feedUrl: show.feedUrl,
          title: show.title,
          author: 'Author',
          description: '',
          artworkUrl: show.artworkUrl,
          valueBlock: show.valueBlock,
          categories: [],
          explicit: false,
        },
        episodes: [
          existingEp,
          episodeFixture('ep_new_f1b', {
            podcastId: showId,
            guid: 'new-guid-f1b',
            title: 'Backlog Alert Ep',
            pubDate: now - 30_000,
            addedAt: now,
            downloadStatus: 'not_downloaded',
            isPlayed: false,
          }),
        ],
        fallbackGuids: new Set<string>(),
      },
    });

    const store = storeModule.usePineStore as StoreLike;
    store.setState({
      initialized: true,
      podcasts: [show],
      episodes: [existingEp],
      settings: { ...(store.getState().settings as object), showTabBadges: true },
    });

    await (store.getState().refreshPodcast as (id: string, force?: boolean) => Promise<unknown>)(showId, true);
    await settle();
    assert.deepEqual(events, [], 'notification must wait while Android badge clear is still in flight');

    releaseBadgeZero();
    await settle();
    assert.deepEqual(
      events,
      ['badge:0', 'notify:Ordered Alert Show'],
      'Android badge clear must complete before episode notification is scheduled'
    );
  });

  it('F4: badge updates during background playback submit immediately without waiting for 100ms coalesce timer', async () => {
    const badgeWrites: number[] = [];
    const appState = { currentState: 'background', addEventListener: () => ({ remove: () => {} }) };
    const mockNotifications = {
      getPermissionsAsync: async () => ({ granted: true, status: 'granted' }),
      setBadgeCountAsync: async (n: number) => {
        badgeWrites.push(n);
      },
    };
    const [, storeMod] = loadInOrder(
      ['engine/refresh/backgroundTask.ts', STORE, NOTES],
      {
        'expo-notifications': mockNotifications,
        'react-native': {
          Platform: { OS: 'android' },
          AppState: appState,
        },
      }
    );
    const store = storeMod.usePineStore as StoreLike;
    const subscribedAt = 1_700_000_000_000;
    const showId = 'show_f4';
    const show = { ...podcastFixture(showId), subscribedAt };
    const ep1 = episodeFixture('ep_f4_1', {
      podcastId: showId,
      pubDate: subscribedAt + 1000,
      addedAt: subscribedAt + 1000,
      isPlayed: false,
    });
    const ep2 = episodeFixture('ep_f4_2', {
      podcastId: showId,
      pubDate: subscribedAt + 2000,
      addedAt: subscribedAt + 2000,
      isPlayed: false,
    });
    store.setState({
      initialized: true,
      podcasts: [show],
      episodes: [ep1, ep2],
      settings: { ...(store.getState().settings as object), showTabBadges: true },
    });

    const setEpisodePlayed = store.getState().setEpisodePlayed as (
      id: string,
      played: boolean,
      trigger?: 'manual' | 'threshold' | 'finished'
    ) => Promise<unknown>;

    // While backgrounded, threshold completion must submit badge 1 immediately (no 100ms timer).
    await setEpisodePlayed('ep_f4_1', true, 'threshold');
    await settle();
    assert.deepEqual(badgeWrites, [1], 'background playback badge update must bypass 100ms coalesce delay');

    // While foreground active, updates still coalesce behind the 100ms timer.
    appState.currentState = 'active';
    await setEpisodePlayed('ep_f4_2', true, 'threshold');
    await settle();
    assert.deepEqual(badgeWrites, [1], 'foreground active badge update should still coalesce');
  });

  it('F8: selecting saved global 2x speed updates an active video playing at 2.5x without touching per-show overrides', async () => {
    const { store, player } = playbackRuntime();
    const appliedRates: number[] = [];
    player.applyPlaybackRate = (rate: number) => {
      appliedRates.push(rate);
      return rate;
    };

    const showId = 'pod_f8';
    const show = {
      ...podcastFixture(showId),
      settings: { ...DEFAULT_PODCAST_SETTINGS, playbackSpeed: null },
    };
    const videoEp = episodeFixture('ep_f8_vid', {
      podcastId: showId,
      mediaType: 'video',
    });
    store.setState({
      initialized: true,
      podcasts: [show],
      episodes: [videoEp],
      settings: { ...(store.getState().settings as object), defaultPlaybackSpeed: 2.0 },
      playback: {
        ...(store.getState().playback as object),
        currentEpisodeId: 'ep_f8_vid',
        activeMediaType: 'video',
        playbackSpeed: 2.5,
      },
    });

    const updateSettings = store.getState().updateGlobalSettings as (p: Record<string, unknown>) => Promise<void>;
    await updateSettings({ defaultPlaybackSpeed: 2.0 });
    assert.deepEqual(appliedRates, [2.0], 'explicit global 2x preset must bring active 2.5x video back to 2.0x');
    assert.equal((store.getState().playback as { playbackSpeed: number }).playbackSpeed, 2.0);

    // Repeating 2x when active rate already matches 2x skips redundant applyPlaybackRate.
    await updateSettings({ defaultPlaybackSpeed: 2.0 });
    assert.deepEqual(appliedRates, [2.0]);

    // A show with a per-show speed override is untouched when global 2x is tapped.
    store.setState({
      podcasts: [{ ...show, settings: { ...show.settings, playbackSpeed: 1.5 } }],
      playback: { ...(store.getState().playback as object), playbackSpeed: 1.5 },
    });
    await updateSettings({ defaultPlaybackSpeed: 2.0 });
    assert.deepEqual(appliedRates, [2.0]);
    assert.equal((store.getState().playback as { playbackSpeed: number }).playbackSpeed, 1.5);
  });

  it('a remote show settings snapshot with an unchanged speed keeps the speed of the playing video', async () => {
    const { store, player } = playbackRuntime();
    const appliedRates: number[] = [];
    player.applyPlaybackRate = (rate: number) => {
      appliedRates.push(rate);
      return rate;
    };
    const settings = { ...DEFAULT_PODCAST_SETTINGS, playbackSpeed: null };
    store.setState({
      initialized: true,
      podcasts: [{ ...podcastFixture('pod_remote'), settings }],
      episodes: [episodeFixture('ep_remote', { podcastId: 'pod_remote', mediaType: 'video' })],
      // Smart Skip is off, so the full snapshot starts no ad lookup that outlives the test.
      settings: { ...(store.getState().settings as object), defaultPlaybackSpeed: 2.0, smartSkipMode: 'off' },
      playback: {
        ...(store.getState().playback as object),
        currentEpisodeId: 'ep_remote',
        activeMediaType: 'video',
        playbackSpeed: 2.5,
      },
    });
    const update = store.getState().updatePodcastSettings as (
      id: string, patch: Record<string, unknown>, pw?: string, opts?: { fromRemote?: boolean; remoteUpdatedAt?: number }
    ) => Promise<void>;
    const speed = () => (store.getState().playback as { playbackSpeed: number }).playbackSpeed;

    await update('pod_remote', { ...settings, smartSpeed: true }, undefined, { fromRemote: true, remoteUpdatedAt: 2000 });
    assert.deepEqual(appliedRates, []);
    assert.equal(speed(), 2.5);

    // A peer's real speed edit still applies, and so does the listener's own Use Default.
    await update('pod_remote', { ...settings, playbackSpeed: 1.5 }, undefined, { fromRemote: true, remoteUpdatedAt: 3000 });
    assert.equal(speed(), 1.5);
    await update('pod_remote', { playbackSpeed: null });
    assert.equal(speed(), 2.0);
  });
});

describe('The store harness reaches no server and leaves nothing running', () => {
  const loadedAt = (generation: number) => ({ generation, effectiveRate: 1, superseded: false, playingLocal: false });

  it('answers the notes endpoints a play asks for, and the play starts app timers', async () => {
    const { store, notes, player } = playbackRuntime();
    store.setState({ episodes: [episodeFixture('timed')], podcasts: [podcastFixture('show')] });
    const asked: string[] = [];
    const answering = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      asked.push(new URL(requestUrl(input)).pathname);
      return answering(input, init);
    }) as typeof fetch;
    try {
      player.loadAndPlay = async () => loadedAt(1);
      await (store.getState().playEpisode as (id: string) => Promise<void>)('timed');
      await (notes.getState().initializeNotes as () => Promise<void>)();
      await flush();
    } finally {
      globalThis.fetch = answering;
    }
    assert.ok(asked.includes('/api/notes/health'), JSON.stringify(asked));
    assert.ok(appTimers.pending() > 0, 'the play started timers for this test to leave behind');
  });

  it('clears every timer the last test started', () => {
    assert.equal(appTimers.pending(), 0);
  });
});

describe('Hidden show remote membership', () => {
  for (const action of ['remove', 'add', 'remove after Add']) {
    it('a remote gPodder ' + action + ' treats a hidden show as absent', async () => {
      const [app, sync, credentials, storage] = loadInOrder([
        STORE, 'engine/sync/gpodderSync.ts', 'engine/sync/gpodderCredentials.ts', 'engine/storage/database.ts',
      ]);
      const store = app.usePineStore as StoreLike;
      const show = { ...podcastFixture('show'), notSubscribed: true } as unknown as Podcast;
      const ep = episodeFixture('ep', { downloadStatus: 'downloaded' });
      const calls: string[] = [];
      Object.assign(storage.PineDatabase as object, {
        loadGPodderPendingAdds: async () => [], saveGPodderPendingAdds: async () => {},
        addLog: async () => {},
      });
      credentials.unlockGPodderSecret = () => 'fixture';
      sync.performGPodderSync = async () => {
        if (action === 'remove after Add') store.setState({ podcasts: [{ ...show, notSubscribed: undefined, subscribedAt: 99 }] });
        return {
          addedFeedUrls: action === 'add' ? [show.feedUrl] : [],
          removedFeedUrls: action.startsWith('remove') ? [show.feedUrl] : [],
          remoteActions: [], actionsUploaded: [], subscriptionsPushed: false,
        };
      };
      store.setState({
        podcasts: [show], episodes: [ep], updateGlobalSettings: async () => {},
        unsubscribeFromPodcast: async () => calls.push('remove'),
        subscribeToFeed: async (feed: string) => calls.push(feed),
      });
      await (store.getState().syncWithGPodder as () => Promise<unknown>)();
      assert.deepEqual(calls, action === 'add' ? [show.feedUrl] : []);
      assert.deepEqual(store.getState().episodes, [ep]);
    });
  }
});

describe('Hidden shows in the store', () => {
  function fixture() {
    const [app, parser, storage, cloud, directory, pear, model, validation] = loadInOrder([
      STORE, 'engine/parser/feedParser.ts', 'engine/storage/database.ts', 'engine/storage/cloudBackup.ts',
      'engine/discovery/directoryService.ts', 'engine/sync/pearSyncClient.ts', 'engine/sync/pearSyncModel.ts',
      'engine/sync/backupValidation.ts',
    ]);
    const fromBackup = validation.normalizeBackupPodcast as (raw: unknown) => Podcast;
    directory.searchDirectoryFeedUrls = async () => [];
    directory.askFeedListings = async () => [];
    const store = app.usePineStore as StoreLike;
    const db = storage.PineDatabase as Record<string, unknown>;
    const podcast = { ...podcastFixture('show'), subscribedAt: 123, artworkUrl: 'https://example.org/art',
      valueBlock: { type: 'lightning' } } as unknown as Podcast;
    const episodes = ['one', 'two'].map(id => episodeFixture(id, { downloadStatus: 'not_downloaded' }) as unknown as Episode);
    const parsed = { podcast, episodes };
    const saved: string[] = [];
    const writes = (kind: string) => async () => { saved.push(kind); };
    Object.assign(db, {
      loadPodcastFeedUrl: async () => null, upsertPodcast: writes('show'), commitSubscription: writes('promote'),
      upsertEpisode: writes('episode'), upsertEpisodesBatch: writes('batch'),
      upsertRefreshedEpisodesBatch: writes('refresh'), deletePodcast: writes('delete'),
      recordSubscriptionDelta: writes('delta'), saveSyncTombstones: writes('tombstones'),
      addLog: async () => {}, loadFeedListings: async () => ({}), updateEpisodeDownloadState: async () => {},
    });
    parser.fetchAndParseFeed = async () => ({ parsed: structuredClone(parsed) });
    type State = {
      podcasts: Podcast[]; episodes: Episode[]; subscriptionDeltas: { op: string }[];
      saveHiddenEpisode(feed: typeof parsed, id: string, identity?: object): Promise<string | null>;
      subscribeToFeed(url: string, credentials?: undefined, options?: object): Promise<Podcast>;
      refreshPodcast(id: string, force?: boolean): Promise<{ newCount: number }>;
      sweepHiddenShows(): Promise<void>; deleteDownload(id: string): Promise<void>;
    };
    const state = () => store.getState() as unknown as State;
    const subscribe = () => state().subscribeToFeed(podcast.feedUrl, undefined, { deferListing: true });
    const hidden = { ...podcast, notSubscribed: true };
    const kept = { ...episodes[0], positionMs: 42, isStarred: true, downloadStatus: 'downloaded', localFileUri: 'file:///one' };
    const seed = () => store.setState({ podcasts: [hidden], episodes: [kept] });
    const applyPeer = (podcasts: Podcast[], playlists: object[], deletedPlaylists = {}) => new Promise<void>(resolve => {
      store.setState({ updateGlobalSettings: async () => resolve() });
      db.upsertPlaylist = async () => {};
      db.patchPodcastSettings = async () => {};
      const build = model.buildLocalPearSnapshot as (params: object) => object;
      const snapshot = build({ deviceId: 'remote', podcasts, episodes: [], playlists,
        tombstones: { unsubscribedFeeds: {}, deletedPlaylists, deletedBookmarks: {} } });
      (pear.pearSyncClient as { events: { onRemoteSnapshot(s: object): void } }).events.onRemoteSnapshot(snapshot);
    });
    return { store, db, parser, parsed, seed, saved, subscribe, state, kept, hidden, cloud, directory, applyPeer, fromBackup };
  }

  it('final preview – Pear removes a withheld playlist only for a newer deletion', async () => {
    const f = fixture();
    f.seed();
    const list = { id: 'manual', name: 'Before', manualEpisodeIds: ['one'], updatedAt: 10, isSmart: false };
    f.store.setState({ playlists: [list, { ...list, id: 'newer', updatedAt: 30 }] });
    const deleted: string[] = [];
    f.db.deletePlaylist = async (id: string) => deleted.push(id);
    await f.applyPeer([], [], { manual: 20, newer: 20 });
    assert.deepEqual(deleted, ['manual']);
    assert.deepEqual((f.store.getState().playlists as { id: string }[]).map(p => p.id), ['newer']);
  });

  it('final preview – a peer subscribing and removing a member wins both edits', async () => {
    const f = fixture();
    f.seed();
    const list = { id: 'manual', name: 'Before', manualEpisodeIds: ['one', 'visible'], updatedAt: 10, isSmart: false };
    f.store.setState({ playlists: [list] });
    await f.applyPeer([f.parsed.podcast], [{ ...list, manualEpisodeIds: ['visible'], updatedAt: 20 }]);
    assert.ok(!f.state().podcasts[0].notSubscribed);
    assert.deepEqual((f.store.getState().playlists as (typeof list)[])[0].manualEpisodeIds, ['visible']);
  });

  it('final preview – the root fallback checks visible library content', () => {
    assert.match(fs.readFileSync(path.join(SRC, 'app/index.tsx'), 'utf8'),
      /hasLibraryContent: hasVisibleLibraryContent\(s.podcasts, s.episodes\)/);
  });

  it('final preview – a forced refresh keeps the local file size, including a concurrent download', async () => {
    const f = fixture();
    f.kept.fileSizeBytes = 80;
    f.seed();
    f.parsed.episodes[0].fileSizeBytes = 0;
    let seen = 0;
    f.db.upsertRefreshedEpisodesBatch = async (eps: Episode[]) => {
      seen = eps[0].fileSizeBytes;
      f.store.setState({ episodes: [{ ...f.kept, fileSizeBytes: 90 }] });
    };
    await f.state().refreshPodcast('show', true);
    assert.deepEqual([seen, f.state().episodes[0].fileSizeBytes], [80, 90]);
  });

  it('final preview – JSON export keeps the deferred subscription and Add takes its anchors but newer live settings', async () => {
    const f = fixture();
    f.seed();
    f.parser.fetchAndParseFeed = async () => { throw new Error('offline'); };
    const backup = structuredClone(f.parsed.podcast);
    backup.settings.playbackSpeed = 1.25;
    backup.updatedAt = 0;
    backup.peerSubscribedAt = 456;
    f.db.saveSettings = f.db.saveDeferredSubscriptions = async () => {};
    f.store.setState({ updateGlobalSettings: async () => {} });
    const restore = f.store.getState().importFullBackupJson as (json: string) => Promise<{ podcastsDeferred: number }>;
    const result = await restore(JSON.stringify({
      schemaVersion: 1, exportedAt: new Date().toISOString(), app: 'Spruce',
      settings: f.store.getState().settings, podcasts: [backup], playlists: [], episodeStates: [],
    }));
    assert.equal(result.podcastsDeferred, 1);
    const json = JSON.parse((f.store.getState().exportFullBackupJson as () => string)());
    f.hidden.settings = { ...f.hidden.settings, playbackSpeed: 1.75 };
    f.hidden.updatedAt = 88;
    f.parser.fetchAndParseFeed = async () => ({ parsed: structuredClone(f.parsed) });
    const added = await f.subscribe();
    assert.deepEqual([json.podcasts[0]?.feedUrl, added.subscribedAt, added.peerSubscribedAt,
      added.settings.playbackSpeed, added.updatedAt], [backup.feedUrl, 123, 456, 1.75, 88]);
  });

  for (const [kind, current, queue, playing, played, keep] of [
    ['finished', 'one', ['one'], false, true, false],
    ['history', 'other', ['one', 'other'], false, true, false],
    ['paused at zero', 'one', [], false, false, true],
    ['replay', 'one', [], true, true, true],
    ['upcoming', 'other', ['other', 'one'], false, true, true],
  ] as const) {
    it('final preview – cleanup respects ' + kind, async () => {
      const f = fixture();
      f.store.setState({ podcasts: [f.hidden], episodes: [{ ...f.parsed.episodes[0], isPlayed: played }],
        playback: { ...(f.store.getState().playback as object), currentEpisodeId: current, isPlaying: playing, queueEpisodeIds: queue } });
      await f.state().sweepHiddenShows();
      assert.equal(f.state().podcasts.length, keep ? 1 : 0);
    });
  }

  for (const action of ['cancelDownload', 'toggleEpisodeStarred', 'deleteBookmark', 'batchSetEpisodesLocked',
    'removeFromQueue', 'deletePlaylist', 'removeEpisodeFromManualPlaylist', 'setEpisodePlayed', 'failedAdd']) {
    it('final preview – releasing the last use via ' + action + ' sweeps', async () => {
      const f = fixture();
      const ep = { ...f.parsed.episodes[0], isStarred: action === 'toggleEpisodeStarred' || action === 'batchSetEpisodesLocked',
        downloadStatus: action === 'cancelDownload' ? 'failed' : 'not_downloaded',
        bookmarks: action === 'deleteBookmark' ? [{ id: 'b' }] : [],
        positionMs: action === 'setEpisodePlayed' ? 100 : 0 };
      const lists = action.includes('Playlist') ? [{ id: 'list', manualEpisodeIds: ['one'], updatedAt: 1 }] : [];
      f.store.setState({ podcasts: [f.hidden], episodes: [ep], playlists: lists,
        playback: { ...(f.store.getState().playback as object), queueEpisodeIds: action === 'removeFromQueue' ? ['one'] : [] } });
      for (const key of ['deletePlaylist', 'upsertPlaylist', 'updateEpisodeBookmarks', 'updateEpisodeStarred',
        'updateEpisodePlaybackPosition']) f.db[key] = async () => {};
      const args: Record<string, unknown[]> = { deleteBookmark: ['one', 'b'], batchSetEpisodesLocked: [['one'], false],
        deletePlaylist: ['list'], removeEpisodeFromManualPlaylist: ['list', 'one'], setEpisodePlayed: ['one', true] };
      if (action === 'failedAdd') {
        f.parser.fetchAndParseFeed = async () => { await f.state().sweepHiddenShows(); throw new Error('offline'); };
        await assert.rejects(f.subscribe(), /offline/);
      } else {
        await (f.store.getState()[action] as (...args: unknown[]) => unknown)(...(args[action] ?? ['one']));
      }
      assert.equal(f.state().podcasts.length, 0);
      assert.ok(f.saved.includes('delete'));
    });
  }

  it('Carbon blocker 1: runRetentionCleanupAll sweeps hidden preview shows after purging their last download', async () => {
    const f = fixture();
    const expiredPlayedEp = {
      ...f.parsed.episodes[0],
      isPlayed: true,
      playedAt: Date.now() - 48 * 3600_000,
      downloadStatus: 'downloaded',
      downloadedAutomatically: true,
      localFileUri: 'file:///one',
      isStarred: false,
      bookmarks: [],
    };
    const settings = f.store.getState().settings as Record<string, unknown>;
    f.store.setState({
      podcasts: [f.hidden],
      episodes: [expiredPlayedEp],
      settings: { ...settings, autoDeletePlayed: 'after_24h' },
    });
    f.db.clearDownloadsBatch = async () => {};
    const deleted = await (f.store.getState().runRetentionCleanupAll as () => Promise<number>)();
    assert.equal(deleted, 1);
    assert.equal(f.state().podcasts.length, 0, 'hidden show must be swept after runRetentionCleanupAll clears its last download');
    assert.ok(f.saved.includes('delete'));
  });

  it('Carbon blocker 2: toggleEpisodeStarred never auto-downloads a hidden preview episode for an unlimited smart playlist', async () => {
    const f = fixture();
    const streamedPreviewEp = {
      ...f.parsed.episodes[0],
      isPlayed: false,
      isArchived: false,
      isStarred: false,
      downloadStatus: 'not_downloaded',
    };
    const downloadCalls: string[] = [];
    f.store.setState({
      podcasts: [f.hidden],
      episodes: [streamedPreviewEp],
      playlists: [
        {
          id: 'pl_starred_auto',
          name: 'Starred Auto',
          icon: 'star',
          isSmart: true,
          sortOrder: 'newest_first',
          continuousPlay: true,
          rules: {
            playStatus: 'any',
            downloadStatus: 'any',
            mediaType: 'any',
            starred: 'starred',
            podcastScope: 'all',
            podcastIds: [],
            age: 'any',
            duration: 'any',
            maxEpisodes: 0,
            autoDownloadMatching: true,
          },
          manualEpisodeIds: [],
          displayOrder: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      downloadEpisode: async (id: string) => {
        downloadCalls.push(id);
      },
    });
    f.db.updateEpisodeStarred = async () => {};
    await (f.store.getState().toggleEpisodeStarred as (id: string) => Promise<void>)('one');
    assert.deepEqual(downloadCalls, [], 'starring a hidden preview episode must NEVER trigger automatic download');
  });

  it('final preview – declining cellular while the alert is up releases the new row', async () => {
    let buttons: { onPress?: () => void }[] = [];
    const [app, actions, storage] = loadInOrder([STORE, 'components/previewEpisodeAction.ts', 'engine/storage/database.ts'],
      { 'react-native': { Alert: { alert: (_title: string, _message: string, options: typeof buttons) => { buttons = options; } },
        Platform: { OS: 'ios', select: () => undefined }, AppState: { currentState: 'active' } } });
    const store = app.usePineStore as StoreLike;
    const { hidden, parsed } = fixture();
    const ep = parsed.episodes[0];
    Object.assign(storage.PineDatabase as object, { deletePodcast: async () => {} });
    store.setState({ podcasts: [hidden], episodes: [ep], saveHiddenEpisode: async () => ep.id,
      networkBlockKind: 'wifi_only', downloadEpisode: async () => { throw new Error('cellular'); } });
    const act = actions.actOnEpisode as (action: string, episode: Episode, content: object) => Promise<void>;
    const pending = act('download', ep, parsed);
    await flush();
    assert.equal(buttons.length, 2);
    await (store.getState().sweepHiddenShows as () => Promise<void>)();
    assert.equal((store.getState().podcasts as Podcast[]).length, 1);
    buttons[0].onPress?.();
    await pending;
    assert.deepEqual(store.getState().podcasts, []);
  });

  it('final preview – Add can promote a matching hidden id at a new directory address after the old one fails', async () => {
    const f = fixture();
    f.seed();
    const moved = 'https://new.example.org/feed';
    const calls: string[] = [];
    f.parser.fetchAndParseFeed = async (url: string, options: { existingPodcastId?: string }) => {
      calls.push(url);
      if (url === f.hidden.feedUrl) throw new Error('gone');
      assert.equal(options.existingPodcastId, f.hidden.id);
      return { parsed: { ...f.parsed, podcast: { ...f.parsed.podcast, feedUrl: url } } };
    };
    const identity = { itunesId: '987' };
    f.store.setState({ directoryIdentities: { show: identity } });
    const result = await f.state().subscribeToFeed(f.hidden.feedUrl, undefined,
      { directoryFeedUrl: moved, directoryIdentity: identity, deferListing: true });
    assert.deepEqual(calls, [f.hidden.feedUrl, moved]);
    assert.equal(result.id, f.hidden.id);
    assert.equal(result.feedUrl, moved);
    assert.equal(f.state().podcasts.length, 1);
    assert.equal(f.state().episodes.find(ep => ep.id === 'one')?.localFileUri, 'file:///one');
  });

  it('final preview – external links cannot launch the internal show preview', () => {
    const [intent] = loadInOrder(['app/+native-intent.tsx']);
    const redirect = intent.redirectSystemPath as (args: { path: string; initial: boolean }) => string | null;
    for (const path of ['spruce://show/preview?feedUrl=x', 'pine:///show/preview?feedUrl=x', '/show/preview']) {
      assert.equal(redirect({ path, initial: true }), '/');
      assert.equal(redirect({ path, initial: false }), null);
    }
  });

  it('two preview Download taps never cancel the transfer and an explicit Cancel does', async () => {
    const [app, actions, downloads] = loadInOrder([STORE, 'components/previewEpisodeAction.ts', 'components/downloadNow.ts']);
    const store = app.usePineStore as StoreLike;
    const { hidden, parsed } = fixture();
    const ep = parsed.episodes[0];
    const calls: string[] = [];
    store.setState({ podcasts: [hidden], episodes: [ep], saveHiddenEpisode: async () => ep.id,
      cancelDownload: () => calls.push('cancel') });
    const queued = { ...ep, downloadStatus: 'queued' as const };
    downloads.requestDownloadNow = () => {
      calls.push('download');
      store.setState({ episodes: [queued] });
    };
    const act = actions.actOnEpisode as (action: string, episode: Episode, content: object) => Promise<void>;
    await Promise.all([act('download', ep, parsed), act('download', ep, parsed)]);
    assert.deepEqual(calls, ['download']);
    await act('download', queued, parsed);
    assert.deepEqual(calls, ['download', 'cancel']);
  });

  it('manual playlist moves skip invisible entries and the picker counts only visible IDs', async () => {
    const f = fixture();
    const other = podcastFixture('sub');
    const list = { id: 'list', isSmart: false, manualEpisodeIds: ['a', 'one', 'b'], sortOrder: 'manual' };
    const episodes = [f.kept, ...['a', 'b'].map(id => episodeFixture(id, { podcastId: 'sub' }))];
    const podcasts = [f.hidden, other];
    f.store.setState({ episodes, podcasts, playlists: [list] });
    f.db.upsertPlaylist = async () => {};
    const move = f.store.getState().moveEpisodeInManualPlaylistById as (list: string, id: string, dir: number) => Promise<void>;
    await move('list', 'a', 1);
    const ids = (f.store.getState().playlists as (typeof list)[])[0].manualEpisodeIds;
    assert.deepEqual(ids, ['b', 'one', 'a']);
    const [library] = loadInOrder(['engine/library/hiddenShows.ts']);
    const visible = library.visibleEpisodeIds as (podcasts: object[], episodes: object[]) => Set<string>;
    assert.equal(ids.filter(id => visible(podcasts, episodes).has(id)).length, 2);
    const sheet = fs.readFileSync(path.join(SRC, 'components/EpisodeActionSheet.tsx'), 'utf8');
    assert.doesNotMatch(sheet, /pl\.manualEpisodeIds\.length/);
  });

  it('Stats keeps former subscriptions but excludes previews from rows and totals', () => {
    const [library] = loadInOrder(['engine/library/hiddenShows.ts']);
    const summary = library.visibleListeningStats as (stats: object, episodes: object[], podcasts: object[]) =>
      { totalSeconds: number; totalCompleted: number; sorted: { podcastId: string }[] };
    const { hidden, kept } = fixture();
    const stats = {
      show: { podcastId: 'show', totalListenedSeconds: 80, episodesCompleted: 3 },
      former: { podcastId: 'former', totalListenedSeconds: 24, episodesCompleted: 1 },
    };
    const result = summary(stats, [{ ...kept, isPlayed: true }, { ...kept, id: 'two', isPlayed: true }], [hidden]);
    assert.deepEqual(result.sorted.map(e => e.podcastId), ['former']);
    assert.equal(result.totalSeconds, 24);
    assert.equal(result.totalCompleted, 1);
  });

  it('launch with just previews still opens onboarding', () => {
    const [library] = loadInOrder(['engine/library/hiddenShows.ts']);
    const hasContent = library.hasVisibleLibraryContent as (podcasts: object[], episodes: object[]) => boolean;
    const { hidden, kept } = fixture();
    assert.equal(hasContent([hidden], [kept]), false);
    assert.equal(hasContent([hidden, podcastFixture('sub')], []), true);
    assert.equal(hasContent([], [episodeFixture('orphan')]), true);
  });

  it('preview selection refreshes and clears the hidden show payment recipients', async () => {
    const f = fixture();
    f.seed();
    const settings = f.hidden.settings;
    const saved: Podcast[] = [];
    f.db.upsertPodcast = async (p: Podcast) => { saved.push(p); };
    f.parsed.podcast.valueBlock = { type: 'lightning', recipients: [{ address: 'updated' }] } as unknown as Podcast['valueBlock'];
    await f.state().saveHiddenEpisode(f.parsed, 'two');
    assert.deepEqual(f.state().podcasts[0].valueBlock, f.parsed.podcast.valueBlock);
    delete f.parsed.podcast.valueBlock;
    await f.state().saveHiddenEpisode(f.parsed, 'one');
    assert.equal(saved.at(-1)?.valueBlock, undefined);
    assert.equal(f.state().podcasts[0].valueBlock, undefined);
    assert.deepEqual(f.state().podcasts[0].settings, settings);
    assert.equal(f.state().podcasts[0].notSubscribed, true);
  });

  for (const stale of [false, true]) {
    it('first Add survives an episode failure and a later preview save, stale row ' + stale, async () => {
      const sqlite = new DatabaseSync(':memory:');
      try {
        const [app, parser, storage] = loadInOrder([STORE, 'engine/parser/feedParser.ts', 'engine/storage/database.ts'],
          { 'expo-sqlite': { openDatabaseAsync: async () => expoSqliteOver(sqlite) } });
        const store = app.usePineStore as StoreLike;
        const db = storage.PineDatabase as { loadAll(): Promise<unknown>; upsertPodcast(p: Podcast): Promise<void> };
        const { parsed, hidden } = fixture();
        parser.fetchAndParseFeed = async () => ({ parsed: structuredClone(parsed) });
        await db.loadAll();
        if (stale) await db.upsertPodcast(hidden);
        const subscribe = store.getState().subscribeToFeed as (url: string, login: undefined, opts: object) => Promise<Podcast>;
        const add = () => subscribe(hidden.feedUrl, undefined, { deferListing: true, skipAutoDownload: true, remotePeerSubscribedAt: Date.now() });
        if (!stale) {
          sqlite.exec("CREATE TRIGGER reject_episode BEFORE INSERT ON episodes BEGIN SELECT RAISE(ABORT,'episode failed'); END");
          await assert.rejects(add(), /episode failed/);
          sqlite.exec('DROP TRIGGER reject_episode');
          const save = store.getState().saveHiddenEpisode as (p: object, id: string) => Promise<string>;
          await save(parsed, 'one');
          assert.equal(sqlite.prepare('SELECT not_subscribed FROM podcasts').get()?.not_subscribed, 1);
        }
        await add();
        assert.equal(sqlite.prepare('SELECT not_subscribed FROM podcasts').get()?.not_subscribed, 0);
        assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM episodes').get()?.n, 2);
        assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM subscription_deltas').get()?.n, 1);
      } finally { sqlite.close(); }
    });
  }

  it('promotion preserves other tombstones created while Add writes', async () => {
    const f = fixture();
    f.seed();
    const old = { unsubscribedFeeds: { [f.hidden.feedUrl]: 1 }, deletedPlaylists: {} };
    f.store.setState({ tombstones: old });
    let disk: unknown;
    f.db.saveSyncTombstones = async (t: unknown) => { disk = t; };
    f.db.commitSubscription = async ({ tombstones }: { tombstones: unknown }) => {
      disk = tombstones;
      f.store.setState({ tombstones: { ...old, unsubscribedFeeds: { ...old.unsubscribedFeeds, other: 2 } } });
    };
    await f.subscribe();
    const expected = { ...old, unsubscribedFeeds: { other: 2 } };
    assert.deepEqual(f.store.getState().tombstones, expected);
    assert.deepEqual(disk, expected);
  });

  it('promotion excludes a forced hidden refresh that starts inside the transaction', async () => {
    const f = fixture();
    f.seed();
    let fetches = 0;
    f.parser.fetchAndParseFeed = async () => { fetches++; return { parsed: structuredClone(f.parsed) }; };
    f.db.commitSubscription = async () => { await f.state().refreshPodcast('show', true); };
    await f.subscribe();
    assert.equal(fetches, 1);
    assert.equal(f.saved.includes('refresh'), false);
  });

  it('promotion merges a live speed edit with the supplied login', async () => {
    const f = fixture();
    f.seed();
    f.db.patchPodcastSettings = async () => {};
    f.db.commitSubscription = async () => {
      const edit = f.store.getState().updatePodcastSettings as (id: string, patch: object) => Promise<void>;
      await edit('show', { playbackSpeed: 1.75 });
    };
    const add = f.store.getState().subscribeToFeed as (url: string, login: object, opts: object) => Promise<Podcast>;
    await add(f.hidden.feedUrl, { username: 'listener' }, { deferListing: true });
    assert.equal(f.state().podcasts[0].settings.username, 'listener');
    assert.equal(f.state().podcasts[0].settings.playbackSpeed, 1.75);
    assert.ok(!f.saved.includes('show'));
  });

  it('a stale playlist picker cannot insert an episode that disappeared', async () => {
    const f = fixture();
    f.store.setState({ playlists: [{ id: 'list', isSmart: false, manualEpisodeIds: [] }] });
    f.db.upsertPlaylist = async () => {};
    await (f.store.getState().addEpisodeToManualPlaylist as (list: string, id: string) => Promise<void>)('list', 'gone');
    assert.deepEqual((f.store.getState().playlists as { manualEpisodeIds: string[] }[])[0].manualEpisodeIds, []);
  });

  it('preserves listener settings and revision when Add exposes a manual playlist member', async () => {
    const f = fixture();
    f.hidden.settings = { ...f.hidden.settings, playbackSpeed: 1.75 };
    f.hidden.updatedAt = 91;
    const revision = Date.now() + 1000;
    f.seed();
    f.store.setState({ playlists: [{ id: 'mine', isSmart: false, manualEpisodeIds: ['one'], updatedAt: revision }] });
    await f.subscribe();
    const show = f.state().podcasts[0];
    assert.equal(show.settings.playbackSpeed, 1.75);
    assert.equal(show.updatedAt, 91);
    assert.ok((f.store.getState().playlists as { updatedAt: number }[])[0].updatedAt > revision);
  });

  it('uses fresh enclosure metadata for a saved episode on selection and on Add', async () => {
    const f = fixture();
    f.seed();
    const ep = f.parsed.episodes[0];
    ep.mediaUrl += '?token=live';
    await f.state().saveHiddenEpisode(f.parsed, ep.id);
    assert.equal(f.state().episodes[0].mediaUrl, ep.mediaUrl);
    assert.ok(f.saved.includes('refresh'));
    ep.mediaUrl += '2';
    await f.subscribe();
    const current = f.state().episodes.find(e => e.id === ep.id)!;
    assert.equal(current.mediaUrl, ep.mediaUrl);
    assert.equal(current.positionMs, 42);
    assert.equal(current.localFileUri, 'file:///one');
  });

  it('reuses the stored id and enclosure GUIDs on Add after a feed move and title edit', async () => {
    const f = fixture();
    f.seed();
    let options: { existingPodcastId?: string; guidByMediaUrl?: Map<string, string> } = {};
    f.parser.fetchAndParseFeed = async (_url: string, opts: typeof options) => {
      options = opts;
      return { parsed: structuredClone(f.parsed) };
    };
    await f.subscribe();
    assert.equal(options.guidByMediaUrl?.get(f.kept.mediaUrl), f.kept.guid);
    assert.equal(options.existingPodcastId, f.hidden.id);
  });

  it('a forced hidden refresh stops before applying a feed move or sending deltas', async () => {
    const f = fixture();
    f.seed();
    const newFeedUrl = 'https://feeds.example.com/new.xml';
    f.db.patchPodcastFeedUrl = async () => {};
    f.parser.fetchAndParseFeed = async () => ({ parsed: { ...structuredClone(f.parsed), newFeedUrl } });
    await f.state().refreshPodcast('show', true);
    assert.equal(f.state().podcasts[0].feedUrl, f.hidden.feedUrl);
    assert.deepEqual(f.state().subscriptionDeltas, []);
  });

  it('keeps a verified Apple id when a later save has only a feed address', async () => {
    const f = fixture();
    f.seed();
    f.store.setState({ directoryIdentities: { show: { itunesId: '123456', alternateFeedUrls: ['https://feeds.example.com/old'] } } });
    f.db.loadDirectoryIdentities = async () => ({});
    f.db.saveDirectoryIdentities = async () => {};
    await f.state().saveHiddenEpisode(f.parsed, 'two', { alternateFeedUrls: [f.hidden.feedUrl] });
    const ids = (f.store.getState().directoryIdentities as Record<string, { itunesId?: string; alternateFeedUrls: string[] }>).show;
    assert.equal(ids.itunesId, '123456');
    assert.ok(ids.alternateFeedUrls.includes('https://feeds.example.com/old'));
  });

  it('checks listing after identity and a failed identity write still permits the action', async () => {
    const f = fixture();
    f.parsed.podcast.feedUrl = 'https://feeds.example.com/' + 'a'.repeat(48);
    const events: string[] = [];
    f.store.setState({ rememberDirectoryIdentity: async (_: string, identity: object) => {
      f.store.setState({ directoryIdentities: { show: identity } });
      events.push('identity');
      throw new Error('busy');
    } });
    f.directory.askFeedListings = async () => { events.push('ask'); return ['listed']; };
    f.db.saveFeedListings = async () => {};
    f.db.loadFeedListings = async () => { events.push('listing'); return {}; };
    const identity = { itunesId: '123456', alternateFeedUrls: [f.parsed.podcast.feedUrl] };
    assert.equal(await f.state().saveHiddenEpisode(f.parsed, 'one', identity), 'one');
    assert.deepEqual(events, ['identity', 'listing', 'ask']);
  });

  it('a sweep during swipe Undo preserves a streamed episode and its position', async () => {
    const f = fixture();
    const live = { ...f.kept, isStarred: false, downloadStatus: 'not_downloaded', localFileUri: undefined };
    f.store.setState({ podcasts: [f.hidden], episodes: [live],
      setEpisodePlayed: async () => f.store.setState({ episodes: [{ ...live, isPlayed: true, positionMs: 0 }] }) });
    await (f.store.getState().dismissEpisode as (id: string) => Promise<void>)('one');
    await f.state().sweepHiddenShows();
    assert.equal(f.state().episodes.length, 1);
    f.db.updateEpisodeUserStatesBatch = async () => {};
    await (f.store.getState().undoDismissEpisode as () => Promise<void>)();
    assert.equal(f.state().episodes[0].positionMs, 42);
  });

  it('deleting a hidden bookmark stays local', async () => {
    const f = fixture();
    f.seed();
    f.db.updateEpisodeBookmarks = async () => {};
    await (f.store.getState().deleteBookmark as (id: string, bookmark: string) => Promise<void>)('one', 'b');
    assert.ok(!(f.store.getState().tombstones as { deletedBookmarks?: Record<string, number> }).deletedBookmarks?.b);
    assert.ok(!f.saved.includes('tombstones'));
  });

  it('Pear promotion respects a newer local speed edit', async () => {
    const f = fixture();
    f.hidden.settings = { ...f.hidden.settings, playbackSpeed: 1.75 };
    f.hidden.updatedAt = 200;
    f.seed();
    const peer = structuredClone(f.parsed.podcast);
    peer.updatedAt = 100;
    peer.settings.playbackSpeed = 1.25;
    await f.applyPeer([peer], []);
    assert.equal(f.state().podcasts[0].notSubscribed, undefined);
    assert.equal(f.state().podcasts[0].settings.playbackSpeed, 1.75);
    assert.equal(f.state().podcasts[0].updatedAt, 200);
  });

  it('Pear rename keeps local hidden members until Add', async () => {
    const f = fixture();
    f.seed();
    const list = { id: 'manual', name: 'Before', manualEpisodeIds: ['one', 'visible'], updatedAt: 10, isSmart: false };
    f.store.setState({ playlists: [list] });
    await f.applyPeer([], [{ ...list, name: 'After', updatedAt: 20, manualEpisodeIds: ['visible'] }]);
    const current = (f.store.getState().playlists as (typeof list)[])[0];
    assert.equal(current.name, 'After');
    assert.deepEqual(current.manualEpisodeIds, ['one', 'visible']);
  });

  it('offline JSON keeps a hidden subscription and its settings pending for Add', async () => {
    const f = fixture();
    f.seed();
    f.parser.fetchAndParseFeed = async () => { throw new Error('offline'); };
    const backup = structuredClone(f.parsed.podcast);
    backup.settings.playbackSpeed = 1.25;
    f.db.saveSettings = async () => {};
    let pending: Podcast[] = [];
    f.db.saveDeferredSubscriptions = async (shows: Podcast[]) => { pending = shows; };
    f.store.setState({ updateGlobalSettings: async () => {} });
    const restore = f.store.getState().importFullBackupJson as (json: string) => Promise<{ podcastsDeferred: number }>;
    const result = await restore(JSON.stringify({
      schemaVersion: 1, exportedAt: new Date().toISOString(), app: 'Spruce',
      settings: f.store.getState().settings, podcasts: [backup], playlists: [], episodeStates: [],
    }));
    assert.equal(result.podcastsDeferred, 1);
    assert.equal(pending[0]?.settings.playbackSpeed, 1.25);
    assert.ok(f.state().podcasts[0].notSubscribed);
    f.parser.fetchAndParseFeed = async () => ({ parsed: structuredClone(f.parsed) });
    await f.subscribe();
    assert.equal(f.state().podcasts[0].settings.playbackSpeed, 1.25);
    assert.deepEqual(pending, []);
  });

  it('a backup from before per-show Smart Speed keeps the choice of a show already here', async () => {
    for (const kind of ['json', 'cloud'] as const) {
      for (const [inBackup, expected] of [[undefined, false], [null, null], [true, true]] as const) {
        const f = fixture();
        f.seed();
        Object.assign(f.hidden, { notSubscribed: undefined });
        f.hidden.settings = { ...f.hidden.settings, smartSpeed: false };
        const backup = structuredClone(f.parsed.podcast);
        backup.settings.playbackSpeed = 1.25;
        if (inBackup === undefined) delete backup.settings.smartSpeed;
        else backup.settings.smartSpeed = inBackup;
        f.db.saveSettings = f.db.saveDeferredSubscriptions = async () => {};
        f.store.setState({ updateGlobalSettings: async () => {}, subscribeToFeed: async () => f.state().podcasts[0] });
        if (kind === 'json') {
          await (f.store.getState().importFullBackupJson as (json: string) => Promise<unknown>)(JSON.stringify({
            schemaVersion: 1, exportedAt: new Date().toISOString(), app: 'Spruce',
            settings: f.store.getState().settings, podcasts: [backup], playlists: [], episodeStates: [],
          }));
        } else {
          f.cloud.readCloudBackupSnapshot = async () => ({
            categories: { podcasts: { included: true } }, podcasts: [f.fromBackup(backup)],
          });
          await (f.store.getState().restoreFromCloudBackupSnapshot as () => Promise<unknown>)();
        }
        const settings = f.state().podcasts[0].settings;
        assert.equal(settings.playbackSpeed, 1.25, `${kind}: the backup's settings apply`);
        assert.equal(settings.smartSpeed, expected, `${kind}: backup has ${inBackup}`);
      }
    }
  });

  it('a Smart Speed choice made while a restore reads the feed is kept when the backup has none', async () => {
    const f = fixture();
    f.seed();
    Object.assign(f.hidden, { notSubscribed: undefined });
    f.hidden.settings = { ...f.hidden.settings, smartSpeed: true };
    const backup = structuredClone(f.parsed.podcast);
    delete backup.settings.smartSpeed;
    f.db.saveSettings = f.db.saveDeferredSubscriptions = f.db.patchPodcastSettings = async () => {};
    f.store.setState({ updateGlobalSettings: async () => {}, subscribeToFeed: async () => {
      await (f.store.getState().updatePodcastSettings as (id: string, patch: object) => Promise<void>)('show', { smartSpeed: false });
      return f.state().podcasts[0];
    } });
    await (f.store.getState().importFullBackupJson as (json: string) => Promise<unknown>)(JSON.stringify({
      schemaVersion: 1, exportedAt: new Date().toISOString(), app: 'Spruce',
      settings: f.store.getState().settings, podcasts: [backup], playlists: [], episodeStates: [],
    }));
    assert.equal(f.state().podcasts[0].settings.smartSpeed, false);
  });

  it('a deferred old backup that wins on Add keeps the Smart Speed choice of the hidden show', async () => {
    const f = fixture();
    f.seed();
    f.hidden.settings = { ...f.hidden.settings, smartSpeed: false };
    f.hidden.updatedAt = 100;
    f.parser.fetchAndParseFeed = async () => { throw new Error('offline'); };
    const backup = structuredClone(f.parsed.podcast);
    delete backup.settings.smartSpeed;
    backup.settings.playbackSpeed = 1.25;
    backup.updatedAt = 200;
    f.db.saveSettings = f.db.saveDeferredSubscriptions = async () => {};
    f.store.setState({ updateGlobalSettings: async () => {} });
    await (f.store.getState().importFullBackupJson as (json: string) => Promise<unknown>)(JSON.stringify({
      schemaVersion: 1, exportedAt: new Date().toISOString(), app: 'Spruce',
      settings: f.store.getState().settings, podcasts: [backup], playlists: [], episodeStates: [],
    }));
    f.parser.fetchAndParseFeed = async () => ({ parsed: structuredClone(f.parsed) });
    const added = await f.subscribe();
    assert.deepEqual([added.settings.playbackSpeed, added.settings.smartSpeed], [1.25, false]);
  });

  it('offline retry after cleanup consumes the deferred record before unsubscribe', async () => {
    const f = fixture();
    f.seed();
    f.parser.fetchAndParseFeed = async () => { throw new Error('offline'); };
    f.cloud.readCloudBackupSnapshot = async () => ({
      categories: { podcasts: { included: true } }, podcasts: [f.parsed.podcast],
    });
    f.db.saveSettings = async () => {};
    let pending: Podcast[] = [];
    f.db.saveDeferredSubscriptions = async (shows: Podcast[]) => { pending = shows; };
    const restore = f.store.getState().restoreFromCloudBackupSnapshot as () => Promise<{ podcastsRestored: number }>;
    await restore();
    assert.equal(pending.length, 1);
    f.store.setState({ episodes: [] });
    await f.state().sweepHiddenShows();
    assert.equal(f.state().podcasts.length, 0);
    assert.equal((await restore()).podcastsRestored, 1);
    assert.deepEqual(pending, []);
    assert.equal(f.state().podcasts[0].notSubscribed, undefined);
  });

  it('preserves a backed-up subscription for retry when hidden promotion is offline', async () => {
    const f = fixture();
    f.seed();
    f.parser.fetchAndParseFeed = async () => { throw new Error('offline'); };
    const backup = structuredClone(f.parsed.podcast);
    backup.settings.playbackSpeed = 1.25;
    f.cloud.readCloudBackupSnapshot = async () => ({ categories: { podcasts: { included: true } }, podcasts: [backup] });
    f.db.saveSettings = async () => {};
    let pending: Podcast[] = [];
    f.db.saveDeferredSubscriptions = async (shows: Podcast[]) => { pending = shows; };
    let writes = 0;
    f.cloud.writeCloudBackupSnapshot = async (params: { deferredSubscriptions: Podcast[] }) => {
      assert.deepEqual(params.deferredSubscriptions, [backup]);
      writes++;
      return { written: false };
    };
    const restored = await (f.store.getState().restoreFromCloudBackupSnapshot as () => Promise<{ podcastsDeferred: number }>)();
    assert.equal(restored.podcastsDeferred, 1);
    assert.equal(writes, 0);
    assert.deepEqual(pending, [backup]);
    assert.equal(f.state().podcasts[0].notSubscribed, true);
    await (f.store.getState().runCloudBackupNow as () => Promise<unknown>)();
    assert.equal(writes, 1);
    f.parser.fetchAndParseFeed = async () => ({ parsed: structuredClone(f.parsed) });
    await f.subscribe();
    assert.equal(f.state().podcasts[0].settings.playbackSpeed, 1.25);
    assert.deepEqual(pending, []);
  });

  it('serializes duplicate taps and distinct episodes by feed with no subscription effects', async () => {
    const { state, parsed, store, saved } = fixture();
    store.setState({ rememberDirectoryIdentity: async () => { saved.push('identity'); } });
    const save = state().saveHiddenEpisode;
    assert.deepEqual(await Promise.all([save(parsed, 'one', {}), save(parsed, 'one'), save(parsed, 'two')]), ['one', 'one', 'two']);
    assert.deepEqual(saved, ['show', 'episode', 'identity', 'show', 'show', 'episode']);
    assert.deepEqual(state().podcasts.map(p => p.notSubscribed), [true]);
    assert.equal(state().episodes.length, 2);
    assert.deepEqual(state().subscriptionDeltas, []);
  });

  it('adds a hidden show after fetching and preserves the downloaded episode', async () => {
    const f = fixture();
    f.seed();
    await f.subscribe();
    assert.equal(f.state().podcasts[0].notSubscribed, undefined);
    assert.equal(f.state().episodes.length, 2);
    const saved = f.state().episodes.find(e => e.id === 'one')!;
    for (const key of Object.keys(f.kept) as (keyof typeof f.kept)[]) {
      assert.deepEqual(saved[key], f.kept[key], key);
    }
    assert.ok(f.saved.includes('promote'));
    assert.deepEqual(f.state().subscriptionDeltas.map(d => d.op), ['add']);
  });

  it('leaves a hidden download and membership untouched on offline Add', async () => {
    const f = fixture();
    f.seed();
    f.parser.fetchAndParseFeed = async () => { throw new Error('offline'); };
    await assert.rejects(f.subscribe(), /offline/);
    assert.deepEqual(f.saved, []);
    assert.equal(f.state().podcasts[0], f.hidden);
    assert.equal(f.state().episodes[0], f.kept);
  });

  it('ignores background refresh and a forced refresh touches only saved episodes', async () => {
    const f = fixture();
    f.seed();
    await f.state().refreshPodcast('show');
    assert.deepEqual(f.saved, []);
    const changed: string[] = [];
    f.db.upsertRefreshedEpisodesBatch = async (eps: Episode[]) => { changed.push(...eps.map(e => e.id)); };
    const res = await f.state().refreshPodcast('show', true);
    assert.deepEqual(changed, ['one']);
    assert.equal(res.newCount, 0);
    assert.equal(f.state().podcasts[0].notSubscribed, true);
    assert.equal(f.state().episodes.length, 1);
  });

  it('a late forced refresh cannot undo promotion', async () => {
    const f = fixture();
    f.seed();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let announce!: () => void;
    const wrote = new Promise<void>(resolve => { announce = resolve; });
    let once = true;
    f.db.upsertPodcast = async () => { if (once) { once = false; announce(); await held; } };
    const refresh = f.state().refreshPodcast('show', true);
    await wrote;
    await f.subscribe();
    release();
    await refresh;
    assert.equal(f.state().podcasts[0].notSubscribed, undefined);
    assert.ok(f.saved.includes('promote'));
    assert.equal(f.state().episodes.length, 2);
    assert.equal(f.state().episodes.find(e => e.id === 'one')?.positionMs, 42);
  });

  it('keeps an Up Next show after deletion, then sweeps the unused row locally', async () => {
    const f = fixture();
    const playback = f.store.getState().playback as object;
    f.store.setState({ podcasts: [f.hidden], episodes: [{ ...f.kept, isStarred: false, positionMs: 0 }],
      playback: { ...playback, queueEpisodeIds: ['one'] } });
    await f.state().deleteDownload('one');
    await f.state().sweepHiddenShows();
    assert.equal(f.state().podcasts.length, 1);
    f.store.setState({ playback });
    await f.state().sweepHiddenShows();
    assert.deepEqual(f.saved, ['delete']);
    assert.equal(f.state().episodes.length, 0);
    assert.equal(f.state().podcasts.length, 0);
  });
});

describe('Preview actions', () => {
  const show = podcastFixture('show');
  const ep = episodeFixture('one');
  type Act = (action: 'play' | 'download', episode: object, content: object) => Promise<void>;

  it('does not pass payment recipients from a different directory address', async () => {
    const [app, directory] = loadInOrder([STORE, 'components/addDirectoryShow.ts']);
    const store = app.usePineStore as StoreLike;
    const valueBlock = { type: 'lightning' };
    const blocks: unknown[] = [];
    store.setState({
      subscribeToFeed: async (_: string, __: unknown, options: { fallbackValueBlock?: unknown }) => {
        blocks.push(options.fallbackValueBlock);
        return show;
      },
      rememberDirectoryIdentity: async () => {},
    });
    const add = directory.addDirectoryShow as (url: unknown, row: object) => Promise<void>;
    await add(show.feedUrl, { ...show, valueBlock, feedUrl: 'https://different.org/feed' });
    await add(show.feedUrl, { ...show, valueBlock });
    assert.deepEqual(blocks, [undefined, valueBlock]);
  });

  it('a different feed holding the same episode id cannot receive preview actions', async () => {
    const [app, actions, storage] = loadInOrder([STORE, 'components/previewEpisodeAction.ts', 'engine/storage/database.ts']);
    Object.assign(storage.PineDatabase as object, { loadPodcastFeedUrl: async () => 'https://new.org/rss' });
    const store = app.usePineStore as StoreLike;
    const requests: string[] = [];
    store.setState({ podcasts: [{ ...show, feedUrl: 'https://new.org/rss' }], episodes: [ep],
      playEpisode: async () => requests.push('play'), downloadEpisode: async () => requests.push('download') });
    for (const kind of ['play', 'download'] as const) {
      await (actions.actOnEpisode as Act)(kind, ep, { podcast: show, episodes: [ep] });
    }
    assert.deepEqual(requests, []);
  });

  it('a newer listener tap wins while a preview save waits for Add', async () => {
    const [app, actions] = loadInOrder([STORE, 'components/previewEpisodeAction.ts']);
    const store = app.usePineStore as StoreLike;
    const requests: string[] = [];
    let release!: (id: string) => void;
    const held = new Promise<string>(resolve => { release = resolve; });
    store.setState({ podcasts: [show], episodes: [], saveHiddenEpisode: () => held,
      playEpisode: async (id: string) => requests.push(id) });
    const pending = (actions.actOnEpisode as Act)('play', ep, { podcast: show, episodes: [ep] });
    const later = (app.beginListenerTap as () => { release(): void })();
    later.release();
    store.setState({ episodes: [ep] });
    release('one');
    await pending;
    assert.deepEqual(requests, []);
    assert.equal((app.isPlayLoading as () => boolean)(), false);
    await (actions.actOnEpisode as Act)('play', ep, { podcast: show, episodes: [ep] });
    assert.deepEqual(requests, ['one']);
  });

  it('Notes re-adds a hidden show only for a missing episode', async () => {
    const [app, notes] = loadInOrder([STORE, NOTES]);
    const store = app.usePineStore as StoreLike;
    const missing = episodeFixture('other');
    const calls: string[] = [];
    store.setState({ podcasts: [{ ...show, notSubscribed: true }], episodes: [ep],
      refreshPodcast: async () => calls.push('refresh'),
      subscribeToFeed: async () => { calls.push('add'); store.setState({ podcasts: [show], episodes: [ep, missing] }); },
      downloadEpisode: async (id: string) => calls.push(id) });
    const download = (episode: Record<string, unknown>, allowResubscribe = false) =>
      (notes.playOrRedownloadFromNote as (note: object, options: object) => Promise<{ action: string }>)({
        feedUrl: show.feedUrl, episodeGuid: episode.guid, mediaUrl: episode.mediaUrl,
        episodeKey: 'note', podcastTitle: 'show',
      }, { mode: 'download', allowResubscribe });
    assert.equal((await download(ep)).action, 'downloaded');
    assert.equal((await download(missing)).action, 'needs_resubscribe');
    assert.equal((await download(missing, true)).action, 'downloaded');
    assert.deepEqual(calls, ['one', 'add', 'other']);
  });
});

describe('the loading state of episode rows and the mini player', () => {
  const React = requireFromRoot('react') as Parameters<typeof fakeReactNative>[0] & {
    Profiler: unknown;
    Fragment: unknown;
  };

  async function mountPlaybackUi() {
    const reactNative = fakeReactNative(React, stub);
    const icons = { __esModule: true, Ionicons: reactNative.Icon };
    const safeArea = { __esModule: true, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
    const svg = { __esModule: true, default: reactNative.View, Circle: reactNative.View, Path: reactNative.View };
    const [, storeModule, rows, bar, swipe, artwork, themes] = loadInOrder([
      NOTES,
      STORE,
      'components/EpisodeRow.tsx',
      'components/MiniPlayerBar.tsx',
      'components/SwipeToDeleteRow.tsx',
      'components/PodcastArtwork.tsx',
      'theme/themeModel.ts',
    ], {
      'react/jsx-runtime': requireFromRoot('react/jsx-runtime'),
      'react/jsx-dev-runtime': requireFromRoot('react/jsx-dev-runtime'),
      'react-native': reactNative,
      '@expo/vector-icons': icons,
      'react-native-safe-area-context': safeArea,
      'react-native-svg': svg,
    });
    swipe.SwipeToDeleteRow = reactNative.View;
    artwork.PodcastArtwork = reactNative.View;
    const store = storeModule.usePineStore as StoreLike;
    const setPlayback = (over: Record<string, unknown>) =>
      React.act(() =>
        store.setState({ playback: { ...(store.getState().playback as object), ...over } })
      );
    const episodes = ['one', 'two'].map((id) => episodeFixture(id));
    store.setState({ episodes });
    await setPlayback({ currentEpisodeId: 'one', isPlaying: false, isBuffering: false });

    const renders: Record<string, number> = { one: 0, two: 0, mini: 0 };
    const counted = (id: string, element: unknown) =>
      React.createElement(React.Profiler, { id, key: id, onRender: () => { renders[id] += 1; } }, element);
    const theme = (themes.resolveTheme as (...args: string[]) => unknown)('light', 'light', 'pine');
    const row = (episode: Record<string, unknown>) =>
      React.createElement(rows.EpisodeRow, {
        episode, theme, isCurrentEpisode: episode.id === 'one', isPlaying: false,
        onPressPlay() {}, onPressDetails() {}, onPressDownloadAction() {}, onOpenMenu() {},
      });
    const { root, done } = await mountForTest(React, () => requireFromRoot('react-dom/client'),
      React.createElement(React.Fragment, null,
        ...episodes.map((episode) => counted(episode.id as string, row(episode))),
        counted('mini', React.createElement(bar.MiniPlayerBar))));
    const labelled = (text: RegExp) =>
      root.findAll((node) => text.test(node.attributes.get('data-label') ?? ''));
    return {
      setPlayback, done, renders,
      spinners: () => root.findAll((node) => node.attributes.get('data-host') === 'ActivityIndicator').length,
      icons: () => root.findAll((node) => node.attributes.get('data-size') === '28').map((n) => n.attributes.get('data-name')),
      loadingLabels: () => labelled(/loading/).map((n) => n.attributes.get('data-label')),
      busy: () => root.findAll((node) => node.attributes.get('data-busy') === 'true').length,
    };
  }

  const WAITING = { awaitingSoundEpisodeId: 'one' };
  const HEARD = { awaitingSoundEpisodeId: null };

  it('shows only for the current episode, after a short delay, and not on position ticks', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ui = await mountPlaybackUi();
    t.after(ui.done);
    const pass = (ms: number) => React.act(() => t.mock.timers.tick(ms));
    assert.deepEqual(ui.icons(), ['play']);

    await ui.setPlayback(WAITING);
    await pass(200);
    assert.equal(ui.spinners(), 0, 'a fast start never flashes');
    await ui.setPlayback(HEARD);
    await pass(1_000);
    assert.equal(ui.spinners(), 0);

    await ui.setPlayback(WAITING);
    await pass(400);
    assert.equal(ui.spinners(), 2, 'the row of the current episode and the mini player');
    assert.deepEqual(ui.icons(), [], 'in place of the mini player icon');
    assert.deepEqual(ui.loadingLabels(), ['one, loading', 'Play, loading']);
    assert.equal(ui.busy(), 2);

    const before = { ...ui.renders };
    await ui.setPlayback({ positionMs: 0.25 });
    assert.deepEqual([ui.renders.one, ui.renders.two], [before.one, before.two], 'no row renders on a tick');

    await ui.setPlayback({ ...HEARD, isPlaying: true });
    assert.equal(ui.spinners(), 0);
    assert.deepEqual(ui.icons(), ['pause']);
    assert.deepEqual(ui.loadingLabels(), []);
    assert.equal(ui.renders.two, before.two, 'the other row never renders again');
  });

  it('F7: the delay starts again for another episode or medium, and buffering video shows no spinner', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ui = await mountPlaybackUi();
    t.after(ui.done);
    const pass = (ms: number) => React.act(() => t.mock.timers.tick(ms));
    await ui.setPlayback({ ...WAITING, isBuffering: true });
    await pass(320);
    assert.equal(ui.spinners(), 2);

    await ui.setPlayback({ currentEpisodeId: 'two', awaitingSoundEpisodeId: 'two' });
    assert.equal(ui.spinners(), 0, 'no spinner carried over');
    await pass(90);
    await ui.setPlayback(HEARD);
    await pass(1_000);
    assert.equal(ui.spinners(), 0);

    await ui.setPlayback({ awaitingSoundEpisodeId: 'two' });
    await pass(320);
    assert.equal(ui.spinners(), 1, 'the mini player; the fixture marks row one as current');
    await ui.setPlayback({ activeMediaType: 'video' });
    await pass(1_000);
    assert.equal(ui.spinners(), 0, 'video keeps its icon');
    await ui.setPlayback({ activeMediaType: 'audio' });
    assert.equal(ui.spinners(), 0);
    await pass(320);
    assert.equal(ui.spinners(), 1);
  });

  it('F8: the row spinner is as wide as the speaker or dot it replaces', () => {
    const row = fs.readFileSync(path.join(SRC, 'components/EpisodeRow.tsx'), 'utf8');
    assert.match(row, /const SPEAKER_ICON_SIZE = 15;/);
    assert.match(row, /size=\{isPlaying \? SPEAKER_ICON_SIZE : STATUS_BOX_SIZE\}/);
    assert.match(row, /const STATUS_BOX_SIZE = STATUS_DOT_SIZE \+ 4;/);
    assert.match(row, /name="volume-high" size=\{SPEAKER_ICON_SIZE\}/);
  });

  it('only the loading sign reads awaitingSoundEpisodeId', () => {
    const files = (fs.readdirSync(SRC, { recursive: true }) as string[])
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__'))
      .filter((file) => fs.readFileSync(path.join(SRC, file), 'utf8').includes('awaitingSoundEpisodeId'));
    assert.deepEqual(files.sort(), ['components/PlaybackLoading.tsx', 'store/usePineStore.ts']);
    const store = fs.readFileSync(path.join(SRC, 'store/usePineStore.ts'), 'utf8');
    assert.doesNotMatch(store, /\.awaitingSoundEpisodeId/, 'the store only writes it');
  });
});

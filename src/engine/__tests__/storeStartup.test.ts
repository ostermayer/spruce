/**
 * The playback store (`usePineStore`) and the notes store (`usePineNotesStore`) import each
 * other. Whichever module loads first sees the other half-built, so neither may touch the
 * other while it is being created. These tests load the real modules, compiled by the app's
 * own Babel preset (as Metro does), in both orders. Packages are stubbed; every module of
 * the app itself is real.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ARCHIVE_PAYMENT_DUE_MESSAGE } from '../notes/archiveLink';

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

/** Loads `entries` in order into a fresh module registry, as Metro would on a cold start. */
function loadInOrder(entries: string[]): ModuleExports[] {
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
      return REAL_PACKAGES.test(spec) ? requireFromRoot(spec) : stub();
    };
    const run = new Function('require', 'module', 'exports', compile(file));
    run(requireFn, mod, mod.exports);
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
function playbackRuntime() {
  const loaded = loadInOrder([
    NOTES,
    STORE,
    'engine/playback/audioController.ts',
    'engine/notes/walletEpoch.ts',
    'engine/downloads/downloadManager.ts',
    'engine/storage/database.ts',
  ]);
  const [notesModule, storeModule, playerModule, epochModule, downloadsModule, databaseModule] = loaded;
  downloadsModule.canStreamOnCurrentNetwork = async () => ({ allowed: true });
  const player = playerModule.audioController as Player;
  const calls: string[] = [];
  player.pause = () => calls.push('pause');
  player.play = () => calls.push('play');
  player.stopAndClear = () => calls.push('stopAndClear');
  player.seekToMs = async () => {};
  return {
    store: storeModule.usePineStore as StoreLike,
    notes: notesModule.usePineNotesStore as StoreLike,
    player,
    calls,
    epoch: () => (epochModule.walletEpoch as { current: () => number }).current(),
    database: databaseModule.PineDatabase as Record<string, unknown>,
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

const flush = () => new Promise((resolve) => setImmediate(resolve));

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

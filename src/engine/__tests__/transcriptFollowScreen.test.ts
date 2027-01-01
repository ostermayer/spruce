/**
 * The follow hook and the episode's transcript list, compiled as Metro does and mounted in
 * Node. The stores are small stand-ins; the hook, its helpers and the list are the app's own.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fakeReactNative, mountForTest } from './hostFixture';
import { noteTranscriptClock, PlayingFileFacts, publisherTranscriptClock, publisherTranscriptEndSec } from '../playback/transcriptFollow';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SRC = path.join(ROOT, 'src');
const requireFromRoot = createRequire(path.join(ROOT, 'package.json'));
const babel = requireFromRoot('@babel/core') as {
  transformSync: (code: string, options: Record<string, unknown>) => { code?: string | null } | null;
};
const React = requireFromRoot('react') as Parameters<typeof fakeReactNative>[0] & {
  useRef: <T>(value: T) => { current: T };
  useCallback: <T>(fn: T, deps: unknown[]) => T;
};
const { create } = requireFromRoot('zustand') as {
  create: <T>(init: () => T) => { (selector: (s: T) => unknown): unknown; getState: () => T; setState: (p: Partial<T>) => void };
};

type Exports = Record<string, unknown>;

/** Loads one module of the app; `given` replaces modules by their path under src, or packages. */
function loadApp(entry: string, given: Record<string, unknown>, timers: Record<string, unknown>): Exports {
  const registry = new Map<string, { exports: Exports }>();
  const load = (file: string): Exports => {
    const known = registry.get(file);
    if (known) return known.exports;
    const mod = { exports: {} as Exports };
    registry.set(file, mod);
    const code = babel.transformSync(fs.readFileSync(file, 'utf8'), {
      filename: file,
      cwd: ROOT,
      babelrc: false,
      configFile: false,
      presets: [requireFromRoot.resolve('babel-preset-expo')],
      caller: { name: 'metro', bundler: 'metro', platform: 'ios', isDev: false, engine: 'hermes' },
    })?.code;
    const requireFn = (spec: string): unknown => {
      if (!spec.startsWith('.')) return given[spec] ?? requireFromRoot(spec);
      const base = path.resolve(path.dirname(file), spec);
      const name = path.relative(SRC, base);
      if (name in given) return given[name];
      const found = ['.ts', '.tsx'].map((ext) => base + ext).find((f) => fs.existsSync(f));
      assert.ok(found, `${spec} from ${file}`);
      return load(found);
    };
    new Function('require', 'module', 'exports', 'setTimeout', 'clearTimeout', code ?? '')(
      requireFn, mod, mod.exports, timers.setTimeout, timers.clearTimeout
    );
    return mod.exports;
  };
  return load(path.join(SRC, entry));
}

const CUES = [0, 10, 20, 30].map((sec, i) => ({
  startMs: sec * 1000,
  endMs: sec * 1000 + 9000,
  text: `line ${i}`,
}));
const LENGTH_MS = 40_000;
const ROW_HEIGHT = 100;
const LIST_Y = 500;
const VIEW_HEIGHT = 800;
const EPISODE = { id: 'one', guid: 'g', podcastId: 'show', downloadStatus: 'downloaded', downloadedAt: 1, localFileUri: 'file:///one.mp3' };

interface Follow {
  activeIndex: number;
  showBackToNow: boolean;
  backToNow: () => void;
  afterPlay: (open: () => void) => Promise<void>;
  playingSecOf: (startSec: number) => number | null;
  startSecOf: (startSec: number) => number;
  onRowLayout: (row: number, y: number) => void;
  onListLayout: (event: unknown) => void;
  scrollProps: { onLayout: (event: unknown) => void; onScrollBeginDrag: () => void };
}

async function mountFollow(options: { screenReader?: boolean; reduceMotion?: boolean; current?: string; note?: boolean } = {}) {
  const world = { lengthMs: LENGTH_MS, focused: true, active: true, isOpen: true, renders: 0, local: true, inline: false, fileExists: true, hashed: 0, playLoading: false, generation: 1, hash: async () => 'hash' };
  const store = create(() => ({
    playback: { currentEpisodeId: options.current ?? 'one', positionMs: 0, usingAlternateMedia: false },
  }));
  const notes = create(() => ({
    divergentFiles: {} as Record<string, true>,
    episodeContentHashById: { one: { contentHash: 'hash', downloadedAt: 1 } } as Record<string, unknown>,
    alignedAdSegmentsByFile: {},
    alignedVersionByFile: {} as Record<string, number>,
    alignedShowRunsByFile: {} as Record<string, unknown[]>,
    daiAlignmentsLoaded: true,
  }));
  const timers = new Map<number, () => void>();
  let timerId = 0;
  const listeners = new Set<unknown>();
  const scrolls: { y: number; animated: boolean }[] = [];
  const textRenders: string[] = [];
  const host = fakeReactNative(React, () => () => null);
  // The phone answers inside `act`, after the mount.
  let answer!: () => void;
  const asked = new Promise<void>((resolve) => { answer = resolve; });
  host.AccessibilityInfo = {
    isScreenReaderEnabled: () => asked.then(() => options.screenReader ?? false),
    isReduceMotionEnabled: () => asked.then(() => options.reduceMotion ?? false),
    addEventListener: (_name: string, listener: unknown) => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
  };
  const given = {
    'react-native': host,
    'expo-router': { useIsFocused: () => world.focused },
    'store/usePineStore': {
      usePineStore: store, getMeasuredDurationMs: () => world.lengthMs, isPlayingDownloadedFile: () => world.local,
      isPlayLoading: () => world.playLoading, getPlaybackGeneration: () => world.generation,
    },
    'engine/notes/notesService': { usePineNotesStore: notes },
    'engine/playback/inlineYoutubeTransport': { currentInlineTransport: () => (world.inline ? {} : null) },
    'engine/downloads/downloadManager': { localFileExists: () => world.fileExists },
    '../modules/spruce-audio-align': { fileContentHash: () => { world.hashed += 1; return world.hash(); } },
    'engine/notes/archivePlayback': { noteKeyForEpisode: () => 'key' },
    'components/DowncastUI': { useAppActive: () => world.active },
    'components/ScaledText': {
      Text: ({ children }: { children: unknown }) => {
        if (typeof children === 'string' && children.startsWith('line')) textRenders.push(children);
        return React.createElement('span', null, children);
      },
    },
  };
  const clock = {
    setTimeout: (fn: () => void) => (timers.set(++timerId, fn), timerId),
    clearTimeout: (id: number) => timers.delete(id),
  };
  const { useTranscriptFollow } = loadApp('components/transcript/useTranscriptFollow.ts', given, clock) as {
    useTranscriptFollow: (o: unknown) => Follow;
  };
  const { EpisodeTranscriptList } = loadApp('components/transcript/EpisodeTranscriptList.tsx', given, clock);
  const scrollRef = { current: { scrollTo: (to: { y: number; animated: boolean }) => scrolls.push(to) } };
  const startsSec = CUES.map((cue) => cue.startMs / 1000);
  const clockFor = (file: PlayingFileFacts) =>
    options.note
      ? noteTranscriptClock({ ...file, measuredDurationSec: LENGTH_MS / 1000 })
      : publisherTranscriptClock({ ...file, cues: CUES });
  const theme = { colors: {} };
  const onPlayAtMs = () => {};
  let follow!: Follow;
  let redraw!: () => void;
  const useState = (requireFromRoot('react') as { useState: (n: number) => [number, (f: (n: number) => number) => void] }).useState;
  function Screen() {
    const [, setTick] = useState(0);
    redraw = () => setTick((n) => n + 1);
    world.renders += 1;
    follow = useTranscriptFollow({
      episode: EPISODE, podcast: undefined, isOpen: world.isOpen, startsSec, clockFor,
      fittingLengthSec: publisherTranscriptEndSec(CUES), searching: false, targetSec: null, scrollRef,
    });
    return React.createElement(EpisodeTranscriptList, {
      cues: CUES, activeIndex: follow.activeIndex, theme, onRowLayout: follow.onRowLayout, onPlayAtMs,
    });
  }
  const { done } = await mountForTest(React, () => requireFromRoot('react-dom/client'), React.createElement(Screen));
  const act = (work: () => void | Promise<void>) => React.act(async () => { await work(); });
  const layout = (y: number, height: number) => ({ nativeEvent: { layout: { y, height } } });
  await act(() => {
    answer();
    follow.scrollProps.onLayout(layout(0, VIEW_HEIGHT));
    CUES.forEach((_, row) => follow.onRowLayout(row, row * ROW_HEIGHT));
    follow.onListLayout(layout(LIST_Y, 0));
  });
  scrolls.length = 0;
  textRenders.length = 0;
  world.renders = 0;
  return {
    world, store, notes, timers, listeners, scrolls, textRenders, act, done,
    follow: () => follow,
    redraw: () => act(() => redraw()),
    playAt: (sec: number, over: Record<string, unknown> = {}) =>
      act(() => store.setState({ playback: { ...store.getState().playback, positionMs: sec * 1000, ...over } })),
  };
}

/** Row `row` in the upper third of the view. */
const placeOf = (row: number) => LIST_Y + row * ROW_HEIGHT - VIEW_HEIGHT / 4;

describe('following a transcript on the screen', () => {
  it('renders nothing on a tick and two rows on a new line, which it scrolls to', async () => {
    const h = await mountFollow();
    assert.equal(h.follow().activeIndex, 0);
    await h.playAt(4);
    await h.playAt(9);
    assert.equal(h.world.renders, 0);
    assert.deepEqual(h.scrolls, []);
    await h.playAt(11);
    assert.equal(h.follow().activeIndex, 1);
    assert.deepEqual(h.textRenders, ['line 0', 'line 1']);
    assert.deepEqual(h.scrolls, [{ y: placeOf(1), animated: true }]);
    await h.done();
    assert.equal(h.listeners.size, 0);
  });

  it('stops scrolling on a drag, keeps the highlight, and Back to now goes back', async () => {
    const h = await mountFollow();
    await h.act(() => h.follow().scrollProps.onScrollBeginDrag());
    await h.playAt(21);
    assert.equal(h.follow().activeIndex, 2);
    assert.equal(h.follow().showBackToNow, true);
    assert.deepEqual(h.scrolls, []);
    await h.act(() => h.follow().backToNow());
    assert.deepEqual(h.scrolls, [{ y: placeOf(2), animated: true }]);
    assert.equal(h.follow().showBackToNow, false);
    await h.done();
  });

  it('puts the line back at once when the layout above it changes', async () => {
    const h = await mountFollow();
    await h.playAt(31);
    h.scrolls.length = 0;
    await h.act(() => h.follow().onRowLayout(3, 900));
    assert.deepEqual(h.scrolls, [{ y: LIST_Y + 900 - VIEW_HEIGHT / 4, animated: false }]);
    await h.done();
  });

  it('jumps with Reduce Motion, and with a screen reader scrolls only for the button', async () => {
    const still = await mountFollow({ reduceMotion: true });
    await still.playAt(11);
    assert.deepEqual(still.scrolls, [{ y: placeOf(1), animated: false }]);
    await still.done();
    const spoken = await mountFollow({ screenReader: true });
    await spoken.playAt(11);
    assert.equal(spoken.follow().activeIndex, 1);
    assert.equal(spoken.follow().showBackToNow, true);
    assert.deepEqual(spoken.scrolls, []);
    await spoken.act(() => spoken.follow().backToNow());
    assert.deepEqual(spoken.scrolls, [{ y: placeOf(1), animated: true }]);
    await spoken.done();
  });

  it('marks nothing for another episode, other media, a divergent file or another length', async () => {
    const h = await mountFollow();
    const line = async (change: () => Promise<void>) => {
      await change();
      await h.redraw();
      assert.equal(h.follow().showBackToNow, false);
      return h.follow().activeIndex;
    };
    await h.playAt(11);
    assert.equal(await line(() => h.playAt(11, { usingAlternateMedia: true })), -1);
    assert.equal(await line(() => h.playAt(11, { usingAlternateMedia: false })), 1);
    assert.equal(await line(() => h.act(() => h.notes.setState({ divergentFiles: { 'key|hash': true } }))), -1);
    assert.equal(await line(() => h.act(() => h.notes.setState({ divergentFiles: {} }))), 1);
    assert.equal(await line(() => h.act(() => h.notes.setState({ daiAlignmentsLoaded: false }))), -1);
    await h.act(() => h.notes.setState({ daiAlignmentsLoaded: true }));
    h.world.lengthMs = 90_000;
    assert.equal(await line(() => h.playAt(11.5)), -1);
    h.world.lengthMs = LENGTH_MS;
    assert.equal(await line(() => h.playAt(11, { currentEpisodeId: 'two' })), -1);
    await h.done();
  });

  it('renders nothing while the screen is covered, and is right again after', async () => {
    const h = await mountFollow();
    h.world.focused = false;
    await h.redraw();
    h.world.renders = 0;
    await h.playAt(11);
    await h.playAt(21);
    assert.equal(h.world.renders, 0);
    h.world.focused = true;
    await h.redraw();
    assert.equal(h.follow().activeIndex, 2);
    await h.done();
  });
});

describe('a download with other ads than the server’s copy', () => {
  // A 60 s ad before line 2, where the server’s copy has none.
  const reference = (startSec: number, endSec: number, offsetSec: number) => ({
    startSec: startSec + offsetSec, endSec: endSec + offsetSec,
    reference: { startSec, endSec, offsetSec, driftSec: 0, trackSec: LENGTH_MS / 1000 },
  });
  const runs = { 'key|hash': [reference(0, 20, 0), reference(20, 40, 60)] };
  const mount = async (note = true) => {
    const h = await mountFollow({ note });
    h.world.lengthMs = LENGTH_MS + 60_000;
    await h.act(() => h.notes.setState({ alignedShowRunsByFile: runs }));
    return h;
  };

  it('follows by the alignment, and a tapped line goes where this file has it', async () => {
    const h = await mount();
    for (const [sec, line] of [[11, 1], [50, 1], [81, 2], [11, 1], [91, 3]]) {
      await h.playAt(sec);
      assert.equal(h.follow().activeIndex, line, `${sec} s`);
    }
    assert.equal(h.follow().playingSecOf(20), 80);
    await h.done();
  });

  it('marks nothing for a stream, a replaced download, a divergent file or a publisher transcript', async () => {
    const h = await mount();
    await h.playAt(81);
    assert.equal(h.follow().activeIndex, 2);
    h.world.local = false;
    await h.playAt(81.5);
    assert.equal(h.follow().activeIndex, -1);
    h.world.local = true;
    await h.playAt(82);
    assert.equal(h.follow().activeIndex, 2);
    await h.act(() => h.notes.setState({ divergentFiles: { 'key|hash': true } }));
    assert.equal(h.follow().activeIndex, -1);
    await h.act(() => h.notes.setState({
      divergentFiles: {}, episodeContentHashById: { one: { contentHash: 'hash', downloadedAt: 0 } },
    }));
    assert.equal(h.follow().activeIndex, -1, 'the hash is of the download before');
    await h.done();
    const publisher = await mount(false);
    await publisher.playAt(81);
    assert.equal(publisher.follow().activeIndex, -1);
    await publisher.done();
  });

  /** After a restart: the episode is not loaded, and the app knows its rows but not its hash. */
  const restarted = async (world: Partial<Awaited<ReturnType<typeof mountFollow>>['world']> = {}) => {
    const h = await mountFollow({ note: true, current: 'two' });
    Object.assign(h.world, { lengthMs: 0, ...world });
    await h.act(() => h.notes.setState({
      alignedShowRunsByFile: runs, alignedVersionByFile: { 'key|hash': 3 }, episodeContentHashById: {},
    }));
    return h;
  };

  it('starts a tapped line of an episode that is not loaded where its download has it', async () => {
    const h = await restarted();
    assert.equal(h.world.hashed, 1);
    assert.deepEqual([0, 10, 20, 30].map((sec) => h.follow().startSecOf(sec)), [0, 10, 80, 90]);
    await h.redraw();
    assert.equal(h.world.hashed, 1, 'once');
    h.world.fileExists = false;
    assert.equal(h.follow().startSecOf(20), 20, 'the stream plays');
    h.world.fileExists = true;
    await h.act(() => h.notes.setState({ divergentFiles: { 'key|hash': true } }));
    assert.equal(h.follow().startSecOf(20), 20);
    await h.done();
  });

  it('stays on the transcript at the first Play after a restart', async () => {
    const h = await restarted();
    await h.playAt(80, { currentEpisodeId: 'one' });
    let opened = 0;
    const wait = h.follow().afterPlay(() => { opened += 1; });
    h.world.lengthMs = LENGTH_MS + 60_000;
    await h.playAt(81);
    await wait;
    assert.equal(opened, 0);
    assert.equal(h.follow().activeIndex, 2);
    await h.done();
  });

  it('shares one read of a file, and reads again after one that failed', async () => {
    let end!: (hash: string) => void;
    let fail!: (error: Error) => void;
    const h = await restarted({ hash: () => new Promise<string>((resolve, reject) => { end = resolve; fail = reject; }) });
    const reopen = async () => {
      for (const open of [false, true]) {
        h.world.isOpen = open;
        await h.redraw();
      }
    };
    await reopen();
    h.world.active = false;
    await h.redraw();
    h.world.active = true;
    await h.redraw();
    assert.equal(h.world.hashed, 1);
    await h.act(() => fail(new Error('cancelled')));
    await reopen();
    assert.equal(h.world.hashed, 2);
    await h.act(() => end('hash'));
    await reopen();
    assert.equal(h.world.hashed, 2);
    assert.equal(h.follow().startSecOf(20), 80);
    await h.done();
  });

  it('keeps the line’s own time, and never waits, while the hash is unknown', async () => {
    const pending = await restarted({ hash: () => new Promise<string>(() => {}) });
    assert.equal(pending.follow().startSecOf(20), 20);
    await pending.playAt(0, { currentEpisodeId: 'one' });
    let opened = 0;
    await pending.follow().afterPlay(() => { opened += 1; });
    assert.equal(opened, 1);
    assert.equal(pending.timers.size, 0);
    await pending.done();
    const failed = await restarted({ hash: async () => { throw new Error('cancelled'); } });
    assert.equal(failed.follow().startSecOf(20), 20);
    await failed.done();
  });

  it('reads no file when its hash is known, no alignment exists, or the tab is closed', async () => {
    const known = await mount();
    await known.act(() => known.notes.setState({ alignedVersionByFile: { 'key|hash': 3 } }));
    assert.equal(known.world.hashed, 0);
    await known.done();
    const none = await mountFollow({ note: true });
    await none.act(() => none.notes.setState({ episodeContentHashById: {}, alignedVersionByFile: { 'other|hash': 3 } }));
    assert.equal(none.world.hashed, 0);
    await none.done();
    const closed = await mountFollow({ note: true });
    closed.world.isOpen = false;
    await closed.redraw();
    await closed.act(() => closed.notes.setState({ episodeContentHashById: {}, alignedVersionByFile: { 'key|hash': 3 } }));
    assert.equal(closed.world.hashed, 0);
    await closed.done();
  });

  it('stays on the transcript after Play', async () => {
    const h = await mount();
    let opened = 0;
    await h.act(() => h.follow().afterPlay(() => { opened += 1; }));
    assert.equal(opened, 0);
    await h.act(() => h.notes.setState({ alignedShowRunsByFile: {} }));
    await h.act(() => h.follow().afterPlay(() => { opened += 1; }));
    assert.equal(opened, 1);
    await h.done();
  });
});

describe('a stream of an episode whose download is gone', () => {
  const streamed = async (lengthMs = LENGTH_MS, notes: Record<string, unknown> = {}) => {
    const h = await mountFollow({ note: true, current: 'two' });
    Object.assign(h.world, { lengthMs, local: false, fileExists: false, hash: () => new Promise<string>(() => {}) });
    await h.act(() => h.notes.setState({
      alignedVersionByFile: { 'key|gone': 3 }, episodeContentHashById: {}, ...notes,
    }));
    await h.playAt(11, { currentEpisodeId: 'one' });
    return h;
  };

  it('follows by its length, whatever the old alignment said', async () => {
    for (const notes of [{}, { divergentFiles: { 'key|gone': true } }, { daiAlignmentsLoaded: false }]) {
      const h = await streamed(LENGTH_MS, notes);
      assert.equal(h.follow().activeIndex, 1);
      let opened = 0;
      await h.act(() => h.follow().afterPlay(() => { opened += 1; }));
      assert.equal(opened, 0);
      await h.done();
    }
  });

  it('refuses another length', async () => {
    const h = await streamed(90_000);
    assert.equal(h.follow().activeIndex, -1);
    let opened = 0;
    await h.act(() => h.follow().afterPlay(() => { opened += 1; }));
    assert.equal(opened, 1);
    await h.done();
  });

  it('is held to the veto again once its new download plays, also with no hash', async () => {
    const h = await streamed();
    assert.equal(h.follow().activeIndex, 1);
    h.world.local = true;
    h.world.fileExists = true;
    await h.playAt(12);
    assert.equal(h.follow().activeIndex, -1);
    h.world.local = false;
    await h.playAt(13);
    assert.equal(h.follow().activeIndex, 1);
    await h.done();
  });
});

describe('after Play on the transcript', () => {
  async function play(lengthMs: number, setup: (h: Awaited<ReturnType<typeof mountFollow>>) => void = () => {}) {
    const h = await mountFollow({ current: 'two' });
    h.world.lengthMs = 0;
    await h.act(() => setup(h));
    await h.redraw();
    let opened = 0;
    let settled = false;
    await h.playAt(0, { currentEpisodeId: 'one' });
    const wait = h.follow().afterPlay(() => { opened += 1; }).then(() => { settled = true; });
    await h.act(async () => {});
    const waited = h.timers.size;
    h.world.lengthMs = lengthMs;
    return { h, wait, waited, opened: () => opened, settled: () => settled };
  }

  it('stays once the player measured a length that fits', async () => {
    const p = await play(LENGTH_MS);
    assert.equal(p.waited, 1);
    await p.h.playAt(1);
    await p.wait;
    assert.equal(p.opened(), 0);
    assert.equal(p.h.timers.size, 0);
    assert.equal(p.h.follow().activeIndex, 0);
    await p.h.done();
  });

  it('opens the player for a length that does not fit, and after the limit', async () => {
    const other = await play(90_000);
    await other.h.playAt(1);
    await other.wait;
    assert.equal(other.opened(), 1);
    await other.h.done();
    const slow = await play(0);
    await slow.h.act(() => slow.h.timers.forEach((fire) => fire()));
    await slow.wait;
    assert.equal(slow.opened(), 1);
    await slow.h.done();
  });

  it('opens the player at once on another tab or for a divergent file', async () => {
    for (const setup of [
      (h: Awaited<ReturnType<typeof mountFollow>>) => { h.world.isOpen = false; },
      (h: Awaited<ReturnType<typeof mountFollow>>) => h.notes.setState({ divergentFiles: { 'key|hash': true } }),
    ]) {
      const p = await play(0, setup);
      assert.equal(p.waited, 0);
      await p.wait;
      assert.equal(p.opened(), 1);
      await p.h.done();
    }
  });

  it('opens nothing when the listener went to another tab during the wait', async () => {
    for (const lengthMs of [LENGTH_MS, 90_000, 0]) {
      const p = await play(lengthMs);
      p.h.world.isOpen = false;
      await p.h.redraw();
      await p.h.act(() => p.h.timers.forEach((fire) => fire()));
      await p.h.playAt(1);
      await p.wait;
      assert.equal(p.opened(), 0);
      assert.equal(p.h.timers.size, 0);
      await p.h.done();
    }
  });

  it('opens nothing once another play is asked for, or the player lost the load', async () => {
    type World = Awaited<ReturnType<typeof mountFollow>>['world'];
    const replacedBy: Partial<World>[] = [{ playLoading: true }, { generation: 0 }];
    for (const change of replacedBy) {
      for (const told of [true, false]) {
        const p = await play(0);
        Object.assign(p.h.world, change);
        if (told) {
          await p.h.playAt(0);
          assert.equal(p.settled(), true, 'ends at once');
        } else {
          await p.h.act(() => p.h.timers.forEach((fire) => fire()));
        }
        await p.wait;
        assert.equal(p.opened(), 0);
        assert.equal(p.h.timers.size, 0);
        await p.h.done();
      }
    }
  });

  it('opens the player at once for other media, which never gets a length here', async () => {
    for (const other of ['alternate', 'inline', 'later'] as const) {
      const h = await mountFollow({ current: 'one' });
      h.world.lengthMs = 0;
      if (other === 'inline') h.world.inline = true;
      await h.playAt(0, { usingAlternateMedia: other === 'alternate' });
      let opened = 0;
      const wait = h.follow().afterPlay(() => { opened += 1; });
      if (other === 'later') {
        assert.equal(h.timers.size, 1, 'a normal file is waited for');
        await h.playAt(0, { usingAlternateMedia: true });
      }
      await wait;
      assert.equal(opened, 1, other);
      assert.equal(h.timers.size, 0);
      await h.done();
    }
  });

  it('opens nothing and leaves no timer when the listener leaves, or another episode starts', async () => {
    const left = await play(0);
    left.h.world.focused = false;
    await left.h.redraw();
    await left.wait;
    assert.equal(left.opened(), 0);
    assert.equal(left.h.timers.size, 0);
    await left.h.done();
    const replaced = await play(0);
    await replaced.h.playAt(0, { currentEpisodeId: 'two' });
    await replaced.wait;
    assert.equal(replaced.opened(), 0);
    assert.equal(replaced.h.timers.size, 0);
    await replaced.h.done();
    const closed = await play(0);
    await closed.h.done();
    await closed.wait;
    assert.equal(closed.opened(), 0);
    assert.equal(closed.h.timers.size, 0);
  });
});

describe('a play that the listener replaced', () => {
  const store = create(() => ({ playback: { currentEpisodeId: 'old' as string } }));
  const { playLanded } = loadApp('components/transcript/landedPlay.ts', {
    'store/usePineStore': { usePineStore: store, getMeasuredDurationMs: () => 0 },
    'engine/notes/notesService': {},
    'engine/downloads/downloadManager': {},
    '../modules/spruce-audio-align': {},
  }, {}) as { playLanded: (id: string, play: () => Promise<boolean | void>) => Promise<boolean> };
  const commit = (id: string) => store.setState({ playback: { currentEpisodeId: id } });
  const deferred = () => {
    let end!: () => void;
    const play = new Promise<void>((resolve) => { end = resolve; });
    return { play: () => play, end };
  };

  it('does not land, before or after the newer one started', async () => {
    for (const newerFirst of [false, true]) {
      commit('old');
      const [first, second] = [deferred(), deferred()];
      const results = [playLanded('one', first.play), playLanded('one', second.play)];
      const endSecond = () => { commit('one'); second.end(); };
      if (newerFirst) endSecond();
      first.end();
      assert.equal(await results[0], false);
      if (!newerFirst) endSecond();
      assert.equal(await results[1], true);
    }
  });

  it('does not land when another episode plays, or the play says it was replaced', async () => {
    commit('two');
    assert.equal(await playLanded('one', async () => {}), false);
    commit('one');
    assert.equal(await playLanded('one', async () => false), false);
    assert.equal(await playLanded('one', async () => true), true);
    await assert.rejects(playLanded('one', async () => { throw new Error('offline'); }), /offline/);
  });
});

describe('the two screens that follow', () => {
  const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8');

  it('send Play and a tapped line through the follow hook, and nothing else', () => {
    const note = read('app/note/[id].tsx');
    assert.equal((note.match(/router\.push\('\/player'\)/g) ?? []).length, 1, 'only openPlayer');
    assert.equal((note.match(/followOrOpenPlayer\)/g) ?? []).length, 2, 'Play and a line');
    const episode = read('app/episode/[id].tsx');
    assert.equal((episode.match(/afterPlay\(openPlayer\)/g) ?? []).length, 2, 'Play and a line');
    assert.equal((episode.match(/if \(landed\) (await|return) afterPlay\(openPlayer\)/g) ?? []).length, 2, 'only a play that landed');
    assert.equal((episode.match(/onPlayAtMs=\{playCue\}/g) ?? []).length, 1);
  });

  it('show the button outside the ScrollView, as chrome, with a 44 pt target', () => {
    for (const rel of ['app/note/[id].tsx', 'app/episode/[id].tsx']) {
      const src = read(rel);
      assert.ok(src.lastIndexOf('</ScrollView>') < src.indexOf('<BackToNowButton'), rel);
    }
    const button = read('components/transcript/BackToNowButton.tsx');
    assert.match(button, /const MIN_TOUCH_SIZE = 44;/);
    assert.match(button, /<Text chrome [\s\S]*?Back to now\s*<\/Text>/);
  });
});

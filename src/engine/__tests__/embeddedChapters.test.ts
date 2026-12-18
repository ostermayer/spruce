import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Chapter, ChapterSource, Episode } from '../../models/types';
import { chaptersMayAutoSkip, parseChapterSource, sameChapterSource } from '../parser/chapterSource';
import { ChapterAudio, createChapterLoader } from '../parser/embeddedChapters';
import { fetchExternalChapters } from '../parser/feedParser';
import type { RemoteChapters } from '../parser/id3Readers';

const remote = 'https://example.org/ep.mp3';
const feed = 'https://example.org/chapters.json';
const local = 'file:///ep.mp3';
const streamed = [{ id: 'id3:one', title: 'One', startMs: 0 }];
const downloaded = [{ ...streamed[0], startMs: 22500 }];
const json = [{ ...streamed[0], id: 'p20_1' }];
const podlove = [{ ...streamed[0], id: 'psc_1' }];
const onDisk = { localFileUri: local, downloadStatus: 'downloaded' as const, downloadedAt: 1 };
const fromStream: ChapterSource = { kind: 'stream', mediaUrl: remote };
const fromFile: ChapterSource = { kind: 'file', uri: local, sizeBytes: 1000, downloadedAt: 1 };
const complete = (chapters: Chapter[]): RemoteChapters => ({ status: 'complete', chapters });

function fixture(audio: ChapterAudio = 'stream') {
  const episode = {
    id: 'ep', guid: 'guid', mediaType: 'audio', mediaUrl: remote, chapters: [] as Chapter[],
  } as Episode;
  const calls: string[] = [];
  const saved: Chapter[][] = [];
  const sizes = new Map<string, number>([[local, 1000], ['content://media/3', 10]]);
  const deps = {
    episode: (): Episode | undefined => episode,
    audio: (_id: string): ChapterAudio => audio,
    fileSize: (uri: string) => sizes.get(uri),
    canStream: async () => true,
    missingImage: (_uri?: string) => false,
    cacheImages: async (chapters: Chapter[]) => chapters,
    json: async (url: string): Promise<Chapter[]> => { calls.push(url); return []; },
    file: async (url: string): Promise<Chapter[] | undefined> => { calls.push(url); return downloaded; },
    stream: async (_id: string, url: string, _options: { signal: AbortSignal }): Promise<RemoteChapters> => {
      calls.push(url);
      return complete(streamed);
    },
    save: async (_id: string, chapters: Chapter[], source: ChapterSource | undefined, previous: Chapter[]) => {
      assert.equal(previous, episode.chapters);
      episode.chapters = chapters;
      episode.chaptersSource = source;
      saved.push(chapters);
    },
  };
  const loader = createChapterLoader(deps);
  const play = (next: ChapterAudio) => { audio = next; };
  return { episode, deps, calls, saved, sizes, play, loader, run: () => loader.load(episode.id) };
}

it('episode chapter loading — leaves populated feed chapters alone even after a download', async () => {
  const f = fixture('file');
  Object.assign(f.episode, onDisk, { chapters: podlove, chaptersUrl: feed });
  await f.run();
  assert.deepEqual(f.calls, []);
  assert.equal(f.episode.chapters, podlove);
});

it('episode chapter loading — gives JSON the first chance, including when a saved ID3 answer exists', async () => {
  const f = fixture('file');
  Object.assign(f.episode, onDisk, { chaptersUrl: feed, chapters: downloaded, chaptersSource: fromFile });
  f.deps.json = async (url) => { f.calls.push(url); return json; };
  await f.run();
  await f.run();
  assert.deepEqual(f.calls, [feed]);
  assert.deepEqual(f.saved, [json]);
  assert.equal(f.episode.chaptersSource, undefined);
});

it('episode chapter loading — reads an enclosure only while the player streams it in the foreground', async () => {
  for (const audio of ['idle', 'other'] as const) {
    const f = fixture(audio);
    await f.run();
    assert.deepEqual(f.calls, []);
  }
  const f = fixture('stream');
  await f.run();
  await f.run();
  assert.deepEqual(f.calls, [remote]);
  assert.deepEqual(f.episode.chaptersSource, fromStream);
});

it('episode chapter loading — a download finished mid-stream is read only once the file plays', async () => {
  const f = fixture('stream');
  await f.run();
  Object.assign(f.episode, onDisk);
  await f.run();
  assert.deepEqual(f.calls, [remote]);
  assert.equal(f.episode.chapters, streamed);
  f.play('file');
  await f.run();
  await f.run();
  assert.deepEqual(f.calls, [remote, local]);
  assert.deepEqual(f.saved, [streamed, downloaded]);
  assert.deepEqual(f.episode.chaptersSource, fromFile);
});

it('episode chapter loading — chapters follow their audio: a new download, a deleted one and a new enclosure', async () => {
  const f = fixture('idle');
  Object.assign(f.episode, onDisk, { chapters: downloaded, chaptersSource: fromFile });
  await f.run();
  assert.deepEqual(f.calls, []);
  // A re-download at the same path, or a different size there, is other audio.
  f.episode.downloadedAt = 2;
  f.deps.file = async (uri) => { f.calls.push(uri); return []; };
  await f.run();
  assert.deepEqual(f.episode.chapters, []);
  Object.assign(f.episode, { downloadedAt: 1, chapters: downloaded, chaptersSource: fromFile });
  f.sizes.set(local, 999);
  await f.run();
  assert.deepEqual(f.calls, [local, local]);
  // The download is gone: the saved list stays until the stream that plays is read.
  Object.assign(f.episode, { downloadStatus: 'none', localFileUri: undefined, chapters: downloaded, chaptersSource: fromFile });
  await f.run();
  assert.equal(f.episode.chapters, downloaded);
  f.play('stream');
  await f.run();
  assert.equal(f.episode.chapters, streamed);
  f.episode.mediaUrl = remote + '?new';
  await f.run();
  assert.deepEqual(f.calls.slice(2), [remote, remote + '?new']);
  assert.deepEqual(f.episode.chaptersSource, { kind: 'stream', mediaUrl: remote + '?new' });
});

it('episode chapter loading — a refused or failed chapters URL never blocks the file on this device', async () => {
  for (const failure of ['policy', 'error'] as const) {
    const f = fixture('idle');
    Object.assign(f.episode, onDisk, { chaptersUrl: feed });
    if (failure === 'policy') f.deps.canStream = async () => false;
    else f.deps.json = async (url) => { f.calls.push(url); throw new Error('offline'); };
    await f.run();
    assert.equal(f.episode.chapters, downloaded);
    assert.deepEqual(f.calls, failure === 'policy' ? [local] : [feed, local]);
    // A refusal is not an attempt: allowed later, the publisher's chapters still win.
    f.deps.canStream = async () => true;
    f.deps.json = async (url) => { f.calls.push(url); return json; };
    await f.run();
    assert.equal(f.episode.chapters, failure === 'policy' ? json : downloaded);
  }
});

it('episode chapter loading — an interrupted read is retried, an unreadable host and empty answers are not', async () => {
  const f = fixture('stream');
  let answer: RemoteChapters = { status: 'interrupted' };
  f.deps.stream = async (_id, url) => { f.calls.push(url); return answer; };
  await f.run();
  await f.run();
  assert.deepEqual(f.calls, [remote, remote]);
  assert.deepEqual(f.saved, []);
  answer = { status: 'unreadable' };
  await f.run();
  await f.run();
  assert.equal(f.calls.length, 3);
  f.episode.mediaUrl = remote + '?b';
  answer = complete([]);
  await f.run();
  await f.run();
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.saved, []);
  // Each session asks once more.
  await createChapterLoader(f.deps).load(f.episode.id);
  assert.equal(f.calls.length, 5);
});

it('episode chapter loading — a policy refusal or a cancelled transfer is not an attempt', async () => {
  const f = fixture('stream');
  f.deps.canStream = async () => false;
  await f.run();
  assert.deepEqual(f.calls, []);
  f.deps.canStream = async () => true;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  f.deps.stream = async (_id, url, { signal }) => {
    f.calls.push(url);
    entered();
    await new Promise((resolve) => signal.addEventListener('abort', resolve));
    return { status: 'interrupted' };
  };
  const reading = f.run();
  await started;
  f.loader.cancelNetwork();
  await reading;
  f.deps.stream = async (_id, url) => { f.calls.push(url); return complete(streamed); };
  await f.run();
  assert.deepEqual(f.calls, [remote, remote]);
  assert.equal(f.episode.chapters, streamed);
});

it('episode chapter loading — serializes a download behind a stream and never publishes the late stream times', async () => {
  const f = fixture('stream');
  let release!: () => void;
  let entered!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  f.deps.stream = async () => { entered(); await wait; return complete(streamed); };
  const first = f.run();
  await started;
  Object.assign(f.episode, onDisk);
  f.play('file');
  const second = f.run();
  assert.equal(first, second);
  assert.deepEqual(f.calls, []);
  release();
  await second;
  assert.deepEqual(f.calls, [local]);
  assert.deepEqual(f.saved, [downloaded]);
});

it('episode chapter loading — a stream answer that lands after a pause is asked for again on the next play', async () => {
  const f = fixture('stream');
  f.deps.stream = async (_id, url) => { f.calls.push(url); f.play('other'); return complete(streamed); };
  await f.run();
  assert.deepEqual(f.saved, []);
  f.play('stream');
  f.deps.stream = async (_id, url) => { f.calls.push(url); return complete(streamed); };
  await f.run();
  assert.deepEqual(f.calls, [remote, remote]);
  assert.deepEqual(f.saved, [streamed]);
});

it('episode chapter loading — discards the answer if a feed refresh supplied chapters or removed the episode', async () => {
  for (const removed of [true, false]) {
    const f = fixture('stream');
    f.deps.stream = async () => {
      if (removed) f.deps.episode = () => undefined;
      else f.episode.chapters = podlove;
      return complete(streamed);
    };
    await f.run();
    assert.deepEqual(f.saved, []);
  }
});

it('episode chapter loading — reads imported content locally and never probes a video enclosure', async () => {
  const f = fixture('idle');
  f.episode.mediaType = 'video';
  await f.run();
  f.episode.mediaType = 'audio';
  f.episode.mediaUrl = 'content://media/3';
  await f.run();
  assert.deepEqual(f.calls, ['content://media/3']);
});

const art = 'chapter-image:' + 'a'.repeat(64) + '.jpg';
const withArt = [{ ...streamed[0], imageUrl: art }];

it('chapter image eviction — one repair per source and session, even with concurrent viewers and a second purge', async () => {
  for (const file of [false, true]) {
    const f = fixture(file ? 'file' : 'stream');
    if (file) Object.assign(f.episode, onDisk);
    const src = file ? local : remote;
    f.deps.file = async (uri) => { f.calls.push(uri); return withArt; };
    f.deps.stream = async (_id, uri) => { f.calls.push(uri); return complete(withArt); };
    await f.run();
    await f.run();
    assert.deepEqual(f.calls, [src]);
    let purged = true;
    f.deps.missingImage = (uri) => purged && uri === art;
    f.deps.cacheImages = async (chapters) => { purged = false; return chapters; };
    await Promise.all([f.run(), f.run()]);
    assert.equal(purged, false);
    purged = true;
    await f.run();
    assert.deepEqual(f.calls, [src, src]);
    assert.equal(f.saved.length, 2);
    assert.deepEqual(f.episode.chaptersSource, file ? fromFile : fromStream);
  }
});

it('chapter image eviction — a saved stream needs permission for repair and a failed read keeps chapters', async () => {
  const f = fixture('stream');
  Object.assign(f.episode, { chapters: withArt, chaptersSource: fromStream });
  f.deps.missingImage = (uri) => uri === art;
  f.deps.stream = async (_id, uri) => { f.calls.push(uri); return complete([]); };
  f.deps.canStream = async () => false;
  await f.run();
  assert.deepEqual(f.calls, []);
  f.deps.canStream = async () => true;
  await f.run();
  await f.run();
  assert.deepEqual(f.calls, [remote]);
  assert.equal(f.episode.chapters, withArt);
  assert.deepEqual(f.saved, []);
});

it('chapter image eviction — re-reading for pictures cannot move a saved ad break or replace feed data', async () => {
  const f = fixture('stream');
  Object.assign(f.episode, { chapters: withArt, chaptersSource: fromStream });
  f.deps.missingImage = () => true;
  f.deps.stream = async () => complete([{ ...withArt[0], startMs: 5500 }]);
  await f.run();
  assert.equal(f.episode.chapters[0].startMs, 0);
  assert.deepEqual(f.episode.chaptersSource, fromStream);
  f.episode.chapters = [{ ...json[0], imageUrl: art }];
  await createChapterLoader(f.deps).load(f.episode.id);
  assert.equal(f.episode.chapters[0].id, json[0].id);
});

it('chapter sources — embedded sponsor chapters skip on their own only on the file they came from', () => {
  const playing = (over: object = {}) => ({ uri: local, downloadedAt: 1, sizeBytes: () => 1000, ...over });
  assert.equal(chaptersMayAutoSkip(json, undefined, undefined), true);
  assert.equal(chaptersMayAutoSkip(streamed, fromFile, playing()), true);
  const others = [
    [fromStream, playing()], [fromFile, undefined], [undefined, playing()],
    [fromFile, playing({ uri: 'file:///other.mp3' })], [fromFile, playing({ downloadedAt: 2 })],
    [fromFile, playing({ sizeBytes: () => 999 })], [fromFile, playing({ sizeBytes: () => undefined })],
  ] as const;
  for (const [source, file] of others) assert.equal(chaptersMayAutoSkip(streamed, source, file), false);
  assert.equal(sameChapterSource(fromStream, { kind: 'stream', mediaUrl: remote }), true);
  assert.equal(sameChapterSource(fromStream, fromFile), false);
  assert.equal(sameChapterSource(undefined, undefined), false);
  assert.deepEqual(parseChapterSource(JSON.stringify(fromFile)), fromFile);
  for (const bad of [null, '', '{', '{"kind":"file","uri":"x","sizeBytes":-1}', '{"kind":"other"}']) {
    assert.equal(parseChapterSource(bad), undefined);
  }
});

it('chapter sources — a publisher chapters request sends no cookies', async () => {
  const original = globalThis.fetch;
  let init: RequestInit | undefined;
  globalThis.fetch = (async (_url: string, options: RequestInit) => {
    init = options;
    return new Response(JSON.stringify({ chapters: [{ startTime: 0, title: 'Intro' }] }));
  }) as typeof fetch;
  try {
    assert.equal((await fetchExternalChapters(feed)).length, 1);
    assert.equal(init?.credentials, 'omit');
  } finally {
    globalThis.fetch = original;
  }
});

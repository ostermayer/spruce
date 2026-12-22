import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Chapter, ChapterSource, Episode } from '../../models/types';
import {
  chapterPictureUrl, chapterSkipRule, parseChapterSource, sameChapterSource,
} from '../parser/chapterSource';
import { ChapterAudio, ChapterScreenState, createChapterLoader, shouldLoadChapters } from '../parser/embeddedChapters';
import { fetchExternalChapters, parsePodcasting20JsonChapters } from '../parser/feedParser';
import type { Id3Tag } from '../parser/id3Chapters';

const remote = 'https://example.org/ep.mp3';
const feed = 'https://example.org/chapters.json';
const local = 'file:///app/A/Documents/pine_media/ep.mp3';
const moved = 'file:///app/B/Documents/pine_media/ep.mp3';
const first = [{ id: 'id3:one', title: 'One', startMs: 0 }];
const downloaded = [{ ...first[0], startMs: 22500 }];
const json = [{ ...first[0], id: 'p20_1' }];
const podlove = [{ ...first[0], id: 'psc_1' }];
const onDisk = { localFileUri: local, downloadStatus: 'downloaded' as const, downloadedAt: 1 };
const fromFile: ChapterSource = { kind: 'file', uri: local, sizeBytes: 1000, downloadedAt: 1 };
const whole = (chapters: Chapter[]): Id3Tag => ({ chapters, complete: true });

function fixture(audio: ChapterAudio = 'idle') {
  const episode = {
    id: 'ep', guid: 'guid', mediaType: 'audio', mediaUrl: remote, chapters: [] as Chapter[],
  } as Episode;
  const calls: string[] = [];
  const saved: Chapter[][] = [];
  const sizes = new Map<string, number>([[local, 1000], [moved, 1000], ['content://media/3', 10]]);
  const deps = {
    episode: (): Episode | undefined => episode,
    audio: (_id: string): ChapterAudio => audio,
    fileSize: (uri: string) => sizes.get(uri),
    missingImage: (_uri?: string) => false,
    cacheImages: async (chapters: Chapter[]) => chapters,
    json: async (url: string): Promise<Chapter[]> => { calls.push(url); return []; },
    file: async (url: string): Promise<Id3Tag | undefined> => { calls.push(url); return whole(downloaded); },
    save: async (_id: string, chapters: Chapter[], source: ChapterSource | undefined, previous: Chapter[]) => {
      assert.equal(previous, episode.chapters);
      episode.chapters = chapters;
      episode.chaptersSource = source;
      saved.push(chapters);
    },
  };
  const load = createChapterLoader(deps);
  const play = (next: ChapterAudio) => { audio = next; };
  return { episode, deps, calls, saved, sizes, play, load, run: () => load(episode.id) };
}

for (const kind of ['json', 'file']) {
  it('chapter review can read ' + kind + ' again after an inline takeover and withdrawal', async () => {
    const f = fixture('file');
    if (kind === 'json') {
      f.episode.chaptersUrl = feed;
      f.deps.json = async () => json;
    } else Object.assign(f.episode, onDisk);
    await f.run();
    assert.equal(f.saved.length, 1);
    f.episode.chapters = podlove;
    f.episode.chaptersSource = undefined;
    await f.run();
    f.episode.chapters = [];
    await f.run();
    assert.equal(f.saved.length, 2);
    assert.deepEqual(f.episode.chapters, kind === 'json' ? json : downloaded);
  });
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
  assert.deepEqual(f.episode.chaptersSource, { kind: 'json' });
});

it('episode chapter loading — never reads an enclosure, only a download or an import', async () => {
  for (const audio of ['idle', 'file', 'other'] as const) {
    const f = fixture(audio);
    await f.run();
    assert.deepEqual(f.calls, []);
  }
  const f = fixture('idle');
  Object.assign(f.episode, onDisk);
  await f.run();
  await f.run();
  assert.deepEqual(f.calls, [local]);
  assert.deepEqual(f.episode.chaptersSource, fromFile);
});

it('episode chapter loading — a download finished while its stream plays is read once the file plays', async () => {
  const f = fixture('other');
  Object.assign(f.episode, onDisk);
  await f.run();
  assert.deepEqual(f.calls, []);
  f.play('file');
  await f.run();
  await f.run();
  assert.deepEqual(f.calls, [local]);
  assert.deepEqual(f.saved, [downloaded]);
});

it('episode chapter loading — chapters follow their file; a deleted one keeps its list on display', async () => {
  const f = fixture('idle');
  Object.assign(f.episode, onDisk, { chapters: downloaded, chaptersSource: fromFile });
  await f.run();
  assert.deepEqual(f.calls, []);
  // A re-download at the same path, or a different size there, is another file.
  f.episode.downloadedAt = 2;
  f.deps.file = async (uri) => { f.calls.push(uri); return whole([]); };
  await f.run();
  assert.deepEqual(f.episode.chapters, []);
  Object.assign(f.episode, { downloadedAt: 1, chapters: downloaded, chaptersSource: fromFile });
  f.sizes.set(local, 999);
  await f.run();
  assert.deepEqual(f.calls, [local, local]);
  // Nothing on this device to read: the saved list stays (Smart Skip gives it buttons only).
  Object.assign(f.episode, { downloadStatus: 'none', localFileUri: undefined, chapters: downloaded, chaptersSource: fromFile });
  await f.run();
  assert.equal(f.episode.chapters, downloaded);
  assert.equal(f.calls.length, 2);
});

it('episode chapter loading — the same file after iOS moves the app container is not read again', async () => {
  const f = fixture('idle');
  Object.assign(f.episode, onDisk, { localFileUri: moved, chapters: downloaded, chaptersSource: fromFile });
  await f.run();
  assert.deepEqual(f.calls, []);
  assert.equal(sameChapterSource(fromFile, { ...fromFile, uri: moved }), true);
  assert.equal(chapterSkipRule(downloaded, fromFile, { uri: moved, downloadedAt: 1, sizeBytes: () => 1000 }), 'auto');
});

it('episode chapter loading — a failed or empty chapters URL never blocks the file and is asked again', async () => {
  for (const failure of ['empty', 'error'] as const) {
    const f = fixture('idle');
    Object.assign(f.episode, onDisk, { chaptersUrl: feed });
    if (failure === 'error') f.deps.json = async (url) => { f.calls.push(url); throw new Error('offline'); };
    await f.run();
    assert.equal(f.episode.chapters, downloaded);
    assert.deepEqual(f.calls, [feed, local]);
    f.deps.json = async (url) => { f.calls.push(url); return json; };
    await f.run();
    assert.equal(f.episode.chapters, json);
  }
});

it('episode chapter loading — a list cut by a parser limit is saved as partial', async () => {
  const f = fixture('idle');
  Object.assign(f.episode, onDisk);
  f.deps.file = async () => ({ chapters: downloaded, complete: false });
  await f.run();
  assert.deepEqual(f.episode.chaptersSource, { ...fromFile, partial: true });
  assert.equal(chapterSkipRule(downloaded, f.episode.chaptersSource, undefined), 'none');
});

it('episode chapter loading — an answer the episode moved past while pictures were cached is read again', async () => {
  const f = fixture('idle');
  Object.assign(f.episode, onDisk);
  f.deps.cacheImages = async (chapters) => { f.play('other'); return chapters; };
  await f.run();
  assert.deepEqual(f.saved, []);
  f.play('file');
  f.deps.cacheImages = async (chapters) => chapters;
  await f.run();
  assert.deepEqual(f.calls, [local, local]);
  assert.deepEqual(f.saved, [downloaded]);
});

it('episode chapter loading — a trigger during a pass gets one more pass after it', async () => {
  const f = fixture('idle');
  Object.assign(f.episode, onDisk, { chaptersUrl: feed });
  let release!: () => void;
  let entered!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  f.deps.file = async (uri) => { f.calls.push(uri); entered(); await wait; return whole(first); };
  const reading = f.run();
  await started;
  // A new download lands before the read finishes: neither it nor the trigger is lost.
  f.episode.downloadedAt = 2;
  f.deps.file = async (uri) => { f.calls.push(uri); return whole(downloaded); };
  assert.equal(f.run(), reading);
  release();
  await reading;
  assert.deepEqual(f.episode.chapters, downloaded);
  assert.equal(f.episode.chaptersSource?.kind, 'file');
  assert.equal(f.episode.chaptersSource.downloadedAt, 2);
  // The second pass asked the empty chapters URL again, as every trigger does.
  assert.deepEqual(f.calls, [feed, local, local, feed]);
});

it('episode chapter loading — discards the answer if a feed refresh supplied chapters or removed the episode', async () => {
  for (const removed of [true, false]) {
    const f = fixture('idle');
    Object.assign(f.episode, onDisk);
    f.deps.file = async () => {
      if (removed) f.deps.episode = () => undefined;
      else f.episode.chapters = podlove;
      return whole(downloaded);
    };
    await f.run();
    assert.deepEqual(f.saved, []);
  }
});

it('episode chapter loading — reads imported content locally and never a video', async () => {
  const f = fixture('idle');
  f.episode.mediaType = 'video';
  f.episode.mediaUrl = 'content://media/3';
  await f.run();
  f.episode.mediaType = 'audio';
  await f.run();
  assert.deepEqual(f.calls, ['content://media/3']);
});

const art = 'chapter-image:' + 'a'.repeat(64) + '.jpg';
const withArt = [{ ...first[0], imageUrl: art }];

it('chapter pictures — an evicted picture comes back with one more read of the same file per session', async () => {
  const f = fixture('file');
  Object.assign(f.episode, onDisk);
  f.deps.file = async (uri) => { f.calls.push(uri); return whole(withArt.map((ch) => ({ ...ch }))); };
  await f.run();
  await f.run();
  assert.deepEqual(f.calls, [local]);
  let purged = true;
  f.deps.missingImage = (uri) => purged && uri === art;
  f.deps.cacheImages = async (chapters) => { purged = false; return chapters; };
  await f.run();
  assert.equal(purged, false);
  assert.equal(f.saved.length, 2);
  assert.notEqual(f.saved[1], f.saved[0]);
  purged = true;
  await f.run();
  assert.deepEqual(f.calls, [local, local]);
  // Feed chapters are never read for pictures.
  f.episode.chapters = [{ ...json[0], imageUrl: art }];
  await createChapterLoader(f.deps)(f.episode.id);
  assert.equal(f.calls.length, 2);
});

it('chapter sources — embedded sponsor chapters skip by themselves only on the file they came from', () => {
  const playing = (over: object = {}) => ({ uri: local, downloadedAt: 1, sizeBytes: () => 1000, ...over });
  assert.equal(chapterSkipRule(json, undefined, undefined), 'auto');
  assert.equal(chapterSkipRule(downloaded, fromFile, playing()), 'auto');
  const others = [
    [fromFile, undefined], [undefined, playing()], [fromFile, playing({ uri: 'file:///other.mp3' })],
    [fromFile, playing({ downloadedAt: 2 })], [fromFile, playing({ sizeBytes: () => 999 })],
    [fromFile, playing({ sizeBytes: () => undefined })],
  ] as const;
  for (const [source, file] of others) assert.equal(chapterSkipRule(downloaded, source, file), 'buttons');
  assert.equal(chapterSkipRule(downloaded, { ...fromFile, partial: true }, playing()), 'none');
  assert.equal(sameChapterSource(fromFile, { ...fromFile, sizeBytes: 1 }), false);
  assert.equal(sameChapterSource(undefined, undefined), false);
  assert.deepEqual(parseChapterSource(JSON.stringify({ ...fromFile, partial: true })), { ...fromFile, partial: true });
  for (const bad of [null, '', '{', '{"kind":"file","uri":"x","sizeBytes":-1}', '{"kind":"stream","mediaUrl":"x"}']) {
    assert.equal(parseChapterSource(bad), undefined);
  }
});

it('chapter pictures — a cache marker counts only for a chapter read from the episode\'s own file', () => {
  const web = 'https://example.org/p.jpg';
  assert.equal(chapterPictureUrl(withArt[0], fromFile), art);
  assert.equal(chapterPictureUrl(withArt[0], undefined), undefined);
  assert.equal(chapterPictureUrl({ ...json[0], imageUrl: art }, fromFile), undefined);
  assert.equal(chapterPictureUrl({ ...json[0], imageUrl: 'file:///private/a.jpg' }, undefined), undefined);
  assert.equal(chapterPictureUrl({ ...json[0], imageUrl: web }, undefined), web);
  assert.equal(chapterPictureUrl({ ...first[0], imageUrl: web }, fromFile), undefined);
  const parsed = parsePodcasting20JsonChapters({
    chapters: [{ startTime: 0, title: 'A', img: art }, { startTime: 5, title: 'B', img: ' ' + web + ' ' }],
  });
  assert.deepEqual(parsed.map((c) => c.imageUrl), [undefined, web]);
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

it('chapter screens — ask on showing, a new source, opening Chapters or a missing picture, never on their own save', () => {
  const asks: string[] = [];
  let last: ChapterScreenState | undefined;
  const screen = (label: string, over: Partial<ChapterScreenState>) => {
    const next = { ...(last ?? { id: 'ep', visible: true, source: 'a', chaptersOpen: false }), ...over };
    if (shouldLoadChapters(last, next)) asks.push(label);
    last = next;
  };
  screen('mount', {});
  screen('saved: the chapter count changed', {});
  screen('open Chapters', { chaptersOpen: true });
  screen('close Chapters', { chaptersOpen: false });
  screen('open Chapters again', { chaptersOpen: true });
  screen('missing picture', { missingImage: 'chapter-image:x.jpg' });
  screen('picture restored', { missingImage: undefined });
  screen('download finished', { source: 'b' });
  screen('hidden', { visible: false });
  screen('shown again', { visible: true });
  screen('another episode', { id: 'other' });
  assert.deepEqual(asks, [
    'mount', 'open Chapters', 'open Chapters again', 'missing picture', 'download finished', 'shown again', 'another episode',
  ]);
  assert.equal(shouldLoadChapters(undefined, { visible: true, chaptersOpen: true }), false);
});

it('chapter review on a visible screen requests fallback only when inline ownership ends', () => {
  const screen = { id: 'ep', visible: true, chaptersOpen: false };
  assert.ok(shouldLoadChapters({ ...screen, inline: true }, screen));
  assert.ok(!shouldLoadChapters(screen, { ...screen, inline: true }));
});

it('chapter review keeps the old JSON through a failed replacement and retries', async () => {
  const f = fixture('file');
  Object.assign(f.episode, onDisk, { chapters: json, chaptersUrl: feed,
    chaptersSource: parseChapterSource('{"kind":"json","needsRefresh":true}') });
  await f.run();
  assert.deepEqual(f.calls, [feed]);
  assert.equal(f.episode.chapters, json);
  const replacement = [{ ...json[0], title: 'New' }];
  f.deps.json = async () => replacement;
  await f.run();
  assert.equal(f.episode.chapters, replacement);
  assert.deepEqual(f.episode.chaptersSource, { kind: 'json' });
});

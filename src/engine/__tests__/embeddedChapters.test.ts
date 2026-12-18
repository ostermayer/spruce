import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Chapter, Episode } from '../../models/types';
import { createChapterLoader } from '../parser/embeddedChapters';

const remote = 'https://example.org/ep.mp3';
const feed = 'https://example.org/chapters.json';
const local = 'file:///ep.mp3';
const streamed = [{ id: 'id3:one', title: 'One', startMs: 0 }];
const downloaded = [{ ...streamed[0], startMs: 22500 }];
const json = [{ ...streamed[0], id: 'p20_1' }];
const podlove = [{ ...streamed[0], id: 'psc_1' }];
const onDisk = { localFileUri: local, downloadStatus: 'downloaded' as const, downloadedAt: 1 };

function fixture() {
  const episode = {
    id: 'ep', guid: 'guid', mediaType: 'audio', mediaUrl: remote, chapters: [] as Chapter[],
  } as Episode;
  const calls: string[] = [];
  const saved: Chapter[][] = [];
  const deps = {
    episode: (): Episode | undefined => episode,
    canStream: async () => true,
    json: async (url: string): Promise<Chapter[]> => { calls.push(url); return []; },
    file: async (url: string): Promise<Chapter[]> => { calls.push(url); return downloaded; },
    stream: async (url: string): Promise<Chapter[]> => { calls.push(url); return streamed; },
    save: async (_id: string, chapters: Chapter[], previous: Chapter[]) => {
      assert.equal(previous, episode.chapters);
      episode.chapters = chapters;
      saved.push(chapters);
    },
  };
  const load = createChapterLoader(deps);
  return { episode, deps, calls, saved, run: () => load(episode.id) };
}

it('episode chapter loading — leaves populated feed chapters alone even after a download', async () => {
  const f = fixture();
  Object.assign(f.episode, onDisk, { chapters: podlove, chaptersUrl: feed });
  await f.run();
  assert.deepEqual(f.calls, []);
  assert.equal(f.episode.chapters, podlove);
});

it('episode chapter loading — gives JSON the first chance, including when a saved ID3 answer exists', async () => {
  const f = fixture();
  Object.assign(f.episode, onDisk, { chaptersUrl: feed, chapters: streamed });
  f.deps.json = async (url) => { f.calls.push(url); return json; };
  await f.run();
  await f.run();
  assert.deepEqual(f.calls, [feed]);
  assert.deepEqual(f.saved, [json]);
});

it('episode chapter loading — falls through an empty JSON response once and replaces stream times with the downloaded cut', async () => {
  const f = fixture();
  f.episode.chaptersUrl = feed;
  await Promise.all([f.run(), f.run(), f.run()]);
  assert.deepEqual(f.calls, [feed, remote]);
  Object.assign(f.episode, onDisk);
  await f.run();
  await f.run();
  assert.deepEqual(f.saved, [streamed, downloaded]);
  assert.deepEqual(f.calls, [feed, remote, local]);
  f.episode.downloadedAt = 2;
  f.deps.file = async () => [];
  await f.run();
  assert.deepEqual(f.episode.chapters, []);
});

it('episode chapter loading — remembers failures and empty answers only for this episode, source and session', async () => {
  const f = fixture();
  f.episode.chaptersUrl = feed;
  f.deps.json = async (url) => { f.calls.push(url); throw new Error('offline'); };
  f.deps.stream = async (url) => { f.calls.push(url); return []; };
  await f.run();
  await f.run();
  assert.deepEqual(f.calls, [feed, remote]);
  f.episode.mediaUrl = remote + '?new';
  await f.run();
  assert.deepEqual(f.calls, [feed, remote, remote + '?new']);
  await createChapterLoader(f.deps)(f.episode.id);
  assert.deepEqual(f.calls.slice(-2), [feed, remote + '?new']);
});

it('episode chapter loading — keeps a blocked stream eligible and never requires a network for local audio', async () => {
  const f = fixture();
  f.deps.canStream = async () => false;
  await f.run();
  assert.deepEqual(f.calls, []);
  f.deps.canStream = async () => true;
  await f.run();
  f.deps.canStream = async () => false;
  Object.assign(f.episode, onDisk);
  await f.run();
  assert.deepEqual(f.calls, [remote, local]);
});

it('episode chapter loading — serializes a download behind a stream and never publishes the late stream times', async () => {
  const f = fixture();
  let release!: () => void;
  let entered!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  f.deps.stream = async () => { entered(); await wait; return streamed; };
  const first = f.run();
  await started;
  Object.assign(f.episode, onDisk);
  const second = f.run();
  assert.equal(first, second);
  assert.deepEqual(f.calls, []);
  release();
  await second;
  assert.deepEqual(f.calls, [local]);
  assert.deepEqual(f.saved, [downloaded]);
});

it('episode chapter loading — discards the answer if a feed refresh supplied chapters or removed the episode', async () => {
  for (const removed of [true, false]) {
    const f = fixture();
    f.deps.stream = async () => {
      if (removed) f.deps.episode = () => undefined;
      else f.episode.chapters = podlove;
      return streamed;
    };
    await f.run();
    assert.deepEqual(f.saved, []);
  }
});

it('episode chapter loading — reads imported content locally and never probes a video enclosure', async () => {
  const f = fixture();
  f.episode.mediaType = 'video';
  await f.run();
  f.episode.mediaType = 'audio';
  f.episode.mediaUrl = 'content://media/3';
  await f.run();
  assert.deepEqual(f.calls, ['content://media/3']);
});

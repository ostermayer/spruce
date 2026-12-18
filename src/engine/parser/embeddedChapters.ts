import type { Chapter, ChapterSource, Episode } from '../../models/types';
import { isEmbeddedChapter, sameChapterSource } from './chapterSource';
import type { Id3Chapter } from './id3Chapters';
import type { RemoteChapters } from './id3Readers';

type ChapterEpisode = Pick<Episode, 'id' | 'guid' | 'chapters' | 'chaptersSource' | 'chaptersUrl' |
  'mediaType' | 'mediaUrl' | 'downloadStatus' | 'downloadedAt' | 'localFileUri'>;

/**
 * What the player does with an episode. `idle`: not loaded, so only audio on this device may
 * be read. `file`: its download plays. `stream`: its own enclosure streams in the foreground.
 * `other`: a paused or background stream, alternate video or an Archive copy; the chapters
 * shown must keep matching that audio, so nothing is read.
 */
export type ChapterAudio = 'idle' | 'file' | 'stream' | 'other';

type StreamOptions = { signal: AbortSignal; allowed: () => Promise<boolean> };
type Dependencies = {
  episode: (id: string) => ChapterEpisode | undefined;
  audio: (id: string) => ChapterAudio;
  /** The file's size in bytes; undefined when it is missing or unreadable. */
  fileSize: (uri: string) => number | undefined;
  canStream: () => Promise<boolean>;
  json: (url: string) => Promise<Chapter[]>;
  file: (uri: string) => Promise<Id3Chapter[] | undefined>;
  stream: (id: string, url: string, options: StreamOptions) => Promise<RemoteChapters>;
  cacheImages: (chapters: Id3Chapter[]) => Promise<Chapter[]>;
  missingImage: (uri?: string) => boolean;
  save: (id: string, chapters: Chapter[], source: ChapterSource | undefined, previous: Chapter[]) => Promise<void>;
};
type Job =
  | { kind: 'json'; url: string; key: string; repair?: undefined }
  | { kind: 'audio'; source: ChapterSource; key: string; repair?: boolean };
/** `done`: read or refused in this pass. `offline`: the network was refused in this pass. */
type Pass = { tried: Set<string>; done: Set<string>; offline: boolean };
/** `final`: the source answered, so it is not read again this session. */
type Outcome = { chapters?: Chapter[]; final: boolean };

const LOCAL_URI = /^(?:file:\/\/|content:\/\/|\/)/i;
const REMOTE_URI = /^https?:\/\//i;

/** The audio the listener hears now, or would hear from this device without a network. */
function currentAudio(ep: ChapterEpisode, audio: ChapterAudio, deps: Dependencies): ChapterSource | undefined {
  if (ep.mediaType !== 'audio' || audio === 'other') return;
  if (audio === 'stream') {
    return REMOTE_URI.test(ep.mediaUrl) ? { kind: 'stream', mediaUrl: ep.mediaUrl } : undefined;
  }
  const uri = ep.downloadStatus === 'downloaded' && ep.localFileUri ? ep.localFileUri : ep.mediaUrl;
  const sizeBytes = LOCAL_URI.test(uri) ? deps.fileSize(uri) : undefined;
  return sizeBytes ? { kind: 'file', uri, sizeBytes, downloadedAt: ep.downloadedAt } : undefined;
}

/** In order of trust. Feed chapters are never replaced; saved ones only by other audio. */
function* candidates(ep: ChapterEpisode | undefined, deps: Dependencies): Generator<Job> {
  if (!ep || !ep.chapters.every(isEmbeddedChapter)) return;
  if (ep.chaptersUrl) {
    yield { kind: 'json', url: ep.chaptersUrl, key: JSON.stringify([ep.id, ep.guid, 'json', ep.chaptersUrl]) };
  }
  const source = currentAudio(ep, deps.audio(ep.id), deps);
  if (!source) return;
  const key = JSON.stringify([ep.id, ep.guid, source]);
  if (!ep.chapters.length || !sameChapterSource(ep.chaptersSource, source)) {
    yield { kind: 'audio', source, key };
  } else if (ep.chapters.some((ch) => ch.imageUrl)) {
    yield { kind: 'audio', source, key: 'repair:' + key, repair: true };
  }
}

const needsNetwork = (job: Job) => job.kind === 'json' || job.source.kind === 'stream';

function nextJob(id: string, deps: Dependencies, pass: Pass): Job | undefined {
  for (const job of candidates(deps.episode(id), deps)) {
    const skipped = pass.tried.has(job.key) || pass.done.has(job.key) || (pass.offline && needsNetwork(job));
    if (!skipped) return job;
  }
}

async function readStream(
  deps: Dependencies, id: string, url: string, current: () => boolean, network: Set<AbortController>
): Promise<Outcome> {
  const controller = new AbortController();
  network.add(controller);
  try {
    const allowed = async () => await deps.canStream() && current();
    const read = await deps.stream(id, url, { signal: controller.signal, allowed }).catch(() => undefined);
    // Paused or replaced meanwhile: this answer is not shown now, so it stays to be asked again.
    if (!read || read.status === 'interrupted' || (read.status === 'complete' && !current())) return { final: false };
    if (read.status === 'unreadable') return { final: true };
    return { chapters: await deps.cacheImages(read.chapters), final: true };
  } finally {
    network.delete(controller);
  }
}

async function read(
  deps: Dependencies, id: string, job: Job, current: () => boolean, network: Set<AbortController>
): Promise<Outcome> {
  if (job.kind === 'json') return { chapters: await deps.json(job.url).catch(() => undefined), final: true };
  if (job.source.kind === 'stream') return readStream(deps, id, job.source.mediaUrl, current, network);
  const parsed = await deps.file(job.source.uri).catch(() => undefined);
  if (!current()) return { final: false };
  return { chapters: parsed && await deps.cacheImages(parsed), final: true };
}

// A range read for an evicted picture may come from a different ad cut.
// A fresh array also tells the player to recheck a restored file at the same URI.
function restorePictures(saved: Chapter[], fresh: Chapter[]): Chapter[] {
  const byId = new Map(fresh.map((ch) => [ch.id, ch]));
  return saved.map((ch) => {
    const next = byId.get(ch.id);
    return ch.imageUrl && next?.imageUrl && ch.title === next.title
      ? { ...ch, imageUrl: next.imageUrl }
      : { ...ch };
  });
}

async function apply(deps: Dependencies, id: string, job: Job, chapters: Chapter[]) {
  const live = deps.episode(id);
  if (!live) return;
  if (job.kind === 'json') {
    if (chapters.length) await deps.save(id, chapters, undefined, live.chapters);
  } else if (job.repair) {
    if (chapters.length) await deps.save(id, restorePictures(live.chapters, chapters), live.chaptersSource, live.chapters);
  } else if (chapters.length || live.chapters.length) {
    // The list must match the audio that plays, also when that audio has no chapters.
    await deps.save(id, chapters, chapters.length ? job.source : undefined, live.chapters);
  }
}

async function run(id: string, deps: Dependencies, pass: Pass, network: Set<AbortController>) {
  for (let job = nextJob(id, deps, pass); job; job = nextJob(id, deps, pass)) {
    const chosen = job;
    const current = () => nextJob(id, deps, pass)?.key === chosen.key;
    // Check disk only on entry. A successful repair changes the result before save.
    if (job.repair && !deps.episode(id)?.chapters.some((ch) => deps.missingImage(ch.imageUrl))) {
      pass.done.add(job.key);
      continue;
    }
    if (needsNetwork(job)) {
      const allowed = await deps.canStream();
      if (!current()) continue;
      // A policy refusal is not an attempt, and audio on this device needs no network.
      pass.offline = !allowed;
      if (!allowed) continue;
    }
    const outcome = await read(deps, id, job, current, network);
    const matches = current();
    pass.done.add(job.key);
    if (outcome.final) pass.tried.add(job.key);
    if (matches && outcome.chapters) await apply(deps, id, job, outcome.chapters);
  }
}

/**
 * One worker per episode. Re-select after each await so a completed download or a stream that
 * stopped playing takes over even if it arrived during a read.
 */
export function createChapterLoader(deps: Dependencies) {
  const tried = new Set<string>();
  const pending = new Map<string, Promise<void>>();
  const network = new Set<AbortController>();

  function load(id: string): Promise<void> {
    const active = pending.get(id);
    if (active) return active;
    const pass: Pass = { tried, done: new Set(), offline: false };
    const job = Promise.resolve().then(() => run(id, deps, pass, network)).finally(() => pending.delete(id));
    pending.set(id, job);
    return job;
  }

  /** Stream on Wi-Fi Only took effect or the app left the foreground: stop range reads now. */
  function cancelNetwork() {
    for (const controller of network) controller.abort();
  }

  return { load, cancelNetwork };
}

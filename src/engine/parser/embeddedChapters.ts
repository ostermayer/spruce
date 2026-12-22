import type { Chapter, ChapterSource, Episode, FileChapterSource } from '../../models/types';
import { isEmbeddedChapter, sameChapterSource } from './chapterSource';
import type { Id3Chapter, Id3Tag } from './id3Chapters';

type ChapterEpisode = Pick<Episode, 'id' | 'guid' | 'chapters' | 'chaptersSource' | 'chaptersUrl' |
  'mediaType' | 'mediaUrl' | 'downloadStatus' | 'downloadedAt' | 'localFileUri'>;

/**
 * What the player does with an episode. `idle`: not loaded, so its download or import may be
 * read. `file`: that file plays. `other`: a stream, alternate video or an Archive copy plays,
 * and the chapters shown must not change under it.
 */
export type ChapterAudio = 'idle' | 'file' | 'other';

type Dependencies = {
  episode: (id: string) => ChapterEpisode | undefined;
  audio: (id: string) => ChapterAudio;
  /** The file's size in bytes; undefined when it is missing or unreadable. */
  fileSize: (uri: string) => number | undefined;
  json: (url: string) => Promise<Chapter[]>;
  file: (uri: string) => Promise<Id3Tag | undefined>;
  cacheImages: (chapters: Id3Chapter[], held: Set<string>) => Promise<Chapter[]>;
  releaseImages?: (held: Set<string>) => void;
  missingImage: (uri?: string) => boolean;
  save: (id: string, chapters: Chapter[], source: ChapterSource | undefined, previous: Chapter[], requestedUrl?: string) => Promise<void>;
};
type Job =
  | { kind: 'json'; url: string; key: string }
  | { kind: 'file'; source: FileChapterSource; key: string };
/** `done`: read in this pass. `picturesMissing`: checked once a pass, before a read restores them. */
type Pass = { held: Set<string>; tried: Set<string>; done: Set<string>; picturesMissing?: boolean };
/** `final`: the source answered, so it is not read again this session. */
type Outcome = { chapters?: Chapter[]; source?: ChapterSource; final: boolean };

const LOCAL_URI = /^(?:file:\/\/|content:\/\/|\/)/i;

/** The download or imported file the listener hears now, or would hear next. */
function currentFile(ep: ChapterEpisode, deps: Dependencies): FileChapterSource | undefined {
  if (ep.mediaType !== 'audio' || deps.audio(ep.id) === 'other') return;
  const uri = ep.downloadStatus === 'downloaded' && ep.localFileUri ? ep.localFileUri : ep.mediaUrl;
  const sizeBytes = LOCAL_URI.test(uri) ? deps.fileSize(uri) : undefined;
  return sizeBytes ? { kind: 'file', uri, sizeBytes, downloadedAt: ep.downloadedAt } : undefined;
}

/** In order of trust. Feed chapters are never replaced; saved ones only by another file. */
function* candidates(ep: ChapterEpisode | undefined, deps: Dependencies, pass: Pass): Generator<Job> {
  if (!ep) return;
  const replacingJson = ep.chaptersSource?.kind === 'json' && ep.chaptersSource.needsRefresh;
  if (!replacingJson && !ep.chapters.every(isEmbeddedChapter)) return;
  if (ep.chaptersUrl) {
    yield { kind: 'json', url: ep.chaptersUrl, key: JSON.stringify([ep.id, ep.guid, 'json', ep.chaptersUrl]) };
  }
  if (replacingJson) return;
  const source = currentFile(ep, deps);
  if (!source) return;
  const key = JSON.stringify([ep.id, ep.guid, source]);
  if (!ep.chapters.length || !sameChapterSource(ep.chaptersSource, source)) {
    yield { kind: 'file', source, key };
    return;
  }
  // A picture the OS evicted from the cache comes back with one more read of the same file.
  pass.picturesMissing ??= ep.chapters.some((ch) => deps.missingImage(ch.imageUrl));
  if (pass.picturesMissing && !pass.done.has(key)) yield { kind: 'file', source, key: 'pictures:' + key };
}

function nextJob(id: string, deps: Dependencies, pass: Pass): Job | undefined {
  for (const job of candidates(deps.episode(id), deps, pass)) {
    if (!pass.tried.has(job.key) && !pass.done.has(job.key)) return job;
  }
}

async function read(deps: Dependencies, job: Job, current: () => boolean, held: Set<string>): Promise<Outcome> {
  if (job.kind === 'json') {
    // As before 1.0.6: a failure or an empty answer is asked for again on the next trigger.
    const chapters = await deps.json(job.url).catch(() => []);
    return { chapters, final: chapters.length > 0 };
  }
  const tag = await deps.file(job.source.uri).catch(() => undefined);
  // An inaccessible file tells us nothing about a previously saved chapter list.
  if (!tag) return { final: true };
  if (!current()) return { final: false };
  const source: ChapterSource = tag.complete ? job.source : { ...job.source, partial: true };
  return { chapters: await deps.cacheImages(tag.chapters, held), source, final: true };
}

async function apply(deps: Dependencies, id: string, job: Job, outcome: Outcome) {
  const live = deps.episode(id);
  const chapters = outcome.chapters;
  if (!live || !chapters) return;
  if (job.kind === 'json') {
    if (chapters.length) await deps.save(id, chapters, { kind: 'json' }, live.chapters, job.url);
  } else if (chapters.length || live.chapters.length) {
    // The list must match the file, also when the file has no chapters.
    await deps.save(id, chapters, chapters.length ? outcome.source : undefined, live.chapters);
  }
}

async function run(id: string, deps: Dependencies, pass: Pass) {
  for (let job = nextJob(id, deps, pass); job; job = nextJob(id, deps, pass)) {
    const chosen = job;
    const current = () => nextJob(id, deps, pass)?.key === chosen.key;
    const outcome = await read(deps, job, current, pass.held);
    // Checked after the pictures are cached too: an answer the episode moved past is read again.
    const matches = current();
    pass.done.add(job.key);
    if (!matches) continue;
    // The saved list suppresses duplicate successful reads until an inline takeover ends.
    if (outcome.final && (!outcome.chapters?.length || job.key.startsWith('pictures:'))) pass.tried.add(job.key);
    await apply(deps, id, job, outcome);
  }
}

/**
 * One worker per episode. Re-select after each await so a completed download takes over even
 * if it arrived during a read, and give a trigger that arrives during a pass one more pass.
 */
export function createChapterLoader(deps: Dependencies) {
  const tried = new Set<string>();
  const pending = new Map<string, Promise<void>>();
  const again = new Set<string>();

  async function drain(id: string) {
    const held = new Set<string>();
    try {
      do {
        again.delete(id);
        await run(id, deps, { held, tried, done: new Set() }).catch(() => {});
      } while (again.has(id));
    } finally {
      pending.delete(id);
      deps.releaseImages?.(held);
    }
  }

  return function loadChaptersForEpisode(id: string): Promise<void> {
    const active = pending.get(id);
    if (active) {
      again.add(id);
      return active;
    }
    const job = Promise.resolve().then(() => drain(id));
    pending.set(id, job);
    return job;
  };
}

/** What a screen showing an episode knows when it may ask for chapters. */
export type ChapterScreenState = {
  id?: string;
  visible: boolean;
  /** The episode's audio and chapters URL: a new one may carry other chapters. */
  source?: string;
  inline?: boolean;
  chaptersOpen: boolean;
  missingImage?: string;
};

/**
 * A screen asks on showing the episode, on a new source, on opening Chapters and on finding a
 * picture missing. Never on its own save (a new chapter count), on closing or on reopening a
 * view: every pass may ask the chapters URL again.
 */
export function shouldLoadChapters(previous: ChapterScreenState | undefined, next: ChapterScreenState): boolean {
  if (!next.visible || !next.id) return false;
  if (!previous?.visible || previous.id !== next.id || previous.source !== next.source) return true;
  if (previous.inline && !next.inline) return true;
  if (next.chaptersOpen && !previous.chaptersOpen) return true;
  return Boolean(next.missingImage) && next.missingImage !== previous.missingImage;
}

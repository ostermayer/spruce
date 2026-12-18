import type { Chapter, Episode } from '../../models/types';
import type { Id3Chapter } from './id3Chapters';

type ChapterEpisode = Pick<Episode, 'id' | 'guid' | 'chapters' | 'chaptersUrl' | 'mediaType' |
  'mediaUrl' | 'downloadStatus' | 'downloadedAt' | 'localFileUri'>;
type Source = { kind: 'json' | 'file' | 'stream'; uri: string; key: string; repair?: boolean };
type Dependencies = {
  episode: (id: string) => ChapterEpisode | undefined;
  canStream: () => Promise<boolean>;
  json: (url: string) => Promise<Chapter[]>;
  file: (uri: string) => Promise<Id3Chapter[] | undefined>;
  stream: (url: string, allowed: () => Promise<boolean>) => Promise<Id3Chapter[]>;
  cacheImages: (chapters: Id3Chapter[]) => Promise<Chapter[]>;
  missingImage: (uri?: string) => boolean;
  save: (id: string, chapters: Chapter[], previous: Chapter[]) => Promise<void>;
};

// A new download can replace the bytes at the same path, including its ad breaks.
function source(ep: ChapterEpisode, kind: Source['kind'], uri: string): Source {
  const revision = kind === 'file' ? ep.downloadedAt : undefined;
  return { kind, uri, key: JSON.stringify([ep.id, ep.guid, kind, uri, revision]) };
}

function nextSource(ep: ChapterEpisode | undefined, tried: Set<string>): Source | undefined {
  if (!ep || ep.chapters.some((c) => !c.id.startsWith('id3:'))) return;
  if (ep.chaptersUrl) {
    const json = source(ep, 'json', ep.chaptersUrl);
    if (!tried.has(json.key)) return json;
  }
  if (ep.mediaType !== 'audio') return;
  const local = ep.downloadStatus === 'downloaded' && ep.localFileUri;
  const uri = local || ep.mediaUrl;
  const isFile = /^(?:file:\/\/|content:\/\/|\/)/i.test(uri);
  if (!isFile && !/^https?:\/\//i.test(uri)) return;
  const audio = source(ep, isFile ? 'file' : 'stream', uri);
  if ((isFile || !ep.chapters.length) && !tried.has(audio.key)) return audio;
  const key = 'repair:' + audio.key;
  if (!tried.has(key) && ep.chapters.some((ch) => ch.imageUrl)) return { ...audio, key, repair: true };
}

async function read(deps: Dependencies, input: Source, current: () => boolean) {
  if (input.kind === 'json') return deps.json(input.uri);
  const parsed = input.kind === 'file'
    ? await deps.file(input.uri)
    : await deps.stream(input.uri, async () => await deps.canStream() && current());
  return parsed && current() ? deps.cacheImages(parsed) : undefined;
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

async function run(id: string, deps: Dependencies, tried: Set<string>) {
  const next = () => nextSource(deps.episode(id), tried);
  for (let input = next(); input; input = next()) {
    // Check disk only on entry. A successful repair changes the result before save.
    if (input.repair && !deps.episode(id)?.chapters.some((ch) => deps.missingImage(ch.imageUrl))) return;
    const chosen = input;
    const current = () => next()?.key === chosen.key;
    if (input.kind !== 'file') {
      const allowed = await deps.canStream();
      if (!current()) continue;
      if (!allowed) return; // A policy refusal is not an attempt.
    }
    const chapters = await read(deps, input, current).catch(() => undefined);
    const matches = current();
    tried.add(input.key);
    const live = deps.episode(id);
    if (!matches || !live || !chapters) continue;
    // A saved stream timeline cannot authorize skips on a chapterless local cut.
    if (input.repair) {
      if (chapters.length) await deps.save(id, restorePictures(live.chapters, chapters), live.chapters);
    } else if (chapters.length || (input.kind === 'file' && live.chapters.length)) {
      await deps.save(id, chapters, live.chapters);
    }
  }
}

/** One worker per episode. Re-select after each await so a completed download
 * takes over even if it arrived during an enclosure or JSON request. */
export function createChapterLoader(deps: Dependencies) {
  const tried = new Set<string>();
  const pending = new Map<string, Promise<void>>();

  return function loadChaptersForEpisode(id: string): Promise<void> {
    const active = pending.get(id);
    if (active) return active;
    const job = Promise.resolve().then(() => run(id, deps, tried)).finally(() => pending.delete(id));
    pending.set(id, job);
    return job;
  };
}

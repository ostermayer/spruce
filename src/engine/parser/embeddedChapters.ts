import type { Chapter, Episode } from '../../models/types';

type ChapterEpisode = Pick<Episode, 'id' | 'guid' | 'chapters' | 'chaptersUrl' | 'mediaType' |
  'mediaUrl' | 'downloadStatus' | 'downloadedAt' | 'localFileUri'>;
type Source = { kind: 'json' | 'file' | 'stream'; uri: string; key: string };
type Dependencies = {
  episode: (id: string) => ChapterEpisode | undefined;
  canStream: () => Promise<boolean>;
  json: (url: string) => Promise<Chapter[]>;
  file: (uri: string) => Promise<Chapter[] | undefined>;
  stream: (url: string, allowed: () => Promise<boolean>) => Promise<Chapter[]>;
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
  if (!isFile && (!/^https?:\/\//i.test(uri) || ep.chapters.length)) return;
  const audio = source(ep, isFile ? 'file' : 'stream', uri);
  if (!tried.has(audio.key)) return audio;
}

async function read(deps: Dependencies, input: Source, current: () => boolean) {
  if (input.kind === 'file') return deps.file(input.uri);
  if (input.kind === 'json') return deps.json(input.uri);
  return deps.stream(input.uri, async () => await deps.canStream() && current());
}

async function run(id: string, deps: Dependencies, tried: Set<string>) {
  const next = () => nextSource(deps.episode(id), tried);
  for (let input = next(); input; input = next()) {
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
    if (chapters.length || (input.kind === 'file' && live.chapters.length)) {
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

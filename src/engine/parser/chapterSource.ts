import type { Chapter, ChapterSource } from '../../models/types';

/** Ids of chapters read from the audio's own ID3 tag. Feed chapters never use it. */
export const EMBEDDED_CHAPTER_PREFIX = 'id3:';

export const isEmbeddedChapter = (chapter: Chapter) => chapter.id.startsWith(EMBEDDED_CHAPTER_PREFIX);

/** The download the player plays now. */
export type PlayingFile = { uri: string; downloadedAt?: number; sizeBytes: () => number | undefined };

export function sameChapterSource(a: ChapterSource | undefined, b: ChapterSource | undefined): boolean {
  if (!a || !b) return false;
  if (a.kind === 'stream') return b.kind === 'stream' && a.mediaUrl === b.mediaUrl;
  if (b.kind === 'stream') return false;
  return a.uri === b.uri && a.sizeBytes === b.sizeBytes && a.downloadedAt === b.downloadedAt;
}

/**
 * Sponsor chapters read from the audio may skip on their own only on the very file they came
 * from. Two requests to a dynamic-ad host can return two cuts, and alternate video has its own
 * timeline, so everywhere else they offer the Skip Ad button. Feed chapters keep their rule.
 */
export function chaptersMayAutoSkip(
  chapters: readonly Chapter[],
  source: ChapterSource | undefined,
  playing: PlayingFile | undefined
): boolean {
  if (!chapters.some(isEmbeddedChapter)) return true;
  if (source?.kind !== 'file' || !playing) return false;
  if (source.uri !== playing.uri || source.downloadedAt !== playing.downloadedAt) return false;
  return source.sizeBytes === playing.sizeBytes();
}

const isCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** A stored source, or nothing when the row holds none or a malformed one. */
export function parseChapterSource(json: string | null | undefined): ChapterSource | undefined {
  if (!json) return;
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    if (value?.kind === 'stream' && typeof value.mediaUrl === 'string') {
      return { kind: 'stream', mediaUrl: value.mediaUrl };
    }
    if (value?.kind !== 'file' || typeof value.uri !== 'string' || !isCount(value.sizeBytes)) return;
    const source: ChapterSource = { kind: 'file', uri: value.uri, sizeBytes: value.sizeBytes as number };
    if (isCount(value.downloadedAt)) source.downloadedAt = value.downloadedAt as number;
    return source;
  } catch {
    return undefined;
  }
}

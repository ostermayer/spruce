import type { Chapter, ChapterSource } from '../../models/types';
import { mediaPathInContainer } from '../downloads/transferPolicy';
import { secureImageUrl } from '../utils/artwork';

/** Ids of chapters read from the audio's own ID3 tag. Feed chapters never use it. */
export const EMBEDDED_CHAPTER_PREFIX = 'id3:';
/** A picture Spruce cached from a chapter's own file; never a URL a feed may name. */
export const CHAPTER_IMAGE_MARKER = 'chapter-image:';

export const isEmbeddedChapter = (chapter: Chapter) => chapter.id.startsWith(EMBEDDED_CHAPTER_PREFIX);

/** The download the player plays now. */
export type PlayingFile = { uri: string; downloadedAt?: number; sizeBytes: () => number | undefined };

/** What Smart Skip may do with an episode's chapters. */
export type ChapterSkipRule = 'auto' | 'buttons' | 'none';

const sameFileUri = (a: string, b: string) => mediaPathInContainer(a) === mediaPathInContainer(b);

/** The same download or import. iOS can move the app container between launches. */
export function sameChapterSource(a: ChapterSource | undefined, b: ChapterSource | undefined): boolean {
  if (a?.kind !== 'file' || b?.kind !== 'file') return false;
  return sameFileUri(a.uri, b.uri) && a.sizeBytes === b.sizeBytes && a.downloadedAt === b.downloadedAt;
}

/**
 * Sponsor chapters read from a file skip by themselves only while that very file plays on the
 * primary audio; anywhere else they offer the Skip Ad button. A list a parser limit cut short
 * has no trustworthy last boundary, so it gives Smart Skip nothing. Feed chapters keep their rule.
 */
export function chapterSkipRule(
  chapters: readonly Chapter[],
  source: ChapterSource | undefined,
  playing: PlayingFile | undefined
): ChapterSkipRule {
  if (!chapters.some(isEmbeddedChapter)) return 'auto';
  if (source?.kind === 'file' && source.partial) return 'none';
  if (source?.kind !== 'file' || !playing) return 'buttons';
  if (!sameFileUri(source.uri, playing.uri) || source.downloadedAt !== playing.downloadedAt) return 'buttons';
  return source.sizeBytes === playing.sizeBytes() ? 'auto' : 'buttons';
}

/**
 * The picture to show for a chapter. A cache marker counts only for a chapter Spruce read from
 * this episode's own file, and a feed's picture only as a web URL, over https as the episode's
 * artwork is (`secureImageUrl`), so the player still tells the two apart (review round 1).
 */
export function chapterPictureUrl(chapter: Chapter | undefined, source: ChapterSource | undefined): string | undefined {
  const url = chapter?.imageUrl;
  if (!chapter || !url) return undefined;
  if (isEmbeddedChapter(chapter)) {
    return source?.kind === 'file' && url.startsWith(CHAPTER_IMAGE_MARKER) ? url : undefined;
  }
  return /^https?:\/\//i.test(url) ? secureImageUrl(url) : undefined;
}

const isCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** A stored source, or nothing when the row holds none or a malformed one. */
export function parseChapterSource(json: string | null | undefined): ChapterSource | undefined {
  if (!json) return;
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    if (value?.kind === 'json') {
      return value.needsRefresh === true ? { kind: 'json', needsRefresh: true } : { kind: 'json' };
    }
    if (value?.kind !== 'file' || typeof value.uri !== 'string' || !isCount(value.sizeBytes)) return;
    const source: ChapterSource = { kind: 'file', uri: value.uri, sizeBytes: value.sizeBytes as number };
    if (isCount(value.downloadedAt)) source.downloadedAt = value.downloadedAt as number;
    if (value.partial === true) source.partial = true;
    return source;
  } catch {
    return undefined;
  }
}

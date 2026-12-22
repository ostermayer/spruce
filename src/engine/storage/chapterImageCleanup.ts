/**
 * Which saved chapter pictures to delete at startup maintenance: a picture no episode's chapters
 * name anymore (its import, download or show was deleted), and stale `.part` files of writes a
 * killed run left behind. Zero React Native / Expo imports so the selection stays unit-testable.
 */

import type { Episode } from '../../models/types';
import { CHAPTER_IMAGE_MARKER } from '../parser/chapterSource';

/** A saved picture's disk name: the SHA-256 of its bytes plus its extension. */
export const CHAPTER_IMAGE_FILE_RE = /^[0-9a-f]{64}\.(?:jpg|png)$/;

const MARKED_URI_RE = new RegExp('^' + CHAPTER_IMAGE_MARKER + '([0-9a-f]{64}\\.(?:jpg|png))$');

/** The disk name a chapter's marked picture URI points at, else undefined (never a feed URL). */
export function markedChapterImageName(uri: string | undefined): string | undefined {
  return uri ? MARKED_URI_RE.exec(uri)?.[1] : undefined;
}

/** Every saved picture some episode's chapters still name. */
export function referencedChapterImageNames(
  episodes: readonly Pick<Episode, 'chapters'>[]
): Set<string> {
  const names = new Set<string>();
  for (const episode of episodes) {
    for (const chapter of episode.chapters ?? []) {
      const name = markedChapterImageName(chapter.imageUrl);
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * Chapters never reference .part files. Keep both paths of an in-flight write and
 * the finished pictures still in use. Leave unrelated files alone.
 */
export function selectStaleChapterImageFiles(
  fileNames: readonly string[],
  referencedNames: ReadonlySet<string>,
  inFlightNames: ReadonlySet<string> = new Set()
): string[] {
  const stale: string[] = [];
  for (const name of fileNames) {
    const partial = name.endsWith('.part');
    const image = partial ? name.slice(0, -'.part'.length) : name;
    if (!CHAPTER_IMAGE_FILE_RE.test(image) || inFlightNames.has(image)) continue;
    if (partial || !referencedNames.has(image)) stale.push(name);
  }
  return stale;
}

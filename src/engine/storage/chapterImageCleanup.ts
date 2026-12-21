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
 * Files of `chapter-images/` to delete: unreferenced pictures, and `.part` files whose image is
 * neither referenced nor being written right now. Anything else the folder holds stays.
 */
export function selectStaleChapterImageFiles(
  fileNames: readonly string[],
  referencedNames: ReadonlySet<string>,
  inFlightNames: ReadonlySet<string> = new Set()
): string[] {
  const stale: string[] = [];
  for (const name of fileNames) {
    if (name.endsWith('.part')) {
      const image = name.slice(0, -'.part'.length);
      if (
        CHAPTER_IMAGE_FILE_RE.test(image) &&
        !referencedNames.has(image) &&
        !inFlightNames.has(image)
      ) {
        stale.push(name);
      }
      continue;
    }
    if (CHAPTER_IMAGE_FILE_RE.test(name) && !referencedNames.has(name)) stale.push(name);
  }
  return stale;
}

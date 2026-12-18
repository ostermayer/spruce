/**
 * Pure Chapter Navigation & Active-Chapter Highlighting Helpers.
 * Zero React Native / Expo imports so 100% unit-testable in Node.
 */

import { Chapter } from '../../models/types';

/**
 * The playhead has passed the chapter's own end: a gap before the next chapter, or the rest of
 * the episode after the last one. Chapters without an end last until the next one starts.
 */
export function isPastChapterEnd(chapter: Chapter | undefined, positionMs: number): boolean {
  const endMs = chapter?.endMs;
  return typeof endMs === 'number' && Number.isFinite(endMs) && endMs > chapter!.startMs && positionMs >= endMs;
}

/**
 * A chapter's picture shows only while that chapter plays. The previous chapter's picture never
 * carries over, and after a chapter ends with no new picture the episode's artwork returns.
 */
export function resolveChapterArtwork(
  chapterImage: string | undefined,
  episodeArtwork: string | undefined,
  imageMissing: boolean
): string | undefined {
  return (!imageMissing && chapterImage) || episodeArtwork;
}

/**
 * Returns chapters in ascending chronological `startMs` order (preserving original
 * relative order for duplicate timestamps). Never mutates the input array.
 */
export function sortChaptersByStart(chapters: readonly Chapter[]): Chapter[] {
  if (!Array.isArray(chapters) || chapters.length <= 1) {
    return Array.isArray(chapters) ? [...chapters] : [];
  }
  return chapters
    .map((ch, originalIndex) => ({ ch, originalIndex }))
    .sort((a, b) => {
      const aStart = Number.isFinite(a.ch.startMs) ? a.ch.startMs : 0;
      const bStart = Number.isFinite(b.ch.startMs) ? b.ch.startMs : 0;
      if (aStart !== bStart) return aStart - bStart;
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.ch);
}

/**
 * Finds the index of the currently active chapter for `positionMs`.
 *
 * Works accurately even if `chapters` is unsorted or contains duplicate `startMs` values:
 *  - Returns `-1` when `chapters` is empty, `positionMs` is invalid/negative, or before the earliest chapter.
 *  - On an exact boundary (`positionMs === ch.startMs`), selects that chapter.
 *  - On duplicate `startMs` values, selects the latest chapter sharing that start timestamp.
 */
export function findActiveChapterIndex(
  chapters: readonly Chapter[],
  positionMs: number
): number {
  if (!Array.isArray(chapters) || chapters.length === 0) return -1;
  if (!Number.isFinite(positionMs) || positionMs < 0) return -1;

  let activeIdx = -1;
  let bestStartMs = -1;

  for (let i = 0; i < chapters.length; i++) {
    const startMs = chapters[i]?.startMs;
    if (typeof startMs !== 'number' || !Number.isFinite(startMs) || startMs < 0) {
      continue;
    }
    if (positionMs >= startMs && startMs >= bestStartMs) {
      bestStartMs = startMs;
      activeIdx = i;
    }
  }

  return activeIdx;
}

/**
 * Returns the next chronological chapter after `positionMs`, or `null` if at/after the last chapter.
 */
export function getNextChapter(
  chapters: readonly Chapter[],
  positionMs: number
): Chapter | null {
  if (!Array.isArray(chapters) || chapters.length === 0) return null;
  const sorted = sortChaptersByStart(chapters);
  const idx = findActiveChapterIndex(sorted, positionMs);
  if (idx + 1 < sorted.length) {
    return sorted[idx + 1];
  }
  return null;
}

/**
 * Returns the target chapter for a "Previous Chapter" action:
 *  - If > 3 seconds into the active chapter, restarts the active chapter.
 *  - Otherwise jumps to the previous chronological chapter (or `null` if at/before chapter 0).
 */
export function getPreviousChapter(
  chapters: readonly Chapter[],
  positionMs: number
): Chapter | null {
  if (!Array.isArray(chapters) || chapters.length === 0) return null;
  const sorted = sortChaptersByStart(chapters);
  const idx = findActiveChapterIndex(sorted, positionMs);
  if (idx <= 0) {
    if (idx === 0 && positionMs - sorted[0].startMs > 3000) {
      return sorted[0];
    }
    return null;
  }
  if (positionMs - sorted[idx].startMs > 3000) {
    return sorted[idx];
  }
  return sorted[idx - 1];
}

/**
 * Finds the active timestamp marker index inside a Show Notes timestamp list for `positionMs`.
 * Returns `-1` if `positionMs` precedes the first timestamp or no valid timestamps exist.
 */
export function findActiveTimestampIndex(
  timestampsMs: readonly number[],
  positionMs: number
): number {
  if (!Array.isArray(timestampsMs) || timestampsMs.length === 0) return -1;
  if (!Number.isFinite(positionMs) || positionMs < 0) return -1;

  let activeIdx = -1;
  let bestMs = -1;
  for (let i = 0; i < timestampsMs.length; i++) {
    const ms = timestampsMs[i];
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) continue;
    if (positionMs >= ms && ms >= bestMs) {
      bestMs = ms;
      activeIdx = i;
    }
  }
  return activeIdx;
}

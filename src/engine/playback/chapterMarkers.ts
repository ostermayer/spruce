/**
 * Pure Chapter Scrubber Marker Geometry & Platform Thumb-Inset Helpers.
 * Zero React Native / Expo imports so every rule stays 100% unit-testable in Node.
 */

import { Chapter } from '../../models/types';
import { findActiveChapterIndex } from './chapterNavigation';

/** Minimum center-to-center spacing (pt/dp) between rendered chapter marks so dense shows stay legible. */
export const CHAPTER_MARKER_MIN_GAP_PX = 6;

/** Hard cap on rendered chapter marker views so pathological feeds cannot bloat the scrubber tree. */
export const CHAPTER_MARKER_MAX_COUNT = 80;

/**
 * Horizontal inset (pt/dp) from each edge of the native slider bounds to the thumb center at 0% and 100%.
 * - iOS < 26: classic UISlider default 31 pt thumb rect (`thumbRectForBounds` inset 15.5 pt).
 * - iOS 26+: Liquid Glass UISlider 38 pt capsule thumb (verified live at 19.0 pt on iOS 27.2).
 * - Android: `Widget.Material.SeekBar` `paddingStart`/`paddingEnd` (`16dip` in AOSP `styles_material.xml`).
 */
export const IOS_LIQUID_GLASS_MAJOR_VERSION = 26;
export const IOS_CLASSIC_THUMB_TRAVEL_INSET = 15.5;
export const IOS_LIQUID_GLASS_THUMB_TRAVEL_INSET = 19;
export const ANDROID_THUMB_TRAVEL_INSET = 16;
export const DEFAULT_THUMB_TRAVEL_INSET = 16;

/** Horizontal inset (pt/dp) from slider bounds to the visual track ends (`0` on iOS UISlider, `16` on Android SeekBar). */
export const IOS_TRACK_EDGE_INSET = 0;
export const ANDROID_TRACK_EDGE_INSET = ANDROID_THUMB_TRAVEL_INSET;

/** Visual track height (pt/dp) matching each platform's native slider track. */
export const IOS_LIQUID_GLASS_TRACK_HEIGHT = 6;
export const DEFAULT_TRACK_HEIGHT = 4;

export interface ChapterMarker {
  /** Start timestamp (ms) of the chapter this line marks (the earliest chapter when close marks merge). */
  startMs: number;
  /** Horizontal center x-coordinate in slider-local logical pixels, aligned with the native thumb center. */
  x: number;
}

export interface ChapterMarkerInput {
  chapters: readonly Pick<Chapter, 'startMs'>[];
  durationMs: number;
  trackWidth: number;
  thumbInset: number;
  minGapPx?: number;
  maxCount?: number;
}

function parseIosMajorVersion(platformVersion?: string | number): number {
  if (typeof platformVersion === 'number') return Math.floor(platformVersion);
  if (typeof platformVersion !== 'string') return 0;
  const parsed = parseInt(platformVersion, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Returns the native slider's horizontal thumb-center travel inset (pt/dp) for the given platform. */
export function sliderThumbTravelInset(
  platformOs: string,
  platformVersion?: string | number
): number {
  if (platformOs === 'ios') {
    return parseIosMajorVersion(platformVersion) >= IOS_LIQUID_GLASS_MAJOR_VERSION
      ? IOS_LIQUID_GLASS_THUMB_TRAVEL_INSET
      : IOS_CLASSIC_THUMB_TRAVEL_INSET;
  }
  if (platformOs === 'android') return ANDROID_THUMB_TRAVEL_INSET;
  return DEFAULT_THUMB_TRAVEL_INSET;
}

/** Returns the horizontal inset (pt/dp) of the drawn track bar inside the slider bounds. */
export function sliderTrackEdgeInset(platformOs: string): number {
  return platformOs === 'android' ? ANDROID_TRACK_EDGE_INSET : IOS_TRACK_EDGE_INSET;
}

/** Returns the visual track height (pt/dp) matching the platform's native slider track. */
export function sliderTrackHeight(
  platformOs: string,
  platformVersion?: string | number
): number {
  if (platformOs === 'ios' && parseIosMajorVersion(platformVersion) >= IOS_LIQUID_GLASS_MAJOR_VERSION) {
    return IOS_LIQUID_GLASS_TRACK_HEIGHT;
  }
  return DEFAULT_TRACK_HEIGHT;
}

/** Returns the horizontal x-coordinate of the native thumb center for `positionMs` within `durationMs`. */
export function sliderThumbCenterX(
  positionMs: number,
  durationMs: number,
  sliderWidth: number,
  thumbInset: number
): number {
  if (!Number.isFinite(sliderWidth) || sliderWidth <= 0) return 0;
  const safeInset = Number.isFinite(thumbInset) && thumbInset >= 0 ? thumbInset : 0;
  const travelWidth = sliderWidth - 2 * safeInset;
  if (travelWidth <= 0) return sliderWidth / 2;
  if (!Number.isFinite(durationMs) || durationMs <= 0 || !Number.isFinite(positionMs)) {
    return safeInset;
  }
  const fraction = Math.max(0, Math.min(1, positionMs / durationMs));
  return safeInset + fraction * travelWidth;
}

/** True when at least one chapter has a finite interior start strictly between `0` and `durationMs`. */
export function hasInteriorChapter(
  chapters: readonly Pick<Chapter, 'startMs'>[],
  durationMs: number
): boolean {
  if (!Array.isArray(chapters) || !Number.isFinite(durationMs) || durationMs <= 0) return false;
  return chapters.some(
    (ch) => typeof ch?.startMs === 'number' && Number.isFinite(ch.startMs) && ch.startMs > 0 && ch.startMs < durationMs
  );
}

function sortedInteriorStarts(
  chapters: readonly Pick<Chapter, 'startMs'>[],
  durationMs: number
): number[] {
  const starts: number[] = [];
  for (let i = 0; i < chapters.length; i += 1) {
    const startMs = chapters[i]?.startMs;
    if (typeof startMs === 'number' && Number.isFinite(startMs) && startMs > 0 && startMs < durationMs) {
      starts.push(startMs);
    }
  }
  starts.sort((a, b) => a - b);
  return starts;
}

function mergeCloseMarkers(markers: readonly ChapterMarker[], minGapPx: number): ChapterMarker[] {
  const merged: ChapterMarker[] = [];
  for (let i = 0; i < markers.length; i += 1) {
    const next = markers[i];
    const prev = merged[merged.length - 1];
    // Keep the earliest chapter of a dense cluster so every rendered line sits on a real chapter start.
    if (!prev || (minGapPx > 0 ? next.x - prev.x >= minGapPx : next.startMs > prev.startMs)) {
      merged.push(next);
    }
  }
  return merged;
}

function capMarkerCount(markers: readonly ChapterMarker[], maxCount: number): ChapterMarker[] {
  if (maxCount <= 0) return [];
  if (markers.length <= maxCount) return [...markers];
  if (maxCount === 1) return [markers[0]];
  // Sample uniformly across the episode so capped timelines keep marks from start to finish.
  const sampled: ChapterMarker[] = [];
  const lastIdx = markers.length - 1;
  for (let i = 0; i < maxCount; i += 1) {
    sampled.push(markers[Math.round((i * lastIdx) / (maxCount - 1))]);
  }
  return sampled;
}

/**
 * Maps chapter start times to horizontal marker x-offsets aligned to the native slider thumb center.
 * Skips starts <= 0, >= durationMs, and non-finite values; merges dense marks closer than `minGapPx`
 * and caps the total count at `maxCount`.
 */
export function computeChapterMarkerOffsets(input: ChapterMarkerInput): ChapterMarker[] {
  const { chapters, durationMs, trackWidth, thumbInset } = input;
  if (
    !Array.isArray(chapters) ||
    chapters.length === 0 ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    !Number.isFinite(trackWidth) ||
    trackWidth <= 0 ||
    !Number.isFinite(thumbInset) ||
    thumbInset < 0
  ) {
    return [];
  }
  const travelWidth = trackWidth - 2 * thumbInset;
  if (travelWidth <= 0) return [];
  const minGapPx =
    typeof input.minGapPx === 'number' && Number.isFinite(input.minGapPx)
      ? Math.max(0, input.minGapPx)
      : CHAPTER_MARKER_MIN_GAP_PX;
  const maxCount =
    typeof input.maxCount === 'number' && Number.isFinite(input.maxCount)
      ? Math.floor(input.maxCount)
      : CHAPTER_MARKER_MAX_COUNT;
  if (maxCount <= 0) return [];

  const raw = sortedInteriorStarts(chapters, durationMs).map((startMs) => ({
    startMs,
    x: thumbInset + (startMs / durationMs) * travelWidth,
  }));
  return capMarkerCount(mergeCloseMarkers(raw, minGapPx), maxCount);
}

function isValidChapterStart(startMs: unknown): startMs is number {
  return typeof startMs === 'number' && Number.isFinite(startMs) && startMs >= 0;
}

function hintMatchesChapterIndex(
  sortedChapters: readonly Pick<Chapter, 'startMs'>[],
  positionMs: number,
  idx: number
): boolean {
  if (idx < 0 || idx >= sortedChapters.length) return false;
  const startMs = sortedChapters[idx]?.startMs;
  if (!isValidChapterStart(startMs) || positionMs < startMs) return false;
  if (idx === sortedChapters.length - 1) return true;
  const nextStart = sortedChapters[idx + 1]?.startMs;
  // Require strict nextStart > startMs so duplicate timestamps fall through to select the latest.
  return isValidChapterStart(nextStart) && nextStart > startMs && positionMs < nextStart;
}

function binarySearchChapterIndex(
  sortedChapters: readonly Chapter[],
  positionMs: number
): number {
  let lo = 0;
  let hi = sortedChapters.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const midStart = sortedChapters[mid]?.startMs;
    if (!isValidChapterStart(midStart)) {
      return findActiveChapterIndex(sortedChapters, positionMs);
    }
    if (midStart <= positionMs) lo = mid;
    else hi = mid - 1;
  }
  const loStart = sortedChapters[lo]?.startMs;
  if (!isValidChapterStart(loStart)) {
    return findActiveChapterIndex(sortedChapters, positionMs);
  }
  return loStart <= positionMs ? lo : -1;
}

/**
 * Resolves the active chapter index in `sortedChapters` (ascending `startMs`) for `positionMs`.
 * Checks `previousIndex` (and `previousIndex + 1`) in O(1) so scrubbing inside a chapter does
 * no extra scanning, falling back to binary search only when crossing a chapter boundary.
 */
export function chapterIndexAtPosition(
  sortedChapters: readonly Chapter[],
  positionMs: number,
  previousIndex = -1
): number {
  if (!Array.isArray(sortedChapters) || sortedChapters.length === 0) return -1;
  if (!Number.isFinite(positionMs) || positionMs < 0) return -1;
  if (Number.isInteger(previousIndex)) {
    if (previousIndex === -1) {
      const firstStart = sortedChapters[0]?.startMs;
      if (isValidChapterStart(firstStart) && firstStart > 0 && positionMs < firstStart) {
        return -1;
      }
    } else if (hintMatchesChapterIndex(sortedChapters, positionMs, previousIndex)) {
      return previousIndex;
    } else if (hintMatchesChapterIndex(sortedChapters, positionMs, previousIndex + 1)) {
      return previousIndex + 1;
    }
  }
  return binarySearchChapterIndex(sortedChapters, positionMs);
}

/** Returns the trimmed non-empty chapter title at `index`, or `null` when absent or blank. */
export function chapterTitleAtIndex(
  chapters: readonly Pick<Chapter, 'title'>[],
  index: number
): string | null {
  if (!Array.isArray(chapters) || index < 0 || index >= chapters.length) return null;
  const trimmed = chapters[index]?.title?.trim();
  return trimmed ? trimmed : null;
}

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
 * The player scrubber's knob on iOS: a small round dot (Dan, 2026-12-21: "small and round like
 * Spotify's"), drawn by the native slider's `thumbSize` in the accent color in place of the
 * iOS 26+ 38 pt Liquid Glass capsule (RNCSlider draws it for every iOS version and touch state).
 * Android keeps its stock Material thumb, already a small circle: AbsSeekBar treats a touch within
 * half the thumb's width as a grab, not a seek, so a smaller drawable would turn near-misses into
 * seeks (review round 1, Astra F1).
 */
export const SCRUBBER_KNOB_SIZE = 12;

/** Gap (pt) between the resting knob's edge and the nearest chapter line left visible beside it. */
export const SCRUBBER_KNOB_MARK_CLEARANCE = 4;

/** Extra gap (pt) while dragging: the native knob moves before the chapter overlay's next render. */
export const SCRUBBER_KNOB_DRAG_CLEARANCE = 10;

/** Android `Widget.Material.SeekBar` `paddingStart`/`paddingEnd` (`16dip` in AOSP `styles_material.xml`). */
export const ANDROID_THUMB_TRAVEL_INSET = 16;

/** Chapter-line clearance (dp) around Android's stock thumb, which grows while pressed. */
export const ANDROID_THUMB_HIDE_RADIUS = 14;
export const ANDROID_SCRUB_THUMB_HIDE_RADIUS = 20;

/** iOS major version whose UISlider draws the Liquid Glass track. */
export const IOS_LIQUID_GLASS_MAJOR_VERSION = 26;

/** Visual track height (pt/dp) matching each platform's native slider track. */
export const IOS_LIQUID_GLASS_TRACK_HEIGHT = 6;
export const ANDROID_TRACK_HEIGHT = 2;
export const DEFAULT_TRACK_HEIGHT = 4;

/**
 * Android `@react-native-community/slider` (`ReactSlider.java`) defaults to `DEFAULT_TOTAL_STEPS = 128`
 * when `step` is 0, while `Slider.tsx` allocates an `options` array of `(max - min) / step + 1`
 * entries on every render. Chapterless episodes keep `step = 0` (stock 128 steps, zero extra
 * allocation). Chaptered Android episodes cap total steps at `ANDROID_SLIDER_MAX_STEPS = 512`
 * (half of iOS's built-in 1,000-entry default, keeping every visible mark cleanly separated on
 * phones and tablets while ultra-short sub-step chapters on multi-hour episodes remain reachable
 * directly from the Chapters tab).
 */
export const ANDROID_SLIDER_TARGET_STEP_MS = 1_000;
export const ANDROID_SLIDER_MIN_STEPS = 256;
export const ANDROID_SLIDER_MAX_STEPS = 512;

export interface ChapterMarker {
  /** Start timestamp (ms) of the chapter this line marks (the earliest chapter when close marks merge). */
  startMs: number;
  /** Horizontal center offset (pt/dp) from the slider start edge (left in LTR, right in RTL). */
  x: number;
}

export interface HiddenMarkerRange {
  /** Inclusive start index in the sorted markers array (`-1` when no marker is hidden). */
  startIdx: number;
  /** Inclusive end index in the sorted markers array (`-1` when no marker is hidden). */
  endIdx: number;
}

export const EMPTY_HIDDEN_MARKER_RANGE: HiddenMarkerRange = Object.freeze({
  startIdx: -1,
  endIdx: -1,
});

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

/** The `thumbSize` the player slider passes: the iOS dot, or none for Android's stock thumb. */
export function scrubberKnobSize(platformOs: string): number | undefined {
  return platformOs === 'android' ? undefined : SCRUBBER_KNOB_SIZE;
}

/**
 * Returns the horizontal inset (pt/dp) from each edge of the native slider bounds to the knob's
 * center at 0% and 100%.
 * - iOS: UISlider lays a thumb image flush with the track ends, so the dot's center travels half
 *   its width from each edge (the stock 31 pt and 38 pt thumbs measured 15.5 and 19 the same way;
 *   6 pt measured on iOS 27.2).
 * - Android: the SeekBar padding; `AbsSeekBar` centers its thumb on the padded track.
 */
export function knobTravelInset(platformOs: string): number {
  return platformOs === 'android' ? ANDROID_THUMB_TRAVEL_INSET : SCRUBBER_KNOB_SIZE / 2;
}

/** Returns the visual track height (pt/dp) matching the platform's native slider track. */
export function sliderTrackHeight(
  platformOs: string,
  platformVersion?: string | number
): number {
  if (platformOs === 'ios' && parseIosMajorVersion(platformVersion) >= IOS_LIQUID_GLASS_MAJOR_VERSION) {
    return IOS_LIQUID_GLASS_TRACK_HEIGHT;
  }
  if (platformOs === 'android') return ANDROID_TRACK_HEIGHT;
  return DEFAULT_TRACK_HEIGHT;
}

/**
 * Returns the horizontal clearance radius (pt/dp) from the knob center within which overlaid
 * chapter lines hide so no line paints on top of the knob, at rest and (wider) while dragging.
 */
export function knobHideRadius(platformOs: string, isScrubbing = false): number {
  if (platformOs === 'android') {
    return isScrubbing ? ANDROID_SCRUB_THUMB_HIDE_RADIUS : ANDROID_THUMB_HIDE_RADIUS;
  }
  const clearance = isScrubbing ? SCRUBBER_KNOB_DRAG_CLEARANCE : SCRUBBER_KNOB_MARK_CLEARANCE;
  return SCRUBBER_KNOB_SIZE / 2 + clearance;
}

/**
 * Returns the explicit `step` (ms) passed to `<Slider>`.
 * - iOS / other platforms: `0` (continuous native `UISlider`, unchanged).
 * - Android without interior chapters (`hasChapterMarks === false`): `0` (stock 128 steps, zero
 *   extra per-tick `Slider.tsx` array allocation).
 * - Android with interior chapters: targets 1,000 ms clamped to `[256, 512]` total steps so marks
 *   stay sub-dp aligned on phones and ~1 dp on tablets while keeping `Slider.tsx`'s per-render
 *   `options` array small; chapters shorter than one step on multi-hour shows stay reachable in
 *   the Chapters tab.
 */
export function sliderStepMs(
  platformOs: string,
  durationMs: number,
  hasChapterMarks = true
): number {
  if (
    platformOs !== 'android' ||
    !hasChapterMarks ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    return 0;
  }
  const desiredSteps = Math.round(durationMs / ANDROID_SLIDER_TARGET_STEP_MS);
  const clampedSteps = Math.max(
    ANDROID_SLIDER_MIN_STEPS,
    Math.min(ANDROID_SLIDER_MAX_STEPS, desiredSteps)
  );
  return durationMs / clampedSteps;
}

/** Returns the horizontal offset of the native thumb center from the slider start edge. */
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

/**
 * Converts a start-edge marker offset into a physical left-edge x coordinate for the given layout
 * direction (`left = x` in LTR; `left = trackWidth - x` in RTL). Useful for testing and geometry
 * verification alongside Yoga's logical `start` (`Edge::Start`) positioning.
 */
export function markerPhysicalCenterX(
  startOffsetX: number,
  trackWidth: number,
  isRTL: boolean
): number {
  if (!Number.isFinite(startOffsetX) || !Number.isFinite(trackWidth)) return 0;
  return isRTL ? trackWidth - startOffsetX : startOffsetX;
}

/**
 * Finds the contiguous index range `[startIdx, endIdx]` of sorted `markers` whose center `x`
 * lies within `hideRadius` of `thumbCenterX` (inclusive), or `EMPTY_HIDDEN_MARKER_RANGE`.
 * Runs in O(log N) over at most `CHAPTER_MARKER_MAX_COUNT` marks.
 */
export function findHiddenMarkerRange(
  markers: readonly ChapterMarker[],
  thumbCenterX: number,
  hideRadius: number
): HiddenMarkerRange {
  if (
    !Array.isArray(markers) ||
    markers.length === 0 ||
    !Number.isFinite(thumbCenterX) ||
    !Number.isFinite(hideRadius) ||
    hideRadius <= 0
  ) {
    return EMPTY_HIDDEN_MARKER_RANGE;
  }
  const minX = thumbCenterX - hideRadius;
  const maxX = thumbCenterX + hideRadius;

  // Lower bound: first index with markers[i].x >= minX.
  let lo = 0;
  let hi = markers.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (markers[mid].x < minX) lo = mid + 1;
    else hi = mid;
  }
  if (lo >= markers.length || markers[lo].x > maxX) {
    return EMPTY_HIDDEN_MARKER_RANGE;
  }

  // Upper bound: last index with markers[j].x <= maxX.
  let upperLo = lo;
  let upperHi = markers.length - 1;
  while (upperLo < upperHi) {
    const mid = (upperLo + upperHi + 1) >> 1;
    if (markers[mid].x <= maxX) upperLo = mid;
    else upperHi = mid - 1;
  }

  return { startIdx: lo, endIdx: upperLo };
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

/**
 * True when releasing a scrub drag needs a forced native slider resync (`sliderSyncSeq` bump).
 * Because `<Slider value>` stays frozen at `scrubStartValueMs` during a drag, if `seekToMs`
 * clamps, maps (e.g. inline YouTube pre-roll), or floors the committed position back to the
 * exact same `scrubStartValueMs` while the native thumb was released at a different position,
 * React sees `oldProps.value === newProps.value` and skips native `setValue`.
 */
export function needsScrubReleaseResync(
  scrubStartValueMs: number,
  releasedValueMs: number,
  committedPositionMs: number,
  committedDurationMs: number
): boolean {
  const clamp = (v: number) =>
    Number.isFinite(committedDurationMs) && committedDurationMs > 0
      ? Math.max(0, Math.min(Number.isFinite(v) ? v : 0, committedDurationMs))
      : 0;
  const startVal = Number.isFinite(scrubStartValueMs) ? Math.max(0, scrubStartValueMs) : 0;
  const releasedVal = Number.isFinite(releasedValueMs) ? Math.max(0, releasedValueMs) : 0;
  const committedVal = clamp(committedPositionMs);
  return releasedVal !== startVal && committedVal === startVal;
}

export interface ScrubChapterBannerState {
  episodeId: string;
  title: string | null;
}

export interface ScrubChapterChannel {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => ScrubChapterBannerState;
  publish: (episodeId: string, title: string | null) => void;
}

/**
 * Tiny episode-scoped pub/sub channel connecting `PlayerScrubberDock` to floating scrub chapter
 * previews (`ScrubChapterOverlay` and `InlineYoutubeStage`'s reserved below-video notice row)
 * without re-rendering `PlayerScreen` or the YouTube `WebView` during dragging.
 */
export function createScrubChapterChannel(): ScrubChapterChannel {
  let state: ScrubChapterBannerState = { episodeId: '', title: null };
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return state;
    },
    publish(episodeId, title) {
      if (state.episodeId === episodeId && state.title === title) return;
      state = { episodeId, title };
      listeners.forEach((listener) => listener());
    },
  };
}

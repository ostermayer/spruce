import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ANDROID_THUMB_TRAVEL_INSET,
  ANDROID_TRACK_EDGE_INSET,
  CHAPTER_MARKER_MAX_COUNT,
  CHAPTER_MARKER_MIN_GAP_PX,
  chapterIndexAtPosition,
  chapterTitleAtIndex,
  computeChapterMarkerOffsets,
  DEFAULT_THUMB_TRAVEL_INSET,
  DEFAULT_TRACK_HEIGHT,
  hasInteriorChapter,
  IOS_CLASSIC_THUMB_TRAVEL_INSET,
  IOS_LIQUID_GLASS_THUMB_TRAVEL_INSET,
  IOS_LIQUID_GLASS_TRACK_HEIGHT,
  IOS_TRACK_EDGE_INSET,
  sliderThumbCenterX,
  sliderThumbTravelInset,
  sliderTrackEdgeInset,
  sliderTrackHeight,
} from '../playback/chapterMarkers';
import { findActiveChapterIndex, sortChaptersByStart } from '../playback/chapterNavigation';
import { playbackPositionValueText } from '../utils/uiLabels';

describe('chapterMarkers: scrubber chapter line geometry', () => {
  it('maps interior chapter starts onto exact thumb-aligned x offsets', () => {
    const durationMs = 1_000_000;
    const trackWidth = 382;
    const thumbInset = IOS_LIQUID_GLASS_THUMB_TRAVEL_INSET;
    const markers = computeChapterMarkerOffsets({
      chapters: [
        { startMs: 0 },
        { startMs: 250_000 },
        { startMs: 500_000 },
        { startMs: 750_000 },
        { startMs: 1_000_000 },
      ],
      durationMs,
      trackWidth,
      thumbInset,
    });
    assert.equal(markers.length, 3, 'skips start at 0 and at duration');
    for (const marker of markers) {
      assert.equal(
        marker.x,
        sliderThumbCenterX(marker.startMs, durationMs, trackWidth, thumbInset),
        `marker at ${marker.startMs}ms aligns with thumb center`
      );
    }
    assert.equal(markers[0].x, 19 + 0.25 * (382 - 38));
    assert.equal(markers[1].x, 191);
    assert.equal(markers[2].x, 19 + 0.75 * (382 - 38));
  });

  it('skips non-finite, negative, zero, and out-of-range starts, and sorts unsorted input', () => {
    const markers = computeChapterMarkerOffsets({
      chapters: [
        { startMs: Number.NaN },
        { startMs: Number.POSITIVE_INFINITY },
        { startMs: Number.NEGATIVE_INFINITY },
        { startMs: -1_000 },
        { startMs: 0 },
        { startMs: 600_000 },
        { startMs: 200_000 },
        { startMs: 1_000_000 },
        { startMs: 1_500_000 },
      ],
      durationMs: 1_000_000,
      trackWidth: 300,
      thumbInset: 16,
    });
    assert.deepEqual(
      markers.map((m) => m.startMs),
      [200_000, 600_000]
    );
  });

  it('returns empty for invalid duration, trackWidth, thumbInset, or zero travel width', () => {
    const chapters = [{ startMs: 50_000 }];
    assert.deepEqual(computeChapterMarkerOffsets({ chapters, durationMs: 0, trackWidth: 300, thumbInset: 16 }), []);
    assert.deepEqual(computeChapterMarkerOffsets({ chapters, durationMs: Number.NaN, trackWidth: 300, thumbInset: 16 }), []);
    assert.deepEqual(computeChapterMarkerOffsets({ chapters, durationMs: 100_000, trackWidth: 0, thumbInset: 16 }), []);
    assert.deepEqual(computeChapterMarkerOffsets({ chapters, durationMs: 100_000, trackWidth: 32, thumbInset: 16 }), []);
    assert.deepEqual(computeChapterMarkerOffsets({ chapters, durationMs: 100_000, trackWidth: 300, thumbInset: -1 }), []);
    assert.deepEqual(computeChapterMarkerOffsets({ chapters: [], durationMs: 100_000, trackWidth: 300, thumbInset: 16 }), []);
  });

  it('merges lines closer than the minimum gap and keeps exact chapter starts', () => {
    const durationMs = 1_000_000;
    const trackWidth = 382;
    const thumbInset = 19;
    // travelWidth = 344 -> 1% = 3.44px (< 6px default minGapPx), 2% = 6.88px (>= 6px)
    const markers = computeChapterMarkerOffsets({
      chapters: [
        { startMs: 100_000 },
        { startMs: 105_000 }, // +1.72px -> merged
        { startMs: 110_000 }, // +3.44px -> merged
        { startMs: 120_000 }, // +6.88px -> kept
        { startMs: 120_000 }, // duplicate -> merged
      ],
      durationMs,
      trackWidth,
      thumbInset,
    });
    assert.deepEqual(
      markers.map((m) => m.startMs),
      [100_000, 120_000]
    );
    assert.ok(markers[1].x - markers[0].x >= CHAPTER_MARKER_MIN_GAP_PX);
  });

  it('caps hundreds of chapters across wide tracks at CHAPTER_MARKER_MAX_COUNT while spanning the episode', () => {
    const durationMs = 10_000_000;
    const chapters = Array.from({ length: 300 }, (_, idx) => ({
      startMs: (idx + 1) * 30_000,
    }));
    // On a 2400px track, 30s spacing is ~7.1px (> CHAPTER_MARKER_MIN_GAP_PX), so capMarkerCount
    // exercises directly without min-gap merging dropping the final mark.
    const markers = computeChapterMarkerOffsets({
      chapters,
      durationMs,
      trackWidth: 2_400,
      thumbInset: 16,
    });
    assert.equal(markers.length, CHAPTER_MARKER_MAX_COUNT);
    assert.equal(markers[0].startMs, 30_000, 'preserves earliest chapter mark');
    assert.equal(markers[markers.length - 1].startMs, 9_000_000, 'preserves latest chapter mark');
    for (let i = 1; i < markers.length; i += 1) {
      assert.ok(markers[i].x - markers[i - 1].x >= CHAPTER_MARKER_MIN_GAP_PX);
    }
    assert.equal(
      computeChapterMarkerOffsets({ chapters, durationMs, trackWidth: 2_400, thumbInset: 16, maxCount: 1 }).length,
      1
    );
    assert.equal(
      computeChapterMarkerOffsets({ chapters, durationMs, trackWidth: 2_400, thumbInset: 16, maxCount: 0 }).length,
      0
    );
  });

  it('resolves platform-specific thumb travel inset, track edge inset, and track height', () => {
    assert.equal(sliderThumbTravelInset('ios', '18.4'), IOS_CLASSIC_THUMB_TRAVEL_INSET);
    assert.equal(sliderThumbTravelInset('ios', '26.0'), IOS_LIQUID_GLASS_THUMB_TRAVEL_INSET);
    assert.equal(sliderThumbTravelInset('ios', '27.2'), IOS_LIQUID_GLASS_THUMB_TRAVEL_INSET);
    assert.equal(sliderThumbTravelInset('android', 36), ANDROID_THUMB_TRAVEL_INSET);
    assert.equal(sliderThumbTravelInset('web'), DEFAULT_THUMB_TRAVEL_INSET);

    assert.equal(sliderTrackEdgeInset('ios'), IOS_TRACK_EDGE_INSET);
    assert.equal(sliderTrackEdgeInset('android'), ANDROID_TRACK_EDGE_INSET);

    assert.equal(sliderTrackHeight('ios', '18.4'), DEFAULT_TRACK_HEIGHT);
    assert.equal(sliderTrackHeight('ios', '27.2'), IOS_LIQUID_GLASS_TRACK_HEIGHT);
    assert.equal(sliderTrackHeight('android', 36), DEFAULT_TRACK_HEIGHT);
  });

  it('detects whether an episode has any interior chapter markers', () => {
    assert.equal(hasInteriorChapter([], 100_000), false);
    assert.equal(hasInteriorChapter([{ startMs: 0 }, { startMs: 100_000 }], 100_000), false);
    assert.equal(hasInteriorChapter([{ startMs: 0 }, { startMs: 50_000 }], 100_000), true);
    assert.equal(hasInteriorChapter([{ startMs: 50_000 }], 0), false);
  });

  it('formats playbackPositionValueText with active chapter title when present', () => {
    assert.equal(
      playbackPositionValueText(1_390_000, 9_501_000, 'Sponsor: Zocdoc'),
      '23 minutes 10 seconds of 2 hours 38 minutes 21 seconds, Sponsor: Zocdoc'
    );
    assert.equal(
      playbackPositionValueText(1_390_000, 9_501_000),
      '23 minutes 10 seconds of 2 hours 38 minutes 21 seconds'
    );
    assert.equal(
      playbackPositionValueText(1_390_000, 9_501_000, ''),
      '23 minutes 10 seconds of 2 hours 38 minutes 21 seconds'
    );
  });

  it('keeps ChapterScrubberMarks decorative, memoized without positionMs, and under the native thumb in player.tsx', () => {
    const root = path.resolve(__dirname, '../../..');
    const marksSrc = fs.readFileSync(path.join(root, 'src/components/ChapterScrubberMarks.tsx'), 'utf8');
    const playerSrc = fs.readFileSync(path.join(root, 'src/app/player.tsx'), 'utf8');

    assert.match(marksSrc, /export const ChapterScrubberMarks = React\.memo\(/);
    assert.match(marksSrc, /pointerEvents="none"/);
    assert.match(marksSrc, /accessibilityElementsHidden/);
    assert.match(marksSrc, /importantForAccessibility="no-hide-descendants"/);
    assert.doesNotMatch(marksSrc, /positionMs/);

    // PlayerScrubberDock passes the exact Chapters tab list (`sortedChapters`) without re-rendering PlayerScreen on ticks.
    assert.match(playerSrc, /<PlayerScrubberDock[\s\S]{0,160}chapters=\{sortedChapters\}/);
    // ChapterScrubberMarks renders before Slider so the native thumb always paints on top.
    const marksIdx = playerSrc.indexOf('<ChapterScrubberMarks');
    const sliderIdx = playerSrc.indexOf('<Slider', marksIdx);
    assert.ok(marksIdx > 0 && sliderIdx > marksIdx, 'chapter lines render underneath the native Slider thumb');
    // Accessibility value text includes activeChapterTitle.
    assert.match(playerSrc, /playbackPositionValueText\(displayPosMs, knownDurationMs, activeChapterTitle\)/);

    // Scrub chapter title floats above the scrubber while scrubbing (zero layout shift, never
    // overlaps timestamps or the expanded thumb), truncates to one line, updates only on chapter
    // boundaries, and resets when drag ends.
    assert.match(playerSrc, /const ScrubChapterLabel = React\.memo\(/);
    assert.match(playerSrc, /pointerEvents="none" style=\{styles\.scrubChapterPillWrap\}/);
    assert.match(playerSrc, /numberOfLines=\{1\}\s+ellipsizeMode="tail"/);
    assert.match(playerSrc, /scrubChapterPillWrap:\s*\{[\s\S]*?position:\s*'absolute',[\s\S]*?bottom:\s*'100%',/);
    assert.match(playerSrc, /timeText:\s*\{[\s\S]*?flexShrink:\s*0,/);
    assert.match(
      playerSrc,
      /const next = chapterIndexAtPosition\(chapters, val, prev\);\s*return next === prev \? prev : next;/
    );
    assert.match(playerSrc, /onSlidingComplete=\{[\s\S]*?setIsScrubbing\(false\);\s*setScrubChapterIdx\(-1\);/);
  });

  it('resolves scrub chapter index and title identically to findActiveChapterIndex across boundaries and edge cases', () => {
    const ch = (id: string, startMs: number, title: string) => ({ id, startMs, title });
    const cases = [
      // Standard sorted chapters starting at 0
      sortChaptersByStart([
        ch('c1', 0, 'Intro'),
        ch('c2', 60_000, 'Main Topic'),
        ch('c3', 180_000, '  Sponsor: Zocdoc  '),
        ch('c4', 240_000, '   '),
      ]),
      // First chapter starts after 0
      sortChaptersByStart([
        ch('d1', 45_000, 'Delayed Intro'),
        ch('d2', 120_000, 'Part Two'),
      ]),
      // Duplicate timestamps (latest duplicate wins)
      sortChaptersByStart([
        ch('z1', 0, 'Zero A'),
        ch('z2', 0, 'Zero B'),
        ch('p1', 50_000, 'Dup A'),
        ch('p2', 50_000, 'Dup B'),
        ch('e1', 100_000, 'End'),
      ]),
      // Malformed negative / NaN starts mixed with valid starts
      sortChaptersByStart([
        ch('m1', -1_000, 'Negative'),
        ch('m2', 0, 'Start'),
        ch('m3', Number.NaN, 'Bad'),
        ch('m4', 0, 'Start 2'),
        ch('m5', 90_000, 'Later'),
      ]),
      // Single chapter
      [ch('o1', 0, 'Only Chapter')],
      // Empty chapters (episodes without chapters)
      [],
    ];

    const positions = [
      Number.NaN,
      -5_000,
      0,
      1,
      44_999,
      45_000,
      49_999,
      50_000,
      59_999,
      60_000,
      89_999,
      90_000,
      100_000,
      119_999,
      120_000,
      179_999,
      180_000,
      239_999,
      240_000,
      500_000,
    ];

    for (const chapters of cases) {
      for (const pos of positions) {
        const expected = findActiveChapterIndex(chapters, pos);
        assert.equal(chapterIndexAtPosition(chapters, pos), expected);
        for (let prev = -1; prev <= chapters.length; prev += 1) {
          assert.equal(
            chapterIndexAtPosition(chapters, pos, prev),
            expected,
            `pos=${pos} prev=${prev} len=${chapters.length}`
          );
        }
      }
    }

    // Simulated continuous drag: title updates only when crossing chapter boundaries, trims whitespace,
    // and returns null for blank titles or episodes without chapters.
    const sorted = cases[0];
    const dragSamples = [10_000, 30_000, 59_999, 60_000, 90_000, 179_999, 180_000, 200_000, 240_000, 120_000, 5_000];
    let prevIdx = -1;
    let boundaryChanges = 0;
    const seenTitles: (string | null)[] = [];
    for (const ms of dragSamples) {
      const nextIdx = chapterIndexAtPosition(sorted, ms, prevIdx);
      if (nextIdx !== prevIdx) {
        boundaryChanges += 1;
        prevIdx = nextIdx;
        seenTitles.push(chapterTitleAtIndex(sorted, nextIdx));
      }
    }
    assert.equal(boundaryChanges, 6);
    assert.deepEqual(seenTitles, [
      'Intro',
      'Main Topic',
      'Sponsor: Zocdoc',
      null,
      'Main Topic',
      'Intro',
    ]);
    assert.equal(chapterTitleAtIndex([], 0), null);
    assert.equal(chapterTitleAtIndex(sorted, -1), null);
    assert.equal(chapterTitleAtIndex(sorted, 99), null);
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ANDROID_SCRUB_THUMB_HIDE_RADIUS,
  ANDROID_SLIDER_MAX_STEPS,
  ANDROID_SLIDER_MIN_STEPS,
  ANDROID_SLIDER_TARGET_STEP_MS,
  ANDROID_THUMB_HIDE_RADIUS,
  ANDROID_THUMB_TRAVEL_INSET,
  ANDROID_TRACK_HEIGHT,
  CHAPTER_MARKER_MAX_COUNT,
  CHAPTER_MARKER_MIN_GAP_PX,
  chapterIndexAtPosition,
  chapterTitleAtIndex,
  computeChapterMarkerOffsets,
  createScrubChapterChannel,
  DEFAULT_THUMB_HIDE_RADIUS,
  DEFAULT_THUMB_TRAVEL_INSET,
  DEFAULT_TRACK_HEIGHT,
  EMPTY_HIDDEN_MARKER_RANGE,
  findHiddenMarkerRange,
  hasInteriorChapter,
  IOS_CLASSIC_THUMB_HIDE_RADIUS,
  IOS_CLASSIC_THUMB_TRAVEL_INSET,
  IOS_LIQUID_GLASS_SCRUB_THUMB_HIDE_RADIUS,
  IOS_LIQUID_GLASS_THUMB_HIDE_RADIUS,
  IOS_LIQUID_GLASS_THUMB_TRAVEL_INSET,
  IOS_LIQUID_GLASS_TRACK_HEIGHT,
  markerPhysicalCenterX,
  needsScrubReleaseResync,
  sliderStepMs,
  sliderThumbCenterX,
  sliderThumbHideRadius,
  sliderThumbTravelInset,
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

  it('resolves platform-specific thumb travel inset, track height, and thumb hide radius', () => {
    assert.equal(sliderThumbTravelInset('ios', '18.4'), IOS_CLASSIC_THUMB_TRAVEL_INSET);
    assert.equal(sliderThumbTravelInset('ios', '26.0'), IOS_LIQUID_GLASS_THUMB_TRAVEL_INSET);
    assert.equal(sliderThumbTravelInset('ios', '27.2'), IOS_LIQUID_GLASS_THUMB_TRAVEL_INSET);
    assert.equal(sliderThumbTravelInset('android', 36), ANDROID_THUMB_TRAVEL_INSET);
    assert.equal(sliderThumbTravelInset('web'), DEFAULT_THUMB_TRAVEL_INSET);

    assert.equal(sliderTrackHeight('ios', '18.4'), DEFAULT_TRACK_HEIGHT);
    assert.equal(sliderTrackHeight('ios', '27.2'), IOS_LIQUID_GLASS_TRACK_HEIGHT);
    assert.equal(sliderTrackHeight('android', 36), ANDROID_TRACK_HEIGHT);
    assert.equal(sliderTrackHeight('web'), DEFAULT_TRACK_HEIGHT);

    assert.equal(sliderThumbHideRadius('ios', '18.4', false), IOS_CLASSIC_THUMB_HIDE_RADIUS);
    assert.equal(sliderThumbHideRadius('ios', '18.4', true), IOS_CLASSIC_THUMB_HIDE_RADIUS);
    assert.equal(sliderThumbHideRadius('ios', '27.2', false), IOS_LIQUID_GLASS_THUMB_HIDE_RADIUS);
    assert.equal(sliderThumbHideRadius('ios', '27.2', true), IOS_LIQUID_GLASS_SCRUB_THUMB_HIDE_RADIUS);
    assert.equal(sliderThumbHideRadius('android', 36, false), ANDROID_THUMB_HIDE_RADIUS);
    assert.equal(sliderThumbHideRadius('android', 36, true), ANDROID_SCRUB_THUMB_HIDE_RADIUS);
    assert.equal(sliderThumbHideRadius('web'), DEFAULT_THUMB_HIDE_RADIUS);
  });

  it('hides exactly the markers within the thumb hide radius in O(log N)', () => {
    const markers = [
      { startMs: 10_000, x: 40 },
      { startMs: 20_000, x: 90 },
      { startMs: 30_000, x: 100 },
      { startMs: 40_000, x: 110 },
      { startMs: 50_000, x: 123 },
      { startMs: 60_000, x: 124 },
      { startMs: 70_000, x: 250 },
    ];

    assert.deepEqual(findHiddenMarkerRange([], 100, 23), EMPTY_HIDDEN_MARKER_RANGE);
    assert.deepEqual(findHiddenMarkerRange(markers, Number.NaN, 23), EMPTY_HIDDEN_MARKER_RANGE);
    assert.deepEqual(findHiddenMarkerRange(markers, 100, 0), EMPTY_HIDDEN_MARKER_RANGE);
    // Thumb far from any mark.
    assert.deepEqual(findHiddenMarkerRange(markers, 180, 23), EMPTY_HIDDEN_MARKER_RANGE);
    // Thumb at 100 with radius 23 covers [77, 123] -> indices 1..4 (inclusive boundary at 123, excludes 124).
    assert.deepEqual(findHiddenMarkerRange(markers, 100, 23), { startIdx: 1, endIdx: 4 });
    // Wider scrub radius 32 covers [68, 132] -> indices 1..5 (now includes 124 too).
    assert.deepEqual(findHiddenMarkerRange(markers, 100, 32), { startIdx: 1, endIdx: 5 });
    // Thumb at start edge (19) with radius 23 covers [0, 42] -> index 0.
    assert.deepEqual(findHiddenMarkerRange(markers, 19, 23), { startIdx: 0, endIdx: 0 });
    // Thumb near last mark (260) with radius 23 covers [237, 283] -> index 6.
    assert.deepEqual(findHiddenMarkerRange(markers, 260, 23), { startIdx: 6, endIdx: 6 });
  });

  it('computes bounded Android slider steps only for chaptered shows while leaving iOS continuous', () => {
    // iOS, non-Android, invalid durations, and chapterless Android episodes stay at step = 0
    // (zero extra Slider.tsx options-array allocation on chapterless playback ticks).
    assert.equal(sliderStepMs('ios', 3_600_000, true), 0);
    assert.equal(sliderStepMs('ios', 10_800_000, true), 0);
    assert.equal(sliderStepMs('web', 3_600_000, true), 0);
    assert.equal(sliderStepMs('android', 0, true), 0);
    assert.equal(sliderStepMs('android', Number.NaN, true), 0);
    assert.equal(sliderStepMs('android', 3_600_000, false), 0);
    assert.equal(sliderStepMs('android', 10_800_000, false), 0);

    // Short chaptered Android episode (60s): clamped up to ANDROID_SLIDER_MIN_STEPS (256).
    const shortStep = sliderStepMs('android', 60_000, true);
    assert.equal(Math.round(60_000 / shortStep), ANDROID_SLIDER_MIN_STEPS);

    // 5-minute chaptered Android episode (300s): exact 1,000 ms steps (within [256, 512]).
    assert.equal(sliderStepMs('android', 300_000, true), ANDROID_SLIDER_TARGET_STEP_MS);

    // Long chaptered Android episodes (1h, 3h, 12h): bounded at ANDROID_SLIDER_MAX_STEPS (512)
    // so Slider.tsx's per-render options array stays small (half of iOS's 1,000-entry default).
    for (const dur of [3_600_000, 10_800_000, 43_200_000]) {
      const step = sliderStepMs('android', dur, true);
      const totalSteps = Math.ceil(dur / step);
      assert.ok(totalSteps >= ANDROID_SLIDER_MIN_STEPS && totalSteps <= ANDROID_SLIDER_MAX_STEPS + 1);
    }

    // Verify 1h show with 10s chapter (48:00..48:10) and 3h show with 80s sponsor (510s..590s on a
    // 900 dp tablet) remain selectable with Android SeekBar math.
    const simulateAndroidReachable = (
      durationMs: number,
      chapters: { id: string; startMs: number; title: string }[],
      targetIdx: number,
      trackWidthDp: number,
      maxLineErrorDp: number
    ) => {
      const step = sliderStepMs('android', durationMs, true);
      const totalSteps = Math.ceil(durationMs / step);
      const targetStart = chapters[targetIdx].startMs;
      let hitChapter = false;
      let minLineErrorDp = Number.POSITIVE_INFINITY;
      for (let progress = 0; progress <= totalSteps; progress += 1) {
        const realMs = progress === totalSteps ? durationMs : progress * step;
        if (chapterIndexAtPosition(chapters, realMs) === targetIdx) {
          hitChapter = true;
          const thumbX = sliderThumbCenterX(realMs, durationMs, trackWidthDp, ANDROID_THUMB_TRAVEL_INSET);
          const lineX = sliderThumbCenterX(targetStart, durationMs, trackWidthDp, ANDROID_THUMB_TRAVEL_INSET);
          minLineErrorDp = Math.min(minLineErrorDp, Math.abs(thumbX - lineX));
        }
      }
      assert.equal(hitChapter, true, `chapter ${chapters[targetIdx].title} must be reachable`);
      assert.ok(
        minLineErrorDp < maxLineErrorDp,
        `thumb should land within ${maxLineErrorDp} dp of line, got ${minLineErrorDp}`
      );
    };

    simulateAndroidReachable(
      3_600_000,
      [
        { id: '1', startMs: 0, title: 'Intro' },
        { id: '2', startMs: 2_880_000, title: 'Short Chapter' },
        { id: '3', startMs: 2_890_000, title: 'Next Chapter' },
      ],
      1,
      352,
      1
    );

    simulateAndroidReachable(
      10_800_000,
      [
        { id: '1', startMs: 0, title: 'Intro' },
        { id: '2', startMs: 510_000, title: 'Sponsor: Zocdoc' },
        { id: '3', startMs: 590_000, title: 'Main Topic' },
      ],
      1,
      900,
      1.5
    );
  });

  it('detects when a scrub release needs a native slider resync (Carbon F1)', () => {
    // Inline YouTube pre-roll clamp: started at 60s, dragged to 15s, seekToMs clamped back to 60s.
    assert.equal(needsScrubReleaseResync(60_000, 15_000, 60_000, 1_200_000), true);
    // Inline YouTube sub-second floor: started at 60s, dragged to 60.9s, floored back to 60s.
    assert.equal(needsScrubReleaseResync(60_000, 60_900, 60_000, 1_200_000), true);
    // Dragged from 0 to 15s and clamped back to 0.
    assert.equal(needsScrubReleaseResync(0, 15_000, 0, 1_200_000), true);
    // Normal seek where committed position changed: React sends setValue normally, no remount needed.
    assert.equal(needsScrubReleaseResync(60_000, 300_000, 300_000, 1_200_000), false);
    // Tap without moving the thumb: native thumb is already at start, no remount needed.
    assert.equal(needsScrubReleaseResync(60_000, 60_000, 60_000, 1_200_000), false);
    // Post-seek position exceeds duration and clamps onto start value.
    assert.equal(needsScrubReleaseResync(1_000_000, 1_150_000, 1_150_000, 1_000_000), true);
  });

  it('publishes and deduplicates episode-scoped scrub chapter titles via createScrubChapterChannel', () => {
    const channel = createScrubChapterChannel();
    let calls = 0;
    const unsub = channel.subscribe(() => {
      calls += 1;
    });
    assert.deepEqual(channel.getSnapshot(), { episodeId: '', title: null });

    channel.publish('ep1', 'Intro');
    assert.equal(calls, 1);
    assert.deepEqual(channel.getSnapshot(), { episodeId: 'ep1', title: 'Intro' });

    // Identical publish is a no-op (no duplicate renders).
    channel.publish('ep1', 'Intro');
    assert.equal(calls, 1);

    channel.publish('ep1', 'Main Topic');
    assert.equal(calls, 2);
    assert.deepEqual(channel.getSnapshot(), { episodeId: 'ep1', title: 'Main Topic' });

    unsub();
    channel.publish('ep2', null);
    assert.equal(calls, 2);
    assert.deepEqual(channel.getSnapshot(), { episodeId: 'ep2', title: null });
  });

  it('mirrors physical x coordinates cleanly in RTL while keeping start-edge hide distance invariant', () => {
    const durationMs = 1_000_000;
    const trackWidth = 382;
    const thumbInset = IOS_LIQUID_GLASS_THUMB_TRAVEL_INSET;
    const markers = computeChapterMarkerOffsets({
      chapters: [{ startMs: 0 }, { startMs: 200_000 }, { startMs: 750_000 }],
      durationMs,
      trackWidth,
      thumbInset,
    });
    // Start-edge coordinate equals physical x in LTR and mirrors around trackWidth in RTL.
    assert.equal(markerPhysicalCenterX(markers[0].x, trackWidth, false), markers[0].x);
    assert.equal(markerPhysicalCenterX(markers[0].x, trackWidth, true), trackWidth - markers[0].x);
    assert.ok(
      markerPhysicalCenterX(markers[0].x, trackWidth, true) >
        markerPhysicalCenterX(markers[1].x, trackWidth, true),
      'earlier chapters sit further right in RTL'
    );
    // Distance between thumb and marker is identical in physical LTR and physical RTL.
    const thumbStart = sliderThumbCenterX(210_000, durationMs, trackWidth, thumbInset);
    const distLTR = Math.abs(
      markerPhysicalCenterX(markers[0].x, trackWidth, false) -
        markerPhysicalCenterX(thumbStart, trackWidth, false)
    );
    const distRTL = Math.abs(
      markerPhysicalCenterX(markers[0].x, trackWidth, true) -
        markerPhysicalCenterX(thumbStart, trackWidth, true)
    );
    assert.ok(Math.abs(distLTR - distRTL) < 1e-9);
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

  it('keeps native slider track, RTL logical start positioning, distinct sibling keys, drag value freeze, inline YouTube scrub preview, accessible-hidden pill, and boundary-only tick work', () => {
    const root = path.resolve(__dirname, '../../..');
    const marksSrc = fs.readFileSync(path.join(root, 'src/components/ChapterScrubberMarks.tsx'), 'utf8');
    const inlineYtSrc = fs.readFileSync(path.join(root, 'src/components/InlineYoutubeStage.tsx'), 'utf8');
    const playerSrc = fs.readFileSync(path.join(root, 'src/app/player.tsx'), 'utf8');

    assert.match(marksSrc, /export const ChapterScrubberMarks = React\.memo\(/);
    assert.match(marksSrc, /pointerEvents="none"/);
    assert.match(marksSrc, /accessibilityElementsHidden/);
    assert.match(marksSrc, /importantForAccessibility="no-hide-descendants"/);
    assert.match(marksSrc, /start:\s*marker\.x - MARK_CUTOUT_WIDTH \/ 2/);
    assert.doesNotMatch(marksSrc, /\bleft:\s*marker\.x/);
    assert.doesNotMatch(marksSrc, /positionMs/);

    // Native track stays intact (no JS replacement track overlay or transparent track tints).
    assert.doesNotMatch(playerSrc, /ScrubberTrackOverlay/);
    assert.doesNotMatch(playerSrc, /minimumTrackTintColor=\{[^}]*transparent/);
    assert.doesNotMatch(playerSrc, /maximumTrackTintColor=\{[^}]*transparent/);

    // PlayerScrubberDock receives sortedChapters and PlayerScreen's boundary-only activeChapterTitle.
    assert.match(playerSrc, /<PlayerScrubberDock[\s\S]{0,220}chapters=\{sortedChapters\}[\s\S]{0,120}activeChapterTitle=\{activeChapterTitle\}/);
    // Slider and ChapterScrubberMarks use DISTINCT prefixed keys (no duplicate sibling keys!),
    // Slider passes explicit step only when marked, freezes value during drag for Android release
    // consistency, and ChapterScrubberMarks renders AFTER Slider with thumb-hide range props.
    const dockStart = playerSrc.indexOf('const PlayerScrubberDock = React.memo(');
    const dockEnd = playerSrc.indexOf('const SleepTimerUtilityButton = React.memo(', dockStart);
    const dockSrc = playerSrc.slice(dockStart, dockEnd);
    const sliderIdx = dockSrc.indexOf('<Slider');
    const marksIdx = dockSrc.indexOf('<ChapterScrubberMarks');
    assert.ok(sliderIdx > 0 && marksIdx > sliderIdx, 'chapter lines render over the native Slider track');
    assert.match(dockSrc, /<Slider[\s\S]{0,120}key=\{`slider:\$\{episodeId\}:\$\{sliderSyncSeq\}`\}/);
    assert.match(dockSrc, /<Slider[\s\S]{0,260}step=\{sliderStep\}/);
    assert.match(dockSrc, /<Slider[\s\S]{0,300}value=\{sliderValueMs\}/);
    assert.match(dockSrc, /<ChapterScrubberMarks[\s\S]{0,120}key=\{`marks:\$\{episodeId\}`\}/);
    assert.match(dockSrc, /hiddenStartIdx=\{hiddenRange\.startIdx\}/);
    assert.match(dockSrc, /hiddenEndIdx=\{hiddenRange\.endIdx\}/);
    // Duration, Android step, and native Slider `value` freeze during a drag so Android's
    // `setMaxValue`/`setStep` cannot snap the thumb back on mid-drag updates, and release
    // resyncs the native thumb whenever seekToMs lands back on `scrubStartValueMs`.
    assert.match(dockSrc, /setScrubStartValueMs\(/);
    assert.match(dockSrc, /setScrubDurationMs\(knownDurationMs\)/);
    assert.match(dockSrc, /setScrubStepMs\(liveSliderStep\)/);
    assert.match(dockSrc, /const sliderStep = isScrubbing \? scrubStepMs : liveSliderStep;/);
    assert.match(dockSrc, /needsScrubReleaseResync\(dragStartMs, val, postSeekPosMs, knownDurationMs\)/);
    assert.match(dockSrc, /setSliderSyncSeq\(\(seq\) => seq \+ 1\)/);
    assert.match(dockSrc, /const sliderDurationMs =\s*isScrubbing && scrubDurationMs > 0 \? scrubDurationMs : knownDurationMs;/);
    assert.match(dockSrc, /const sliderValueMs = sliderHasDuration[\s\S]{0,90}isScrubbing \? scrubStartValueMs : livePosMs/);
    assert.match(dockSrc, /sliderStepMs\(Platform\.OS, sliderDurationMs, hasChapterMarks\)/);
    // Non-scrubbing ticks reuse activeChapterTitle without calling chapterIndexAtPosition in render.
    assert.match(dockSrc, /const spokenChapterTitle = isScrubbing \? scrubChapterTitle : activeChapterTitle;/);
    assert.match(dockSrc, /playbackPositionValueText\(\s*displayPosMs,\s*sliderDurationMs,\s*spokenChapterTitle \?\? undefined\s*\)/);

    // Inline YouTube previews the scrubbed chapter title inside its reserved below-video notice row
    // without covering the WebView or duplicating accessibility announcements.
    assert.match(playerSrc, /<InlineYoutubeStage[\s\S]{0,280}episodeId=\{episode\.id\}[\s\S]{0,80}scrubChapterChannel=\{scrubChapterChannel\}/);
    assert.match(inlineYtSrc, /const InlineYoutubeNoticeRow = React\.memo\(/);
    assert.match(inlineYtSrc, /accessibilityElementsHidden\s+importantForAccessibility="no-hide-descendants"/);

    // Scrub chapter pill lives in stageArea's bottom stack (above errorBar, VideoSyncNudgeBar, and
    // Smart Skip Undo pill), uses useSyncExternalStore (zero PlayerScreen re-renders), truncates to
    // one line, and is hidden from assistive technology.
    assert.match(playerSrc, /const ScrubChapterOverlay = React\.memo\(/);
    assert.match(playerSrc, /useSyncExternalStore\(channel\.subscribe/);
    assert.match(
      playerSrc,
      /const ScrubChapterOverlay[\s\S]{0,600}pointerEvents="none"\s+accessibilityElementsHidden\s+importantForAccessibility="no-hide-descendants"/
    );
    assert.match(playerSrc, /numberOfLines=\{1\}\s+ellipsizeMode="tail"/);
    assert.match(playerSrc, /stageBottomFloatingStack[\s\S]{0,240}<ScrubChapterOverlay/);
    // Large font scaling: timeRow protects timestamps while letting center status truncate cleanly.
    assert.match(playerSrc, /timeText:\s*\{[\s\S]*?flexShrink:\s*0,/);
    assert.match(playerSrc, /centerStatusText:\s*\{[\s\S]*?flexShrink:\s*1,/);
    assert.match(playerSrc, /trimPulseBadge:\s*\{[\s\S]*?flexShrink:\s*1,/);
    assert.match(
      dockSrc,
      /const next = chapterIndexAtPosition\(chapters, val, prev\);\s*return next === prev \? prev : next;/
    );
    assert.match(dockSrc, /onSlidingComplete=\{[\s\S]*?seekToMs\(targetMs\)[\s\S]{0,360}setIsScrubbing\(false\);\s*setScrubDurationMs\(0\);\s*setScrubStartValueMs\(0\);\s*setScrubStepMs\(0\);\s*setScrubChapterIdx\(-1\);/);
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

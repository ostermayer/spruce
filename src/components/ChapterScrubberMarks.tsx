import React, { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import { Chapter } from '../models/types';
import { computeChapterMarkerOffsets } from '../engine/playback/chapterMarkers';

/** Width (pt/dp) of the dark casing that cuts cleanly through bright played-track accents. */
const MARK_CUTOUT_WIDTH = 3;
/** Width (pt/dp) of the crisp inner hairline visible on both unplayed and played track segments. */
const MARK_LINE_WIDTH = 1.5;
/** Vertical overhang (pt/dp) above and below the track so marks read clearly without exceeding the thumb. */
const MARK_VERTICAL_OVERHANG = 2;
/** Default hairline ink when callers omit `lineColor`. */
const DEFAULT_MARK_LINE_COLOR = 'rgba(245, 245, 247, 0.78)';

export interface ChapterScrubberMarksProps {
  chapters: readonly Chapter[];
  durationMs: number;
  trackWidth: number;
  thumbInset: number;
  trackHeight: number;
  cutoutColor: string;
  lineColor?: string;
}

/**
 * Decorative vertical chapter lines layered over the drawn scrubber track and beneath the native
 * slider thumb. Memoized solely on chapters, duration, and layout geometry (never playback position)
 * so playback ticks and dragging trigger zero re-renders here.
 */
export const ChapterScrubberMarks = React.memo(function ChapterScrubberMarks({
  chapters,
  durationMs,
  trackWidth,
  thumbInset,
  trackHeight,
  cutoutColor,
  lineColor = DEFAULT_MARK_LINE_COLOR,
}: ChapterScrubberMarksProps) {
  const markers = useMemo(
    () =>
      computeChapterMarkerOffsets({
        chapters,
        durationMs,
        trackWidth,
        thumbInset,
      }),
    [chapters, durationMs, trackWidth, thumbInset]
  );

  if (markers.length === 0) return null;

  const lineHeight = trackHeight + MARK_VERTICAL_OVERHANG * 2;

  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.layer}
    >
      {markers.map((marker) => (
        <View
          key={marker.startMs}
          style={[
            styles.markSlot,
            {
              left: marker.x - MARK_CUTOUT_WIDTH / 2,
              width: MARK_CUTOUT_WIDTH,
              height: lineHeight,
            },
          ]}
        >
          <View
            style={[
              styles.cutout,
              {
                width: MARK_CUTOUT_WIDTH,
                height: trackHeight,
                backgroundColor: cutoutColor,
              },
            ]}
          />
          <View
            style={[
              styles.line,
              {
                width: MARK_LINE_WIDTH,
                height: lineHeight,
                backgroundColor: lineColor,
              },
            ]}
          />
        </View>
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  layer: {
    ...StyleSheet.absoluteFill,
    justifyContent: 'center',
  },
  markSlot: {
    position: 'absolute',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cutout: {
    position: 'absolute',
  },
  line: {
    borderRadius: MARK_LINE_WIDTH / 2,
  },
});

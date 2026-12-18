import React from 'react';
import { StyleSheet, View } from 'react-native';
import { ChapterMarker } from '../engine/playback/chapterMarkers';

/** Width (pt/dp) of the cutout casing that breaks through played and unplayed track segments. */
const MARK_CUTOUT_WIDTH = 3;
/** Width (pt/dp) of the crisp inner hairline visible on both unplayed and played track segments. */
const MARK_LINE_WIDTH = 1.5;
/** Vertical overhang (pt/dp) above and below the track so marks read clearly without exceeding the thumb. */
const MARK_VERTICAL_OVERHANG = 2;
/** Default hairline ink when callers omit `lineColor`. */
const DEFAULT_MARK_LINE_COLOR = 'rgba(245, 245, 247, 0.78)';

export interface ChapterScrubberMarksProps {
  /** Pre-computed chapter mark offsets from the slider start edge (memoized on chapters/duration/width). */
  markers: readonly ChapterMarker[];
  trackHeight: number;
  cutoutColor: string;
  lineColor?: string;
  /** Inclusive marker index range hidden beneath the native thumb (`-1` when none). */
  hiddenStartIdx?: number;
  hiddenEndIdx?: number;
}

/**
 * Decorative vertical chapter lines layered over the native slider track. Marks within the native
 * thumb's clearance radius are hidden (`opacity: 0`) via primitive range props (`hiddenStartIdx`,
 * `hiddenEndIdx`), so playback ticks trigger zero re-renders unless a mark enters or leaves the
 * thumb zone. Uses logical `start` (`Edge::Start`) so lines mirror in RTL in lockstep with native
 * `UISlider` and Android `ReactSlider` without double-mirroring.
 */
export const ChapterScrubberMarks = React.memo(function ChapterScrubberMarks({
  markers,
  trackHeight,
  cutoutColor,
  lineColor = DEFAULT_MARK_LINE_COLOR,
  hiddenStartIdx = -1,
  hiddenEndIdx = -1,
}: ChapterScrubberMarksProps) {
  if (markers.length === 0) return null;

  const lineHeight = trackHeight + MARK_VERTICAL_OVERHANG * 2;

  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.layer}
    >
      {markers.map((marker, idx) => {
        const isHidden =
          hiddenStartIdx >= 0 && idx >= hiddenStartIdx && idx <= hiddenEndIdx;
        return (
          <View
            key={marker.startMs}
            style={[
              styles.markSlot,
              {
                start: marker.x - MARK_CUTOUT_WIDTH / 2,
                width: MARK_CUTOUT_WIDTH,
                height: lineHeight,
                opacity: isHidden ? 0 : 1,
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
        );
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  layer: {
    ...StyleSheet.absoluteFill,
    justifyContent: 'center',
    zIndex: 2,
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

import React from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import {
  type CorrelatedBookmark,
  formatTimestampSec,
  type NoteTranscriptSegment,
} from '../../engine/notes/notesService';
import type { PineTheme } from '../../theme/theme';
import { Text } from '../ScaledText';

export interface IndexedTranscriptSegment {
  seg: NoteTranscriptSegment;
  /** Its place in the whole transcript, also while a search shows only some lines. */
  index: number;
}

interface RowCallbacks {
  theme: PineTheme;
  onSegmentLayout: (index: number, seg: NoteTranscriptSegment, y: number) => void;
  onPlayAtSec: (startSec: number) => void;
}

/** One array for every line without a bookmark, so its row stays memoized. */
const NO_BOOKMARKS: CorrelatedBookmark[] = [];
/** A jump target marks its line for at least this long, however short the line is. */
const TARGET_LINE_MIN_SEC = 6;

const isTargetLine = (seg: NoteTranscriptSegment, sec: number | null): boolean =>
  sec !== null &&
  sec >= seg.startSec &&
  sec <= Math.max(seg.endSec, seg.startSec + TARGET_LINE_MIN_SEC);

function rowColors(theme: PineTheme, isActive: boolean, isTarget: boolean, hasBookmark: boolean) {
  const { colors } = theme;
  if (isActive) return { backgroundColor: colors.surfaceHighlight, borderLeftColor: colors.accent };
  return {
    backgroundColor: isTarget
      ? colors.accentSubtle
      : hasBookmark
        ? 'rgba(240, 178, 58, 0.09)'
        : 'transparent',
    borderLeftColor: hasBookmark ? colors.starred : isTarget ? colors.accent : 'transparent',
  };
}

const SegmentRow = React.memo(function SegmentRow({
  seg,
  index,
  bookmarks,
  isActive,
  isTarget,
  theme,
  onSegmentLayout,
  onPlayAtSec,
}: RowCallbacks &
  IndexedTranscriptSegment & {
    bookmarks: CorrelatedBookmark[];
    isActive: boolean;
    isTarget: boolean;
  }) {
  return (
    <TouchableOpacity
      activeOpacity={0.7}
      onLayout={(e) => onSegmentLayout(index, seg, e.nativeEvent.layout.y)}
      onPress={() => onPlayAtSec(seg.startSec)}
      accessibilityState={isActive ? { selected: true } : undefined}
      style={[
        styles.cueRow,
        { borderBottomColor: theme.colors.separator },
        rowColors(theme, isActive, isTarget, bookmarks.length > 0),
      ]}
    >
      <View style={styles.cueHeader}>
        <Text style={[styles.cueTime, { color: theme.colors.accent }]}>
          [{formatTimestampSec(seg.startSec)}]
        </Text>
        {seg.speaker ? (
          <Text
            style={[
              styles.cueSpeaker,
              { color: theme.colors.textSecondary },
            ]}
          >
            {seg.speaker}
          </Text>
        ) : null}
        {bookmarks.map((cb) => (
          <View
            key={cb.bookmark.id}
            style={[
              styles.cueBookmarkBadge,
              { backgroundColor: 'rgba(240, 178, 58, 0.22)' },
            ]}
          >
            <Ionicons
              name="bookmark"
              size={10}
              color={theme.colors.starred}
            />
            <Text
              numberOfLines={1}
              style={[
                styles.cueBookmarkText,
                { color: theme.colors.starred },
              ]}
            >
              {cb.displayLabel}
            </Text>
          </View>
        ))}
      </View>
      <Text style={[styles.cueBody, { color: theme.colors.text }]}>
        {seg.text}
      </Text>
    </TouchableOpacity>
  );
});

/** A note's transcript. A new current line re-renders two rows. */
export const NoteTranscriptList = React.memo(function NoteTranscriptList({
  segments,
  bookmarksBySegmentIndex,
  highlightedSec,
  activeIndex,
  ...callbacks
}: RowCallbacks & {
  segments: IndexedTranscriptSegment[];
  bookmarksBySegmentIndex: Map<number, CorrelatedBookmark[]>;
  highlightedSec: number | null;
  /** The line that plays now, or -1. */
  activeIndex: number;
}) {
  return (
    <>
      {segments.map(({ seg, index }) => (
        <SegmentRow
          key={`${seg.startSec}-${index}`}
          seg={seg}
          index={index}
          bookmarks={bookmarksBySegmentIndex.get(index) ?? NO_BOOKMARKS}
          isActive={index === activeIndex}
          isTarget={isTargetLine(seg, highlightedSec)}
          {...callbacks}
        />
      ))}
    </>
  );
});

const styles = StyleSheet.create({
  cueRow: {
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 3,
    borderRadius: 6,
    gap: 4,
  },
  cueHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 7,
  },
  cueTime: {
    fontSize: 12,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  cueSpeaker: {
    fontSize: 12,
    fontWeight: '700',
  },
  cueBookmarkBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    maxWidth: '75%',
  },
  cueBookmarkText: {
    fontSize: 11,
    fontWeight: '700',
  },
  cueBody: {
    fontSize: 14,
    lineHeight: 21,
  },
});

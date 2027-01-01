import React from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { formatTimeMs } from '../../engine/utils/formatters';
import type { TranscriptCue } from '../../models/types';
import type { PineTheme } from '../../theme/theme';
import { Text } from '../ScaledText';

interface RowCallbacks {
  theme: PineTheme;
  onRowLayout: (index: number, y: number) => void;
  onPlayAtMs: (ms: number) => void;
}

const CueRow = React.memo(function CueRow({
  cue,
  index,
  isActive,
  theme,
  onRowLayout,
  onPlayAtMs,
}: RowCallbacks & { cue: TranscriptCue; index: number; isActive: boolean }) {
  return (
    <TouchableOpacity
      onLayout={(e) => onRowLayout(index, e.nativeEvent.layout.y)}
      onPress={() => onPlayAtMs(cue.startMs)}
      accessibilityState={isActive ? { selected: true } : undefined}
      style={[
        styles.cueRow,
        { borderBottomColor: theme.colors.separator },
        isActive && [
          styles.cueRowActive,
          { backgroundColor: theme.colors.surfaceHighlight, borderLeftColor: theme.colors.accent },
        ],
      ]}
    >
      <View style={styles.cueHeader}>
        <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '700' }}>
          {formatTimeMs(cue.startMs)}
        </Text>
        {cue.speaker ? (
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' }}>
            {cue.speaker}
          </Text>
        ) : null}
      </View>
      <Text style={{ color: theme.colors.text, fontSize: 14, lineHeight: 20 }}>{cue.text}</Text>
    </TouchableOpacity>
  );
});

/** A publisher's transcript. A new current line re-renders two rows. */
export const EpisodeTranscriptList = React.memo(function EpisodeTranscriptList({
  cues,
  activeIndex,
  ...callbacks
}: RowCallbacks & { cues: TranscriptCue[]; activeIndex: number }) {
  return (
    <>
      {cues.map((cue, index) => (
        <CueRow key={index} cue={cue} index={index} isActive={index === activeIndex} {...callbacks} />
      ))}
    </>
  );
});

const ACTIVE_BAR_WIDTH = 3;
const ACTIVE_BAR_GAP = 8;
const ACTIVE_OUTSET = ACTIVE_BAR_WIDTH + ACTIVE_BAR_GAP;

const styles = StyleSheet.create({
  cueRow: {
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  // Grows into the side padding, so the text keeps its width and place.
  cueRowActive: {
    marginHorizontal: -ACTIVE_OUTSET,
    borderLeftWidth: ACTIVE_BAR_WIDTH,
    paddingLeft: ACTIVE_BAR_GAP,
    paddingRight: ACTIVE_OUTSET,
  },
  cueHeader: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 3 },
});

import React from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from './ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { PINE_TYPOGRAPHY } from '../theme/theme';
import { PlayerPalette } from '../theme/playerPalette';
import { formatVideoOffsetLabel, VideoNudgeDirection } from '../engine/playback/videoTimeMap';

/**
 * Compact inline player bar shown after returning from YouTube/Spotify: nudges the video
 * relative to the time it opened (saved for the show when no chapters aligned it).
 */
export const VideoSyncNudgeBar = React.memo(function VideoSyncNudgeBar({
  visible,
  offsetSec,
  palette,
  onNudge,
  onReopen,
  onDismiss,
}: {
  visible: boolean;
  offsetSec: number;
  palette: PlayerPalette;
  onNudge: (direction: VideoNudgeDirection) => void;
  onReopen: () => void;
  onDismiss: () => void;
}) {
  if (!visible) return null;
  const pillStyle = [
    styles.pill,
    { backgroundColor: palette.bannerBg, borderColor: palette.border },
  ];
  return (
    <View
      style={[
        styles.bar,
        { backgroundColor: palette.headerBg, borderTopColor: palette.divider },
      ]}
      accessibilityRole="toolbar"
      accessibilityLabel="Adjust video sync"
    >
      <View style={styles.topRow}>
        <Text style={[styles.title, { color: palette.text }]}>
          Video sync{' '}
          <Text style={[PINE_TYPOGRAPHY.tabular, { color: palette.accent }]}>
            ({formatVideoOffsetLabel(offsetSec)})
          </Text>
        </Text>
        <TouchableOpacity
          onPress={onDismiss}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Dismiss video sync bar"
        >
          <Ionicons name="close" size={16} color={palette.textMuted} />
        </TouchableOpacity>
      </View>
      <View style={styles.btnRow}>
        <TouchableOpacity
          onPress={() => onNudge('video_ahead')}
          style={pillStyle}
          accessibilityRole="button"
          accessibilityLabel="Video was ahead, shift back 10 seconds"
        >
          <Text chrome style={[styles.pillText, { color: palette.text }]}>Video ahead (-10s)</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => onNudge('video_behind')}
          style={pillStyle}
          accessibilityRole="button"
          accessibilityLabel="Video was behind, shift forward 10 seconds"
        >
          <Text chrome style={[styles.pillText, { color: palette.text }]}>Video behind (+10s)</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={onReopen}
          style={[
            styles.pill,
            { backgroundColor: palette.bannerBg, borderColor: palette.accentOnBanner },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Reopen video at adjusted time"
        >
          <Text chrome style={[styles.pillText, { color: palette.accentOnBanner }]}>Reopen</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  bar: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 6,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  title: {
    fontSize: 12,
    fontWeight: '600',
  },
  btnRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  pill: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pillText: {
    fontSize: 12,
    fontWeight: '600',
  },
});

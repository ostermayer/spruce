import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { PINE_TYPOGRAPHY } from '../theme/theme';
import { formatVideoOffsetLabel, VideoNudgeDirection } from '../engine/playback/videoTimeMap';

/**
 * Compact inline player bar shown after returning from YouTube/Spotify: nudges the video
 * relative to the time it opened (saved for the show when no chapters aligned it).
 */
export const VideoSyncNudgeBar = React.memo(function VideoSyncNudgeBar({
  visible,
  offsetSec,
  accentColor,
  onNudge,
  onReopen,
  onDismiss,
}: {
  visible: boolean;
  offsetSec: number;
  accentColor: string;
  onNudge: (direction: VideoNudgeDirection) => void;
  onReopen: () => void;
  onDismiss: () => void;
}) {
  if (!visible) return null;
  return (
    <View style={styles.bar} accessibilityRole="toolbar" accessibilityLabel="Adjust video sync">
      <View style={styles.topRow}>
        <Text style={styles.title}>
          Video sync{' '}
          <Text style={[PINE_TYPOGRAPHY.tabular, { color: accentColor }]}>
            ({formatVideoOffsetLabel(offsetSec)})
          </Text>
        </Text>
        <TouchableOpacity
          onPress={onDismiss}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Dismiss video sync bar"
        >
          <Ionicons name="close" size={16} color="#AEAEB2" />
        </TouchableOpacity>
      </View>
      <View style={styles.btnRow}>
        <TouchableOpacity
          onPress={() => onNudge('video_ahead')}
          style={styles.pill}
          accessibilityRole="button"
          accessibilityLabel="Video was ahead, shift back 10 seconds"
        >
          <Text style={styles.pillText}>Video ahead (-10s)</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => onNudge('video_behind')}
          style={styles.pill}
          accessibilityRole="button"
          accessibilityLabel="Video was behind, shift forward 10 seconds"
        >
          <Text style={styles.pillText}>Video behind (+10s)</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={onReopen}
          style={[styles.pill, { borderColor: accentColor }]}
          accessibilityRole="button"
          accessibilityLabel="Reopen video at adjusted time"
        >
          <Text style={[styles.pillText, { color: accentColor }]}>Reopen</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  bar: {
    backgroundColor: '#1B1B1E',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#2C2C30',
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
    color: '#F5F5F7',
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
    backgroundColor: '#2A2A2E',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#3A3A3F',
  },
  pillText: {
    color: '#F5F5F7',
    fontSize: 12,
    fontWeight: '600',
  },
});

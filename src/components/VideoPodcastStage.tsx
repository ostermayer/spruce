import React, { useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from './ScaledText';
import { isPictureInPictureSupported, VideoView } from 'expo-video';
import { Ionicons } from '@expo/vector-icons';
import { audioController } from '../engine/playback/audioController';
import { usePineStore } from '../store/usePineStore';
import { PlayerPalette } from '../theme/playerPalette';

const FULLSCREEN_OPTIONS_LANDSCAPE = {
  enable: true,
  orientation: 'landscape' as const,
};

const FULLSCREEN_OPTIONS_DEFAULT = {
  enable: true,
  orientation: 'default' as const,
};

interface VideoPodcastStageProps {
  palette: PlayerPalette;
  canSwitchToAudio?: boolean;
  onSwitchToAudio?: () => void;
}

/**
 * Downcast-grade native VideoPodcastStage attached to the singleton `VideoPlayer`
 * owned by `audioController`:
 *  - Subscribes to the controller's confirmed item, including local-file handoffs
 *  - Fullscreen button honoring `Force Landscape Video` setting
 *  - Picture-in-Picture (PiP) button on supported iOS/Android devices
 *  - Aspect Fit / Fill toggle (`contain` vs `cover`)
 *  - Optional 1-tap Video -> Audio switch for dual-format RSS feeds
 *  - Background audio playback continues seamlessly when switching to Notes or locking screen
 */
export const VideoPodcastStage = React.memo(function VideoPodcastStage({
  palette,
  canSwitchToAudio = false,
  onSwitchToAudio,
}: VideoPodcastStageProps) {
  const videoViewRef = useRef<VideoView | null>(null);
  const { player } = useSyncExternalStore(audioController.subscribeVideo, audioController.getVideoSnapshot);
  const unavailable = usePineStore((s) => Boolean(s.playback.playbackError) && !s.playback.isBuffering);
  const forceLandscapeVideo = usePineStore((s) => s.settings.forceLandscapeVideo);
  const [contentFit, setContentFit] = useState<'contain' | 'cover'>('contain');

  const pipSupported = useMemo(() => isPictureInPictureSupported(), []);
  const fullscreenOptions = forceLandscapeVideo
    ? FULLSCREEN_OPTIONS_LANDSCAPE
    : FULLSCREEN_OPTIONS_DEFAULT;

  return (
    <View style={styles.outer}>
      <View style={styles.wrap}>
        {player ? (
          <VideoView
            ref={videoViewRef}
            player={player}
            style={styles.video}
            contentFit={contentFit}
            nativeControls
            allowsPictureInPicture
            startsPictureInPictureAutomatically
            fullscreenOptions={fullscreenOptions}
          />
        ) : (
          <View style={styles.placeholder}>
            <Ionicons name="videocam-outline" size={32} color="#8E8E93" />
            <Text style={styles.placeholderText}>
              {unavailable ? 'Video unavailable' : 'Loading video stream…'}
            </Text>
          </View>
        )}
      </View>

      {/* Downcast-Style Video Quick Controls Bar */}
      <View style={styles.controlsBar}>
        <TouchableOpacity
          onPress={() => {
            videoViewRef.current?.enterFullscreen().catch(() => {});
          }}
          style={[styles.ctrlChip, { backgroundColor: palette.bannerBg, borderColor: palette.divider }]}
          accessibilityLabel="Fullscreen Video"
        >
          <Ionicons name="expand-outline" size={15} color={palette.text} />
          <Text chrome style={[styles.ctrlLabel, { color: palette.text }]}>Fullscreen</Text>
        </TouchableOpacity>

        {pipSupported ? (
          <TouchableOpacity
            onPress={() => {
              videoViewRef.current?.startPictureInPicture().catch(() => {});
            }}
            style={[styles.ctrlChip, { backgroundColor: palette.bannerBg, borderColor: palette.divider }]}
            accessibilityLabel="Picture in Picture"
          >
            <Ionicons name="albums-outline" size={15} color={palette.text} />
            <Text chrome style={[styles.ctrlLabel, { color: palette.text }]}>PiP</Text>
          </TouchableOpacity>
        ) : null}

        <TouchableOpacity
          onPress={() =>
            setContentFit((prev) => (prev === 'contain' ? 'cover' : 'contain'))
          }
          style={[styles.ctrlChip, { backgroundColor: palette.bannerBg, borderColor: palette.divider }]}
          accessibilityLabel="Toggle Video Aspect Ratio"
        >
          <Ionicons name="crop-outline" size={15} color={palette.text} />
          <Text chrome style={[styles.ctrlLabel, { color: palette.text }]}>
            {contentFit === 'contain' ? 'Fit' : 'Fill'}
          </Text>
        </TouchableOpacity>

        {canSwitchToAudio && onSwitchToAudio ? (
          <TouchableOpacity
            onPress={onSwitchToAudio}
            style={[
              styles.ctrlChip,
              { backgroundColor: palette.bannerBg, borderColor: palette.accentOnBanner },
            ]}
            accessibilityLabel="Switch to Audio Stream"
          >
            <Ionicons name="headset-outline" size={15} color={palette.accentOnBanner} />
            <Text chrome style={[styles.ctrlLabel, { color: palette.text }]}>Audio Only</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  outer: {
    width: '100%',
  },
  wrap: {
    width: '100%',
    aspectRatio: 16 / 9,
    backgroundColor: '#000000',
    borderRadius: 10,
    overflow: 'hidden',
  },
  video: {
    flex: 1,
    width: '100%',
    height: '100%',
  },
  placeholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  placeholderText: {
    color: '#AEAEB2',
    fontSize: 13,
  },
  controlsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 10,
  },
  ctrlChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ctrlLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
});

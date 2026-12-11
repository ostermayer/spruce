import React, { useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { isPictureInPictureSupported, VideoView } from 'expo-video';
import { Ionicons } from '@expo/vector-icons';
import { audioController } from '../engine/playback/audioController';
import { usePineStore } from '../store/usePineStore';
import { getAccentTintOption } from '../theme/theme';

const FULLSCREEN_OPTIONS_LANDSCAPE = {
  enable: true,
  orientation: 'landscape' as const,
};

const FULLSCREEN_OPTIONS_DEFAULT = {
  enable: true,
  orientation: 'default' as const,
};

interface VideoPodcastStageProps {
  canSwitchToAudio?: boolean;
  onSwitchToAudio?: () => void;
}

/**
 * Downcast-grade native VideoPodcastStage attached to the singleton `VideoPlayer`
 * owned by `audioController`:
 *  - Re-binds cleanly whenever `videoReadyGen` or `currentEpisodeId` updates
 *  - Fullscreen button honoring `Force Landscape Video` setting
 *  - Picture-in-Picture (PiP) button on supported iOS/Android devices
 *  - Aspect Fit / Fill toggle (`contain` vs `cover`)
 *  - Optional 1-tap Video -> Audio switch for dual-format RSS feeds
 *  - Background audio playback continues seamlessly when switching to Notes or locking screen
 */
export const VideoPodcastStage = React.memo(function VideoPodcastStage({
  canSwitchToAudio = false,
  onSwitchToAudio,
}: VideoPodcastStageProps) {
  const videoViewRef = useRef<VideoView | null>(null);
  const currentEpisodeId = usePineStore((s) => s.playback.currentEpisodeId);
  const videoReadyGen = usePineStore((s) => s.playback.videoReadyGen);
  const forceLandscapeVideo = usePineStore((s) => s.settings.forceLandscapeVideo);
  const accentTint = usePineStore((s) => s.settings.accentTint);
  const videoAccent = getAccentTintOption(accentTint).dark.accent;
  const [contentFit, setContentFit] = useState<'contain' | 'cover'>('contain');

  // Re-read active VideoPlayer whenever episode or videoReadyGen changes
  const player = currentEpisodeId && videoReadyGen >= 0
    ? audioController.getActiveVideoPlayer()
    : null;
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
            key={`${currentEpisodeId}_${videoReadyGen}`}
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
            <Text style={styles.placeholderText}>Loading video stream…</Text>
          </View>
        )}
      </View>

      {/* Downcast-Style Video Quick Controls Bar */}
      <View style={styles.controlsBar}>
        <TouchableOpacity
          onPress={() => {
            videoViewRef.current?.enterFullscreen().catch(() => {});
          }}
          style={styles.ctrlChip}
          accessibilityLabel="Fullscreen Video"
        >
          <Ionicons name="expand-outline" size={15} color="#E5E5EA" />
          <Text style={styles.ctrlLabel}>Fullscreen</Text>
        </TouchableOpacity>

        {pipSupported ? (
          <TouchableOpacity
            onPress={() => {
              videoViewRef.current?.startPictureInPicture().catch(() => {});
            }}
            style={styles.ctrlChip}
            accessibilityLabel="Picture in Picture"
          >
            <Ionicons name="albums-outline" size={15} color="#E5E5EA" />
            <Text style={styles.ctrlLabel}>PiP</Text>
          </TouchableOpacity>
        ) : null}

        <TouchableOpacity
          onPress={() =>
            setContentFit((prev) => (prev === 'contain' ? 'cover' : 'contain'))
          }
          style={styles.ctrlChip}
          accessibilityLabel="Toggle Video Aspect Ratio"
        >
          <Ionicons name="crop-outline" size={15} color="#E5E5EA" />
          <Text style={styles.ctrlLabel}>
            {contentFit === 'contain' ? 'Fit' : 'Fill'}
          </Text>
        </TouchableOpacity>

        {canSwitchToAudio && onSwitchToAudio ? (
          <TouchableOpacity
            onPress={onSwitchToAudio}
            style={[styles.ctrlChip, { borderWidth: StyleSheet.hairlineWidth, borderColor: videoAccent }]}
            accessibilityLabel="Switch to Audio Stream"
          >
            <Ionicons name="headset-outline" size={15} color={videoAccent} />
            <Text style={styles.ctrlLabel}>Audio Only</Text>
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
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  ctrlLabel: {
    color: '#F5F5F7',
    fontSize: 12,
    fontWeight: '600',
  },
});

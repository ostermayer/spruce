import React from 'react';
import { ActivityIndicator, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from './ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { PodcastArtwork } from './PodcastArtwork';
import { VideoFrame, watchVideoAccessibilityLabel } from '../engine/playback/playerTabs';
import { usePineStore } from '../store/usePineStore';
import { PineTheme } from '../theme/theme';

interface VideoPosterStageProps {
  artworkUri?: string;
  fallbackArtworkUri?: string;
  title: string;
  theme: PineTheme;
  isImportedMedia?: boolean;
  accent: string;
  /** The video's source named under the play control ("YouTube"), or none for the feed's video. */
  sourceLabel: string | null;
  busy: boolean;
  onWatch: () => void;
  /** The frame that fits the stage (`videoFrameSize`), the player's own; null until measured. */
  frame: VideoFrame | null;
}

/**
 * The Video tab before the video plays: the episode's artwork as the poster, with one centered
 * play control that switches to the video at the same moment.
 */
export const VideoPosterStage = React.memo(function VideoPosterStage({
  artworkUri,
  fallbackArtworkUri,
  title,
  theme,
  isImportedMedia,
  accent,
  sourceLabel,
  busy,
  onWatch,
  frame,
}: VideoPosterStageProps) {
  // Whole seconds: this small control re-renders once a second, never the player around it.
  const positionSec = usePineStore((s) => Math.floor(s.playback.positionMs / 1000));
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={watchVideoAccessibilityLabel(positionSec)}
      accessibilityState={{ busy }}
      activeOpacity={0.85}
      disabled={busy}
      onPress={onWatch}
      style={[styles.wrap, frame ? { width: frame.width, height: frame.height, minHeight: 0 } : null]}
    >
      <View style={styles.poster}>
        <PodcastArtwork
          uri={artworkUri}
          fallbackUri={fallbackArtworkUri}
          title={title}
          size={Math.max(48, Math.min(200, (frame?.height ?? 220) - 20))}
          radius={10}
          theme={theme}
          isImportedMedia={isImportedMedia}
        />
      </View>
      <View style={styles.scrim} />
      <View style={styles.center}>
        <View style={[styles.playButton, { borderColor: accent }]}>
          {busy ? (
            <ActivityIndicator size="small" color="#FFFFFF" />
          ) : (
            <Ionicons name="play" size={22} color="#FFFFFF" style={styles.playIcon} />
          )}
          <Text chrome style={styles.playLabel}>{busy ? 'Opening video…' : 'Watch video'}</Text>
        </View>
        {sourceLabel ? <Text style={styles.source}>{sourceLabel}</Text> : null}
      </View>
    </TouchableOpacity>
  );
});

const styles = StyleSheet.create({
  wrap: {
    width: '100%',
    aspectRatio: 16 / 9,
    minHeight: 200,
    backgroundColor: '#000000',
    borderRadius: 10,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  poster: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scrim: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  center: {
    alignItems: 'center',
    gap: 6,
  },
  playButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 24,
    borderWidth: 1.5,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  playIcon: {
    marginLeft: 2,
  },
  playLabel: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '600',
  },
  source: {
    color: '#F5F5F7',
    fontSize: 13,
    fontWeight: '500',
  },
});

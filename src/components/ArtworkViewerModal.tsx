import React from 'react';
import { Modal, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { Text } from './ScaledText';
import { StatusBar } from 'expo-status-bar';
import { PodcastArtwork } from './PodcastArtwork';
import { PineTheme } from '../theme/theme';

interface ArtworkViewerModalProps {
  visible: boolean;
  onClose: () => void;
  artworkUri?: string;
  fallbackArtworkUri?: string;
  title: string;
  theme: PineTheme;
  isImportedMedia?: boolean;
}

const SIDE_MARGIN = 24;
const MAX_ARTWORK_SIZE = 640;

/**
 * The episode's artwork, as large as the screen allows: what the top-right artwork opens, now
 * that the player has no Artwork tab. A tap anywhere closes it; VoiceOver reads the artwork and
 * a Close button, and its escape gesture closes it too.
 */
export function ArtworkViewerModal({
  visible,
  onClose,
  artworkUri,
  fallbackArtworkUri,
  title,
  theme,
  isImportedMedia,
}: ArtworkViewerModalProps) {
  const { width, height } = useWindowDimensions();
  const size = Math.min(MAX_ARTWORK_SIZE, width - SIDE_MARGIN * 2, height - SIDE_MARGIN * 6);
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} supportedOrientations={['portrait', 'landscape']}>
      {visible ? <StatusBar style="light" /> : null}
      <View style={styles.backdrop} accessibilityViewIsModal onAccessibilityEscape={onClose}>
        {/* The tap-anywhere area: VoiceOver gets the Close button below instead. */}
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessible={false} importantForAccessibility="no" />
        <View style={styles.artwork} accessible accessibilityRole="image" accessibilityLabel={`Artwork: ${title}`} pointerEvents="none">
          <PodcastArtwork
            uri={artworkUri}
            fallbackUri={fallbackArtworkUri}
            title={title}
            size={Math.max(120, size)}
            radius={14}
            theme={theme}
            isImportedMedia={isImportedMedia}
          />
        </View>
        <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Close artwork" hitSlop={12} style={styles.close}>
          <Text chrome style={styles.closeText}>Close</Text>
        </Pressable>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.92)',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 16,
  },
  artwork: {
    shadowColor: '#000000',
    shadowOpacity: 0.5,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
  },
  close: {
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.14)',
  },
  closeText: {
    color: '#F5F5F7',
    fontSize: 15,
    fontWeight: '600',
  },
});

import React from 'react';
import { FlatList, Modal, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from '../ScaledText';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PINE_TYPOGRAPHY, PineTheme } from '../../theme/theme';
import { horizontalSafePadding } from '../layoutMath';
import { PodcastArtwork } from '../PodcastArtwork';
import { ArchiveShow } from '../../engine/notes/archiveShows';
import { describeArchiveShow } from './ArchiveShowHeader';

const ARTWORK_SIZE = 32;

interface ArchiveJumpSheetProps {
  visible: boolean;
  shows: readonly ArchiveShow[];
  theme: PineTheme;
  onJump: (key: string) => void;
  onClose: () => void;
}

/**
 * Jump to Show: every archived show in one scrolling list. A full list of named buttons works
 * with VoiceOver and with hundreds of shows, where a tiny A–Z strip would not.
 */
export function ArchiveJumpSheet({ visible, shows, theme, onJump, onClose }: ArchiveJumpSheetProps) {
  const insets = useSafeAreaInsets();
  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        style={[
          styles.root,
          { backgroundColor: theme.colors.groupedBackground },
          horizontalSafePadding(insets),
        ]}
      >
        <View style={[styles.bar, { borderBottomColor: theme.colors.separator }]}>
          <Text accessibilityRole="header" style={[styles.barTitle, { color: theme.colors.text }]}>
            Jump to Show
          </Text>
          <TouchableOpacity
            onPress={onClose}
            style={styles.doneBtn}
            accessibilityRole="button"
            accessibilityLabel="Done"
            accessibilityHint="Closes Jump to Show"
          >
            <Text style={[styles.doneText, { color: theme.colors.accent }]}>Done</Text>
          </TouchableOpacity>
        </View>
        <FlatList
          data={shows}
          keyExtractor={(show) => show.key}
          contentContainerStyle={{ paddingBottom: insets.bottom }}
          renderItem={({ item: show, index }) => (
            <TouchableOpacity
              onPress={() => onJump(show.key)}
              style={[
                styles.row,
                { backgroundColor: theme.colors.surface },
                index < shows.length - 1 && {
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={`Jump to ${show.title}, ${describeArchiveShow(show, show.episodes.length)}`}
            >
              <PodcastArtwork uri={show.artworkUrl} title={show.title} size={ARTWORK_SIZE} radius={6} theme={theme} />
              <Text numberOfLines={1} style={[styles.rowTitle, { color: theme.colors.text }]}>
                {show.title}
              </Text>
              <Text style={[styles.count, { color: theme.colors.textSecondary }]}>
                {show.episodes.length}
              </Text>
            </TouchableOpacity>
          )}
        />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 56,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  barTitle: { ...PINE_TYPOGRAPHY.screenHeader },
  doneBtn: { position: 'absolute', right: 0, paddingHorizontal: 16, minHeight: 44, justifyContent: 'center' },
  doneText: { fontSize: 17, fontWeight: '600' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    minHeight: 52,
    paddingVertical: 8,
  },
  rowTitle: { ...PINE_TYPOGRAPHY.rowTitle, flex: 1 },
  count: { fontSize: 15, ...PINE_TYPOGRAPHY.tabular },
});

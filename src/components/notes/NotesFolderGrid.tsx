import React from 'react';
import {
  FlatList,
  Platform,
  RefreshControl,
  StyleSheet,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Text } from '../ScaledText';
import { useEffectiveFontScale } from '../../theme/textSizeContext';
import { LibraryShow } from '../../engine/notes/notesLibrary';
import { PINE_TYPOGRAPHY, PineTheme } from '../../theme/theme';
import { PodcastArtwork } from '../PodcastArtwork';
import { READABLE_COLUMN, READABLE_CONTENT_MAX_WIDTH } from '../layoutMath';

const GRID_PADDING = 14;
const GRID_GAP = 12;

export function folderGridColumns(width: number, fontScale: number): number {
  if (fontScale > 1.35) return 2;
  const usable = Math.min(width, READABLE_CONTENT_MAX_WIDTH);
  return Math.max(2, Math.floor(usable / 160));
}

export interface NotesFolderGridProps {
  shows: readonly LibraryShow[];
  theme: PineTheme;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenShow: (show: LibraryShow) => void;
  ListHeaderComponent?: React.ReactElement;
  ListEmptyComponent?: React.ReactElement;
}

/** Artwork folder grid for the Notes library. */
export function NotesFolderGrid({
  shows,
  theme,
  refreshing,
  onRefresh,
  onOpenShow,
  ListHeaderComponent,
  ListEmptyComponent,
}: NotesFolderGridProps) {
  const { width } = useWindowDimensions();
  const fontScale = useEffectiveFontScale();
  const numColumns = folderGridColumns(width, fontScale);
  const usableWidth = Math.min(width, READABLE_CONTENT_MAX_WIDTH) - GRID_PADDING * 2;
  const cellWidth = Math.max(100, Math.floor((usableWidth - GRID_GAP * (numColumns - 1)) / numColumns));
  const artSize = Math.max(48, cellWidth - 16);

  return (
    <FlatList
      key={`notes-grid-${numColumns}`}
      data={shows}
      numColumns={numColumns}
      keyExtractor={(item) => item.key}
      windowSize={7}
      maxToRenderPerBatch={8}
      initialNumToRender={10}
      removeClippedSubviews={Platform.OS === 'android'}
      contentContainerStyle={[styles.content, READABLE_COLUMN]}
      columnWrapperStyle={styles.row}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={theme.colors.accent}
        />
      }
      ListHeaderComponent={ListHeaderComponent}
      ListEmptyComponent={ListEmptyComponent}
      renderItem={({ item }) => {
        const countLabel = `${item.noteCount} ${item.noteCount === 1 ? 'note' : 'notes'}`;
        return (
          <TouchableOpacity
            activeOpacity={0.75}
            onPress={() => onOpenShow(item)}
            accessibilityRole="button"
            accessibilityLabel={`${item.title}, ${countLabel}`}
            style={[
              styles.card,
              {
                width: cellWidth,
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <View style={styles.artWrap}>
              <PodcastArtwork
                uri={item.artworkUrl}
                title={item.title}
                size={artSize}
                radius={10}
                theme={theme}
              />
            </View>
            <Text
              numberOfLines={fontScale > 1.35 ? 3 : 2}
              style={[styles.title, { color: theme.colors.text }]}
            >
              {item.title}
            </Text>
            <Text style={[styles.count, PINE_TYPOGRAPHY.tabular, { color: theme.colors.textSecondary }]}>
              {countLabel}
            </Text>
          </TouchableOpacity>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: GRID_PADDING,
    paddingTop: 10,
    paddingBottom: 40,
    gap: GRID_GAP,
  },
  row: {
    gap: GRID_GAP,
  },
  card: {
    padding: 8,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
  },
  artWrap: {
    marginBottom: 8,
  },
  title: {
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
    width: '100%',
  },
  count: {
    fontSize: 12,
    marginTop: 3,
  },
});

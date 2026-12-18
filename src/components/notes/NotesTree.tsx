import React, { useMemo } from 'react';
import {
  FlatList,
  Platform,
  RefreshControl,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../ScaledText';
import { useEffectiveFontScale } from '../../theme/textSizeContext';
import { Ionicons } from '@expo/vector-icons';
import { LibraryDocument, LibraryShow } from '../../engine/notes/notesLibrary';
import { EpisodeNote } from '../../engine/notes/notesModel';
import { PINE_TYPOGRAPHY, PineTheme } from '../../theme/theme';
import { PodcastArtwork } from '../PodcastArtwork';
import { closeAllOpenSwipeRows } from '../SwipeToDeleteRow';
import { READABLE_COLUMN } from '../layoutMath';
import { NoteDocumentRow } from './NoteDocumentRow';

type TreeRowItem =
  | { kind: 'show'; key: string; show: LibraryShow; expanded: boolean }
  | { kind: 'doc'; key: string; doc: LibraryDocument };

export interface NotesTreeProps {
  shows: readonly LibraryShow[];
  openKeys: ReadonlySet<string>;
  theme: PineTheme;
  refreshing: boolean;
  onRefresh: () => void;
  onToggleShow: (showKey: string) => void;
  onOpenDocument: (doc: LibraryDocument) => void;
  onShareDocument: (doc: LibraryDocument) => void;
  onDeleteDocument: (doc: LibraryDocument) => void;
  onRetryNote: (note: EpisodeNote) => void;
  ListHeaderComponent?: React.ReactElement;
  ListEmptyComponent?: React.ReactElement;
}

/** Expandable file-explorer tree view of shows and their note documents. */
export function NotesTree({
  shows,
  openKeys,
  theme,
  refreshing,
  onRefresh,
  onToggleShow,
  onOpenDocument,
  onShareDocument,
  onDeleteDocument,
  onRetryNote,
  ListHeaderComponent,
  ListEmptyComponent,
}: NotesTreeProps) {
  const fontScale = useEffectiveFontScale();

  const rows = useMemo<TreeRowItem[]>(() => {
    const out: TreeRowItem[] = [];
    for (const show of shows) {
      const expanded = openKeys.has(show.key);
      out.push({ kind: 'show', key: `show:${show.key}`, show, expanded });
      if (expanded) {
        for (const doc of show.documents) {
          out.push({ kind: 'doc', key: `doc:${show.key}:${doc.episodeKey}`, doc });
        }
      }
    }
    return out;
  }, [shows, openKeys]);

  return (
    <FlatList
      data={rows}
      keyExtractor={(item) => item.key}
      windowSize={7}
      maxToRenderPerBatch={8}
      initialNumToRender={10}
      removeClippedSubviews={Platform.OS === 'android'}
      onScrollBeginDrag={closeAllOpenSwipeRows}
      contentContainerStyle={[styles.content, READABLE_COLUMN]}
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
        if (item.kind === 'doc') {
          return (
            <NoteDocumentRow
              document={item.doc}
              theme={theme}
              indented
              onOpen={onOpenDocument}
              onShare={onShareDocument}
              onDelete={onDeleteDocument}
              onRetry={onRetryNote}
            />
          );
        }
        const { show, expanded } = item;
        const countLabel = `${show.noteCount} ${show.noteCount === 1 ? 'note' : 'notes'}`;
        return (
          <TouchableOpacity
            activeOpacity={0.7}
            onPress={() => onToggleShow(show.key)}
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            accessibilityLabel={`${show.title}, ${countLabel}`}
            style={[
              styles.showRow,
              {
                backgroundColor: theme.colors.surface,
                borderBottomColor: theme.colors.separator,
              },
            ]}
          >
            <Ionicons
              name={expanded ? 'chevron-down' : 'chevron-forward'}
              size={16}
              color={theme.colors.textSecondary}
              style={styles.chevron}
            />
            <PodcastArtwork
              uri={show.artworkUrl}
              title={show.title}
              size={36}
              radius={6}
              theme={theme}
            />
            <Text
              numberOfLines={fontScale > 1.35 ? 3 : 2}
              style={[styles.showTitle, { color: theme.colors.text }]}
            >
              {show.title}
            </Text>
            <View
              style={[
                styles.countPill,
                { backgroundColor: theme.colors.surfaceHighlight },
              ]}
            >
              <Text
                chrome
                style={[
                  styles.countText,
                  PINE_TYPOGRAPHY.tabular,
                  { color: theme.colors.textSecondary },
                ]}
              >
                {show.noteCount}
              </Text>
            </View>
          </TouchableOpacity>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: 40,
  },
  showRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 11,
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  chevron: { width: 16 },
  showTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
  },
  countPill: {
    minWidth: 26,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    alignItems: 'center',
  },
  countText: {
    fontSize: 12,
    fontWeight: '600',
  },
});

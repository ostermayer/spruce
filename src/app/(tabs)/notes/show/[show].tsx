import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FlatList, StyleSheet, View } from 'react-native';
import { Text } from '../../../../components/ScaledText';
import { router, useIsFocused, useLocalSearchParams, useNavigation } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePineStore } from '../../../../store/usePineStore';
import { PINE_TYPOGRAPHY, usePineTheme } from '../../../../theme/theme';
import { decodeShowRouteParam } from '../../../../engine/notes/notesLibrary';
import { horizontalSafePadding, READABLE_COLUMN } from '../../../../components/layoutMath';
import { NotesCreditsModal } from '../../../../components/NotesPaywallModal';
import { PodcastArtwork } from '../../../../components/PodcastArtwork';
import { closeAllOpenSwipeRows } from '../../../../components/SwipeToDeleteRow';
import { NoteDocumentRow } from '../../../../components/notes/NoteDocumentRow';
import { useNoteActions } from '../../../../components/notes/useNoteActions';
import { useNotesLibrary } from '../../../../components/notes/useNotesLibrary';

/** Folder detail screen listing every note document for one show, newest episode first. */
export default function NotesShowFolderScreen() {
  const { show: rawShow } = useLocalSearchParams<{ show: string }>();
  const showKey = decodeShowRouteParam(Array.isArray(rawShow) ? rawShow[0] : rawShow);
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const insets = useSafeAreaInsets();
  const settings = usePineStore((s) => s.settings);
  const theme = usePineTheme(settings.theme);

  const { initialized, shows } = useNotesLibrary(isFocused);
  const show = useMemo(() => shows.find((s) => s.key === showKey), [shows, showKey]);

  const [creditsVisible, setCreditsVisible] = useState(false);
  const hadShowRef = useRef(false);

  useEffect(() => {
    if (show) {
      hadShowRef.current = true;
      return;
    }
    // Once the last note in this folder is deleted, return to the Notes library.
    if (initialized && hadShowRef.current) {
      if (router.canGoBack()) router.back();
      else router.replace('/(tabs)/notes');
    }
  }, [initialized, show]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: show?.title ?? 'Show Notes',
    });
  }, [navigation, show?.title]);

  const actions = useNoteActions(() => setCreditsVisible(true));

  if (!show) {
    return (
      <View
        style={[
          styles.empty,
          { backgroundColor: theme.colors.groupedBackground },
          horizontalSafePadding(insets),
        ]}
      >
        <Text style={{ color: theme.colors.textSecondary, fontSize: 15 }}>
          No notes in this folder.
        </Text>
      </View>
    );
  }

  const countLabel = `${show.noteCount} ${show.noteCount === 1 ? 'note' : 'notes'}`;

  return (
    <View
      style={[
        styles.root,
        { backgroundColor: theme.colors.groupedBackground },
        horizontalSafePadding(insets),
      ]}
    >
      <FlatList
        data={show.documents}
        keyExtractor={(item) => item.episodeKey}
        onScrollBeginDrag={closeAllOpenSwipeRows}
        contentContainerStyle={[styles.content, READABLE_COLUMN]}
        ListHeaderComponent={
          <View
            style={[
              styles.header,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderBottomColor: theme.colors.separator,
              },
            ]}
          >
            <PodcastArtwork
              uri={show.artworkUrl}
              title={show.title}
              size={64}
              radius={10}
              theme={theme}
            />
            <View style={styles.headerText}>
              <Text numberOfLines={2} style={[styles.showTitle, { color: theme.colors.text }]}>
                {show.title}
              </Text>
              <Text
                style={[
                  styles.showCount,
                  PINE_TYPOGRAPHY.tabular,
                  { color: theme.colors.textSecondary },
                ]}
              >
                {countLabel}
              </Text>
            </View>
          </View>
        }
        renderItem={({ item }) => (
          <NoteDocumentRow
            document={item}
            theme={theme}
            onOpen={actions.openDocument}
            onShare={actions.shareDocumentMarkdown}
            onDelete={(d) => actions.confirmDeleteDocument(d)}
            onRetry={actions.retryFailedNote}
          />
        )}
      />

      <NotesCreditsModal
        visible={creditsVisible}
        theme={theme}
        onClose={() => setCreditsVisible(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { paddingBottom: 40 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerText: { flex: 1, gap: 4 },
  showTitle: { fontSize: 17, fontWeight: '700', lineHeight: 22 },
  showCount: { fontSize: 13 },
});

import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Platform,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text, TextInput } from '../ScaledText';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Episode, Podcast } from '../../models/types';
import { usePineStore } from '../../store/usePineStore';
import {
  buildCaptureInputFromStoreEpisode,
  NotesApiError,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { ARCHIVED_COPY_CAPTURE_NOTICE, getNotesCaptureBlock } from '../../engine/notes/noteCapture';
import { createSearcher } from '../../engine/search/localSearch';
import { hapticNotification } from '../../engine/utils/haptics';
import { PineTheme } from '../../theme/theme';
import { confirmNotesCaptureCost } from '../confirmNotesCapture';
import { horizontalSafePadding } from '../layoutMath';
import { PodcastArtwork } from '../PodcastArtwork';

export interface CaptureEpisodePickerProps {
  visible: boolean;
  podcastsById: Record<string, Podcast>;
  theme: PineTheme;
  onClose: () => void;
  onNeedCredits: () => void;
}

function CaptureEpisodePickerContent({
  podcastsById,
  theme,
  onClose,
  onNeedCredits,
}: Omit<CaptureEpisodePickerProps, 'visible'>) {
  const insets = useSafeAreaInsets();
  const episodes = usePineStore((s) => s.episodes);
  const captureEpisodeNow = usePineNotesStore((s) => s.captureEpisodeNow);

  const [captureSearch, setCaptureSearch] = useState('');
  const [capturingEpisodeId, setCapturingEpisodeId] = useState<string | null>(null);

  const searchEpisodes = useMemo(
    () =>
      createSearcher((ep: Episode) => ({
        title: ep.title,
        author: podcastsById[ep.podcastId]?.title,
      })),
    [podcastsById]
  );

  const pickableEpisodes = useMemo(() => {
    const eligible = episodes.filter(
      (ep) => !ep.isArchived && !podcastsById[ep.podcastId]?.isImportedMedia
    );
    const matching = captureSearch.trim()
      ? searchEpisodes(eligible, captureSearch, { order: 'original' }).map((hit) => hit.item)
      : eligible;
    return matching
      .sort((a, b) => {
        const aRecent = a.playedAt || (a.positionMs > 0 ? a.updatedAt || a.addedAt : 0);
        const bRecent = b.playedAt || (b.positionMs > 0 ? b.updatedAt || b.addedAt : 0);
        if (bRecent !== aRecent) return bRecent - aRecent;
        return (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt);
      })
      .slice(0, 60);
  }, [episodes, podcastsById, captureSearch, searchEpisodes]);

  const handleSelect = async (episodeId: string) => {
    const ep = episodes.find((e) => e.id === episodeId);
    if (!ep) return;
    const pod = podcastsById[ep.podcastId];
    const input = buildCaptureInputFromStoreEpisode(ep, pod);
    const block = getNotesCaptureBlock(input, {
      skipPrivateFeeds: usePineNotesStore.getState().preferences.skipPrivateFeeds,
    });
    if (block === 'archived_copy') {
      Alert.alert(ARCHIVED_COPY_CAPTURE_NOTICE.title, ARCHIVED_COPY_CAPTURE_NOTICE.message);
      return;
    }
    if (block === 'local_media') {
      Alert.alert(
        'Local Episode',
        'Notes can only be made for episodes with a web link. Imported and local files stay on this device.'
      );
      return;
    }
    if (block === 'private_feed') {
      Alert.alert(
        'Private Episode',
        'Notes skip private and password-protected feeds to protect your feed login. To allow them, turn off Skip Private / Authenticated Feeds in Notes settings.'
      );
      return;
    }
    if (!(await confirmNotesCaptureCost(input))) return;
    setCapturingEpisodeId(ep.id);
    try {
      const note = await captureEpisodeNow(input);
      onClose();
      hapticNotification();
      if (note.status === 'ready') {
        router.push(`/note/${encodeURIComponent(note.id)}`);
      }
    } catch (err) {
      if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
        onClose();
        onNeedCredits();
      } else {
        Alert.alert('Could Not Capture Note', err instanceof Error ? err.message : String(err));
      }
    } finally {
      setCapturingEpisodeId(null);
    }
  };

  return (
    <View
      style={[
        styles.root,
        {
          backgroundColor: theme.colors.background,
          paddingTop: Math.max(insets.top + 12, 20),
          ...horizontalSafePadding(insets),
        },
      ]}
    >
      <View style={[styles.header, { borderBottomColor: theme.colors.separator }]}>
        <Text chrome style={[styles.title, { color: theme.colors.text }]}>
          Capture Episode Notes
        </Text>
        <TouchableOpacity
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close episode picker"
        >
          <Text chrome style={[styles.closeText, { color: theme.colors.accent }]}>Close</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.searchWrap}>
        <TextInput
          value={captureSearch}
          onChangeText={setCaptureSearch}
          placeholder="Filter episodes by title or podcast…"
          accessibilityLabel="Filter episodes to capture"
          placeholderTextColor={theme.colors.textTertiary}
          style={[
            styles.searchInput,
            {
              color: theme.colors.text,
              backgroundColor: theme.colors.surfaceHighlight,
              borderColor: theme.colors.border,
            },
          ]}
        />
      </View>

      <FlatList
        data={pickableEpisodes}
        keyExtractor={(ep) => ep.id}
        windowSize={7}
        maxToRenderPerBatch={8}
        initialNumToRender={10}
        removeClippedSubviews={Platform.OS === 'android'}
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom + 24, 32) }}
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={{ color: theme.colors.textSecondary }}>
              Subscribe to a podcast first to capture episode notes.
            </Text>
          </View>
        }
        renderItem={({ item: ep }) => {
          const pod = podcastsById[ep.podcastId];
          const busy = capturingEpisodeId === ep.id;
          return (
            <TouchableOpacity
              disabled={busy}
              onPress={() => {
                handleSelect(ep.id).catch(() => {});
              }}
              accessibilityRole="button"
              accessibilityLabel={`Capture notes for ${ep.title}`}
              style={[styles.row, { borderBottomColor: theme.colors.separator }]}
            >
              <PodcastArtwork
                uri={ep.artworkUrl || pod?.artworkUrl}
                title={pod?.title ?? ep.title}
                size={46}
                radius={7}
                theme={theme}
              />
              <View style={styles.rowText}>
                <Text numberOfLines={1} style={[styles.showName, { color: theme.colors.textSecondary }]}>
                  {pod?.title || 'Podcast'}
                </Text>
                <Text numberOfLines={2} style={[styles.epName, { color: theme.colors.text }]}>
                  {ep.title}
                </Text>
              </View>
              {busy ? (
                <ActivityIndicator color={theme.colors.accent} size="small" />
              ) : (
                <Ionicons name="sparkles-outline" size={20} color={theme.colors.accent} />
              )}
            </TouchableOpacity>
          );
        }}
      />
    </View>
  );
}

/** Episode picker modal for manually capturing notes for any subscribed episode. */
export function CaptureEpisodePicker({
  visible,
  podcastsById,
  theme,
  onClose,
  onNeedCredits,
}: CaptureEpisodePickerProps) {
  if (!visible) return null;
  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : 'fullScreen'}
      onRequestClose={onClose}
    >
      <CaptureEpisodePickerContent
        podcastsById={podcastsById}
        theme={theme}
        onClose={onClose}
        onNeedCredits={onNeedCredits}
      />
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  // Takes the room Close leaves, and wraps: Close always stays on screen.
  title: { fontSize: 17, fontWeight: '700', flex: 1 },
  closeText: { fontSize: 16, fontWeight: '600' },
  searchWrap: { padding: 14 },
  searchInput: {
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  empty: { alignItems: 'center', paddingVertical: 40, paddingHorizontal: 24 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowText: { flex: 1, marginLeft: 10, marginRight: 8 },
  showName: { fontSize: 12, fontWeight: '600' },
  epName: { fontSize: 14, fontWeight: '600', marginTop: 2 },
});

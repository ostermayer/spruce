import React, { useLayoutEffect, useMemo, useState } from 'react';
import {
  ActionSheetIOS,
  Alert,
  FlatList,
  Platform,
  RefreshControl,
  Share,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { selectPodcastsById, usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { Episode, PlaylistSortOrder } from '../../models/types';
import { evaluatePlaylist } from '../../engine/playlists/smartPlaylistEngine';
import { getBacklogIndex, isBacklogEpisode } from '../../engine/library/backlog';
import { EpisodeRow } from '../../components/EpisodeRow';
import { EpisodeActionSheet } from '../../components/EpisodeActionSheet';
import { closeAllOpenSwipeRows } from '../../components/SwipeToDeleteRow';
import {
  ActionSheetModal,
  confirmMarkEpisodes,
  EpisodeActionsCircleIcon,
  ListSizeIcon,
} from '../../components/DowncastUI';
import { resolveEffectivePlaybackRules } from '../../engine/downloads/retentionRules';
import { safeDecodeParam } from '../../engine/utils/formatters';
import { hapticSelection } from '../../engine/utils/haptics';
import { shareableEpisodeUrl } from '../../engine/utils/shareUrls';
import { episodeListSizeLabel } from '../../engine/utils/uiLabels';
import { horizontalSafePadding } from '../../components/layoutMath';

const SORT_OPTIONS: Array<{ value: PlaylistSortOrder; label: string }> = [
  { value: 'newest_first', label: 'Newest First' },
  { value: 'oldest_first', label: 'Oldest First' },
  { value: 'priority_then_newest', label: 'Podcast Priority, then Newest' },
  { value: 'priority_then_oldest', label: 'Podcast Priority, then Oldest' },
  { value: 'shortest_first', label: 'Shortest First' },
  { value: 'longest_first', label: 'Longest First' },
  { value: 'podcast_title', label: 'Podcast Title (A–Z)' },
  { value: 'manual', label: 'Manual Order' },
];

/**
 * Exact Downcast Playlist Detail Screen (Screenshots 0, 2, 3, 4):
 *  - Header: "< Playlists" | Playlist Name | "Sort"
 *  - Dynamic Downcast Episode Cards (4 list sizes: minimal, 1-line, 3-line, 5-line full)
 *  - Classic Downcast bottom toolbar:
 *      Edit  |  (≡) Episode Actions  |  ◇ List Size Cycler  |  ⚙ Settings
 */
export default function PlaylistDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const playlistId = safeDecodeParam(id);
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();

  const playlist = usePineStore((s) => s.playlists.find((p) => p.id === playlistId));
  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  const settings = usePineStore((s) => s.settings);
  const playback = usePineStore((s) => s.playback);

  const playPlaylist = usePineStore((s) => s.playPlaylist);
  const togglePlayPause = usePineStore((s) => s.togglePlayPause);
  const downloadEpisode = usePineStore((s) => s.downloadEpisode);
  const cancelDownload = usePineStore((s) => s.cancelDownload);
  const updatePlaylist = usePineStore((s) => s.updatePlaylist);
  const moveEpisodeInManualPlaylistById = usePineStore(
    (s) => s.moveEpisodeInManualPlaylistById
  );
  const removeEpisodeFromManualPlaylist = usePineStore(
    (s) => s.removeEpisodeFromManualPlaylist
  );
  const batchMarkEpisodesPlayed = usePineStore((s) => s.batchMarkEpisodesPlayed);
  const batchSetEpisodesLocked = usePineStore((s) => s.batchSetEpisodesLocked);
  const batchDeleteEpisodeDownloads = usePineStore(
    (s) => s.batchDeleteEpisodeDownloads
  );
  const batchDownloadEpisodes = usePineStore((s) => s.batchDownloadEpisodes);
  const cycleEpisodeListSize = usePineStore((s) => s.cycleEpisodeListSize);
  const refreshAllPodcasts = usePineStore((s) => s.refreshAllPodcasts);

  const theme = usePineTheme(settings.theme);

  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string | null>(null);
  const [sortSheetVisible, setSortSheetVisible] = useState(false);
  const [actionsModalVisible, setActionsModalVisible] = useState(false);
  const [reorderMode, setReorderMode] = useState(false);
  const [pullRefreshing, setPullRefreshing] = useState(false);

  const podcastsById = useMemo(() => selectPodcastsById(podcasts), [podcasts]);

  const matchedEpisodes = useMemo(() => {
    if (!playlist) return [];
    return evaluatePlaylist(playlist, episodes, podcastsById);
  }, [playlist, episodes, podcastsById]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: playlist?.name ?? 'Playlist',
      headerBackTitle: 'Playlists',
      headerRight: () => (
        <TouchableOpacity
          onPress={() => setSortSheetVisible(true)}
          accessibilityRole="button"
          accessibilityLabel="Sort episodes"
          style={{ paddingHorizontal: 10, paddingVertical: 6 }}
        >
          <Text style={{ color: theme.colors.textSecondary, fontSize: 16 }}>Sort</Text>
        </TouchableOpacity>
      ),
    });
  }, [navigation, playlist?.name, theme.colors.textSecondary]);

  if (!playlist) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.background }]}>
        <Text style={{ color: theme.colors.textSecondary }}>Playlist not found.</Text>
      </View>
    );
  }

  const matchedIds = matchedEpisodes.map((e) => e.id);

  const handlePlayRow = (ep: Episode) => {
    if (playback.currentEpisodeId === ep.id) {
      togglePlayPause().catch(() => {});
      return;
    }
    playPlaylist(playlist.id, ep.id).catch((err) =>
      Alert.alert('Playback Error', err instanceof Error ? err.message : String(err))
    );
  };

  const handleDownloadRow = (ep: Episode) => {
    if (ep.downloadStatus === 'downloading' || ep.downloadStatus === 'queued') {
      cancelDownload(ep.id);
    } else {
      downloadEpisode(ep.id, { automatic: false }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.toLowerCase().includes('wi-fi')) {
          Alert.alert('Wi-Fi Only Downloads', msg, [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Download Anyway',
              onPress: () =>
                downloadEpisode(ep.id, {
                  bypassWifiCheck: true,
                  automatic: false,
                }).catch(() => {}),
            },
          ]);
        } else {
          Alert.alert('Download', msg);
        }
      });
    }
  };

  const runDeleteAll = () => {
    const dlCount = matchedEpisodes.filter(
      (e) =>
        e.downloadStatus === 'downloaded' &&
        !e.isStarred &&
        e.id !== playback.currentEpisodeId &&
        !podcastsById[e.podcastId]?.isImportedMedia
    ).length;
    if (dlCount === 0) {
      Alert.alert(
        'Nothing to Delete',
        'No unlocked, deletable downloaded episodes in this list.'
      );
      return;
    }
    Alert.alert(
      'Delete All Downloads',
      `Delete local media files for ${dlCount} unlocked episode${dlCount === 1 ? '' : 's'} in "${playlist.name}"?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete All',
          style: 'destructive',
          onPress: () => {
            batchDeleteEpisodeDownloads(matchedIds).catch(() => {});
          },
        },
      ]
    );
  };

  const runMarkAll = (played: boolean) => {
    if (matchedIds.length === 0) return;
    const backlog = getBacklogIndex(podcasts, episodes);
    confirmMarkEpisodes(
      matchedEpisodes,
      played,
      () => batchMarkEpisodesPlayed(matchedIds, played),
      (ep) => isBacklogEpisode(ep, backlog)
    );
  };

  const handlePullRefresh = async () => {
    setPullRefreshing(true);
    try {
      await refreshAllPodcasts();
    } finally {
      setPullRefreshing(false);
    }
  };

  const runLockAll = (locked: boolean) => {
    if (matchedIds.length === 0) return;
    batchSetEpisodesLocked(matchedIds, locked).catch(() => {});
  };

  const runConvertToDownload = async () => {
    const started = await batchDownloadEpisodes(matchedIds, false);
    if (started === 0) {
      Alert.alert('Already Downloaded', 'All episodes in this list are already downloaded or queued.');
    }
  };

  const runShareMedia = () => {
    if (matchedEpisodes.length === 0) return;
    const summary = matchedEpisodes
      .slice(0, 20)
      .map((e) => {
        const url = shareableEpisodeUrl(e, podcastsById[e.podcastId]);
        return `• ${e.title}${url ? `\n  ${url}` : ''}`;
      })
      .join('\n\n');
    Share.share({
      title: playlist.name,
      message: `${playlist.name} (${matchedEpisodes.length} episodes)\n\n${summary}`,
    }).catch(() => {});
  };

  const openEpisodeActionsSheet = () => {
    if (Platform.OS === 'ios') {
      const hasDownloadable = matchedEpisodes.some(
        (e) => e.downloadStatus === 'not_downloaded' || e.downloadStatus === 'failed'
      );
      const disabledButtonIndices: number[] = [];
      if (matchedEpisodes.length === 0) {
        disabledButtonIndices.push(0, 1, 2, 3, 4, 5, 6);
      } else if (!hasDownloadable) {
        disabledButtonIndices.push(5);
      }
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: 'Episode Actions',
          options: [
            'Delete All',
            'Mark All as Played',
            'Mark All as Unplayed',
            'Lock',
            'Unlock',
            'Convert to Download',
            'Share Media',
            'Cancel',
          ],
          destructiveButtonIndex: 0,
          cancelButtonIndex: 7,
          disabledButtonIndices,
        },
        (index) => {
          switch (index) {
            case 0:
              runDeleteAll();
              break;
            case 1:
              runMarkAll(true);
              break;
            case 2:
              runMarkAll(false);
              break;
            case 3:
              runLockAll(true);
              break;
            case 4:
              runLockAll(false);
              break;
            case 5:
              runConvertToDownload().catch(() => {});
              break;
            case 6:
              runShareMedia();
              break;
          }
        }
      );
    } else {
      if (matchedEpisodes.length === 0) {
        Alert.alert('Empty Playlist', 'There are no episodes in this playlist yet.');
        return;
      }
      setActionsModalVisible(true);
    }
  };

  const handleCycleListSize = () => {
    hapticSelection();
    cycleEpisodeListSize().catch(() => {});
  };

  const handleToggleEdit = () => {
    if (playlist.isSmart) {
      router.push(`/playlist/editor?id=${encodeURIComponent(playlist.id)}`);
      return;
    }
    const next = !reorderMode;
    setReorderMode(next);
    if (next && playlist.sortOrder !== 'manual') {
      updatePlaylist(playlist.id, { sortOrder: 'manual' }).catch(() => {});
    }
  };

  return (
    <View
      style={[
        styles.container,
        { backgroundColor: theme.colors.background },
        horizontalSafePadding(insets),
      ]}
    >
      <FlatList
        data={matchedEpisodes}
        keyExtractor={(ep) => ep.id}
        contentInsetAdjustmentBehavior="never"
        onScrollBeginDrag={closeAllOpenSwipeRows}
        refreshControl={
          <RefreshControl
            refreshing={pullRefreshing}
            onRefresh={() => {
              handlePullRefresh().catch(() => {});
            }}
            tintColor={theme.colors.accent}
          />
        }
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <Ionicons
              name={(playlist.icon as keyof typeof Ionicons.glyphMap) || 'list-outline'}
              size={34}
              color={theme.colors.textTertiary}
            />
            <Text style={[styles.emptyTitle, { color: theme.colors.textSecondary }]}>
              No matching episodes
            </Text>
            <Text style={[styles.emptySub, { color: theme.colors.textTertiary }]}>
              {playlist.isSmart
                ? 'Adjust this Smart Playlist’s rules or refresh your podcasts to pull in matching episodes.'
                : 'Long-press any episode in Podcasts and choose "Add to Manual Playlist".'}
            </Text>
            {playlist.isSmart ? (
              <TouchableOpacity
                onPress={() =>
                  router.push(`/playlist/editor?id=${encodeURIComponent(playlist.id)}`)
                }
                style={[styles.editRulesBtn, { borderColor: theme.colors.accent }]}
              >
                <Text style={{ color: theme.colors.accent, fontWeight: '600' }}>
                  Edit Smart Playlist Rules
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>
        }
        renderItem={({ item, index }) => {
          const pod = podcastsById[item.podcastId];
          const effectiveSpeed = resolveEffectivePlaybackRules(
            pod,
            settings,
            item.mediaType
          ).playbackSpeed;
          const playlistSwipeMode = !playlist.isSmart
            ? 'manual_playlist'
            : playlist.rules?.downloadStatus === 'downloaded'
              ? 'download_only'
              : playlist.rules?.starred === 'starred' && playlist.rules?.playStatus === 'any'
                ? 'starred'
                : 'episode';
          return (
            <EpisodeRow
              episode={item}
              podcast={pod}
              isCurrentEpisode={playback.currentEpisodeId === item.id}
              isPlaying={playback.isPlaying}
              showPodcastInfo
              showDescription={settings.showEpisodeDescriptions}
              showRemainingTime={settings.showRemainingTime}
              effectiveSpeed={effectiveSpeed}
              density={settings.rowDensity}
              listSize={settings.episodeListSize}
              theme={theme}
              swipeMode={playlistSwipeMode}
              onRemoveFromPlaylist={
                !playlist.isSmart
                  ? () =>
                      removeEpisodeFromManualPlaylist(playlist.id, item.id).catch(() => {})
                  : undefined
              }
              onPressPlay={() => handlePlayRow(item)}
              onPressDetails={() =>
                router.push(`/episode/${encodeURIComponent(item.id)}`)
              }
              onPressDownloadAction={() => handleDownloadRow(item)}
              onOpenMenu={() => setSelectedEpisodeId(item.id)}
              reorderControls={
                reorderMode && !playlist.isSmart
                  ? {
                      canMoveUp: index > 0,
                      canMoveDown: index < matchedEpisodes.length - 1,
                      onMoveUp: () =>
                        moveEpisodeInManualPlaylistById(playlist.id, item.id, -1).catch(
                          () => {}
                        ),
                      onMoveDown: () =>
                        moveEpisodeInManualPlaylistById(playlist.id, item.id, 1).catch(
                          () => {}
                        ),
                      onRemove: () =>
                        removeEpisodeFromManualPlaylist(playlist.id, item.id).catch(
                          () => {}
                        ),
                    }
                  : undefined
              }
            />
          );
        }}
      />

      {/* Exact Downcast Playlist Bottom Toolbar (Screenshots 0, 2, 3, 4) */}
      <View
        style={[
          styles.bottomToolbar,
          {
            backgroundColor: theme.colors.tabBarBackground,
            borderTopColor: theme.colors.separator,
            paddingBottom: playback.currentEpisodeId ? 10 : Math.max(insets.bottom, 10),
          },
        ]}
      >
        <TouchableOpacity
          onPress={handleToggleEdit}
          style={styles.toolbarBtn}
          accessibilityRole="button"
        >
          <Text style={[styles.toolbarEditText, { color: theme.colors.textSecondary }]}>
            {reorderMode ? 'Done' : 'Edit'}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={openEpisodeActionsSheet}
          style={styles.toolbarBtn}
          accessibilityRole="button"
          accessibilityLabel="Episode Actions"
        >
          <EpisodeActionsCircleIcon size={27} color={theme.colors.textSecondary} />
        </TouchableOpacity>

        <TouchableOpacity
          onPress={handleCycleListSize}
          style={styles.toolbarBtn}
          accessibilityRole="button"
          accessibilityLabel={episodeListSizeLabel(settings.episodeListSize ?? 2)}
          accessibilityHint="Changes how much of each description shows"
        >
          <ListSizeIcon
            sizeLevel={settings.episodeListSize ?? 2}
            size={28}
            color={theme.colors.textSecondary}
          />
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() =>
            router.push(`/playlist/editor?id=${encodeURIComponent(playlist.id)}`)
          }
          style={styles.toolbarBtn}
          accessibilityRole="button"
          accessibilityLabel="Playlist Settings"
        >
          <Ionicons
            name="settings-outline"
            size={25}
            color={theme.colors.textSecondary}
          />
        </TouchableOpacity>
      </View>

      <EpisodeActionSheet
        episodeId={selectedEpisodeId}
        visible={Boolean(selectedEpisodeId)}
        onClose={() => setSelectedEpisodeId(null)}
        theme={theme}
      />

      <ActionSheetModal
        visible={actionsModalVisible}
        title="Episode Actions"
        items={[
          { label: 'Delete All', destructive: true, onPress: runDeleteAll },
          { label: 'Mark All as Played', onPress: () => runMarkAll(true) },
          { label: 'Mark All as Unplayed', onPress: () => runMarkAll(false) },
          { label: 'Lock', onPress: () => runLockAll(true) },
          { label: 'Unlock', onPress: () => runLockAll(false) },
          ...(matchedEpisodes.some(
            (e) => e.downloadStatus === 'not_downloaded' || e.downloadStatus === 'failed'
          )
            ? [
                {
                  label: 'Convert to Download',
                  onPress: () => runConvertToDownload().catch(() => {}),
                },
              ]
            : []),
          { label: 'Share Media', onPress: runShareMedia },
        ]}
        onClose={() => setActionsModalVisible(false)}
        theme={theme}
      />

      <ActionSheetModal
        visible={sortSheetVisible}
        title="Sort Playlist Episodes"
        items={SORT_OPTIONS.filter(
          (opt) => !playlist.isSmart || opt.value !== 'manual'
        ).map((opt) => ({
          label: opt.label,
          selected: playlist.sortOrder === opt.value,
          onPress: () => updatePlaylist(playlist.id, { sortOrder: opt.value }),
        }))}
        onClose={() => setSortSheetVisible(false)}
        theme={theme}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  emptyBox: {
    alignItems: 'center',
    paddingHorizontal: 28,
    paddingVertical: 56,
  },
  emptyTitle: { fontSize: 16, fontWeight: '600', marginTop: 12 },
  emptySub: { fontSize: 13, textAlign: 'center', marginTop: 6, lineHeight: 19 },
  editRulesBtn: {
    marginTop: 16,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 8,
    borderWidth: 1,
  },
  bottomToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  toolbarBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolbarEditText: {
    fontSize: 16.5,
  },
});

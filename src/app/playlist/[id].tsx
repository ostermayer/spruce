import React, { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Platform,
  RefreshControl,
  Share,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../../components/ScaledText';
import { router, useIsFocused, useLocalSearchParams, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { selectPodcastsById, usePineStore } from '../../store/usePineStore';
import { useFocusGatedStore } from '../../components/focusGatedStore';
import { PineTheme, usePineTheme } from '../../theme/theme';
import {
  Episode,
  EpisodeListSize,
  Podcast,
  RowDensity,
} from '../../models/types';
import { evaluatePlaylist } from '../../engine/playlists/smartPlaylistEngine';
import { PLAYLIST_SORT_OPTIONS } from '../../engine/playlists/playlistSortOptions';
import { getBacklogIndex, isBacklogEpisode } from '../../engine/library/backlog';
import { EpisodeRow } from '../../components/EpisodeRow';
import { EpisodeActionSheet } from '../../components/EpisodeActionSheet';
import { closeAllOpenSwipeRows } from '../../components/SwipeToDeleteRow';
import { EpisodeSwipeMode } from '../../components/swipeMath';
import {
  ActionSheetModal,
  confirmMarkEpisodes,
  EpisodeActionsCircleIcon,
  findEpisodeById,
  ListSizeIcon,
} from '../../components/DowncastUI';
import { clampSpeedForMediaType } from '../../engine/downloads/retentionRules';
import { safeDecodeParam } from '../../engine/utils/formatters';
import { hapticSelection } from '../../engine/utils/haptics';
import { shareableEpisodeUrl } from '../../engine/utils/shareUrls';
import {
  episodeBatchScopeLabel,
  episodeListSizeLabel,
} from '../../engine/utils/uiLabels';
import { horizontalSafePadding } from '../../components/layoutMath';
import { useHorizontalSafeArea } from '../../components/safeLayout';
import { DetailMiniPlayer } from '../../components/DetailMiniPlayer';

// The toolbar's background spans the window; its buttons keep this side padding plus the insets.
const TOOLBAR_SIDE_PADDING = 20;
// Above the buttons, and below them when there is no bottom safe area.
const TOOLBAR_VERTICAL_PADDING = 10;

const extractEpisodeId = (ep: Episode) => ep.id;

interface PlaylistEpisodeListRowProps {
  episode: Episode;
  podcast: Podcast | undefined;
  isCurrentEpisode: boolean;
  isPlaying: boolean;
  showDescription: boolean;
  showRemainingTime: boolean;
  effectiveSpeed: number;
  density: RowDensity;
  listSize: EpisodeListSize;
  theme: PineTheme;
  swipeMode: EpisodeSwipeMode;
  canRemoveFromManual: boolean;
  showReorderControls: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onPressPlay: (episodeId: string) => void;
  onPressDetails: (episodeId: string) => void;
  onPressDownloadAction: (episodeId: string) => void;
  onOpenMenu: (episodeId: string) => void;
  onRemoveFromPlaylist: (episodeId: string) => void;
  onMoveEpisode: (episodeId: string, delta: -1 | 1) => void;
}

const PlaylistEpisodeListRow = React.memo(function PlaylistEpisodeListRow({
  episode,
  podcast,
  isCurrentEpisode,
  isPlaying,
  showDescription,
  showRemainingTime,
  effectiveSpeed,
  density,
  listSize,
  theme,
  swipeMode,
  canRemoveFromManual,
  showReorderControls,
  canMoveUp,
  canMoveDown,
  onPressPlay,
  onPressDetails,
  onPressDownloadAction,
  onOpenMenu,
  onRemoveFromPlaylist,
  onMoveEpisode,
}: PlaylistEpisodeListRowProps) {
  const episodeId = episode.id;
  const handlePlay = useCallback(() => onPressPlay(episodeId), [onPressPlay, episodeId]);
  const handleDetails = useCallback(() => onPressDetails(episodeId), [onPressDetails, episodeId]);
  const handleDownload = useCallback(
    () => onPressDownloadAction(episodeId),
    [onPressDownloadAction, episodeId]
  );
  const handleMenu = useCallback(() => onOpenMenu(episodeId), [onOpenMenu, episodeId]);
  const handleRemove = useCallback(
    () => onRemoveFromPlaylist(episodeId),
    [onRemoveFromPlaylist, episodeId]
  );
  const handleMoveUp = useCallback(
    () => onMoveEpisode(episodeId, -1),
    [onMoveEpisode, episodeId]
  );
  const handleMoveDown = useCallback(
    () => onMoveEpisode(episodeId, 1),
    [onMoveEpisode, episodeId]
  );

  const reorderControls = useMemo(
    () =>
      showReorderControls
        ? {
            canMoveUp,
            canMoveDown,
            onMoveUp: handleMoveUp,
            onMoveDown: handleMoveDown,
            onRemove: handleRemove,
          }
        : undefined,
    [showReorderControls, canMoveUp, canMoveDown, handleMoveUp, handleMoveDown, handleRemove]
  );

  return (
    <EpisodeRow
      episode={episode}
      podcast={podcast}
      isCurrentEpisode={isCurrentEpisode}
      isPlaying={isPlaying}
      showPodcastInfo
      showDescription={showDescription}
      showRemainingTime={showRemainingTime}
      effectiveSpeed={effectiveSpeed}
      density={density}
      listSize={listSize}
      theme={theme}
      swipeMode={swipeMode}
      onRemoveFromPlaylist={canRemoveFromManual ? handleRemove : undefined}
      onPressPlay={handlePlay}
      onPressDetails={handleDetails}
      onPressDownloadAction={handleDownload}
      onOpenMenu={handleMenu}
      reorderControls={reorderControls}
    />
  );
});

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
  const listSidePadding = useHorizontalSafeArea();
  const isFocused = useIsFocused();

  const playlist = useFocusGatedStore(isFocused, (s) =>
    s.playlists.find((p) => p.id === playlistId)
  );
  const episodes = useFocusGatedStore(isFocused, (s) => s.episodes);
  const podcasts = useFocusGatedStore(isFocused, (s) => s.podcasts);
  const currentEpisodeId = usePineStore((s) => s.playback.currentEpisodeId);
  const isPlaying = usePineStore((s) => s.playback.isPlaying);
  const defaultPlaybackSpeed = usePineStore((s) => s.settings.defaultPlaybackSpeed);
  const showEpisodeDescriptions = usePineStore(
    (s) => s.settings.showEpisodeDescriptions
  );
  const showRemainingTime = usePineStore((s) => s.settings.showRemainingTime);
  const rowDensity = usePineStore((s) => s.settings.rowDensity);
  const episodeListSize = usePineStore((s) => s.settings.episodeListSize ?? 2);

  const updatePlaylist = usePineStore((s) => s.updatePlaylist);
  const batchMarkEpisodesPlayed = usePineStore((s) => s.batchMarkEpisodesPlayed);
  const batchSetEpisodesLocked = usePineStore((s) => s.batchSetEpisodesLocked);
  const batchDeleteEpisodeDownloads = usePineStore(
    (s) => s.batchDeleteEpisodeDownloads
  );
  const batchDownloadEpisodes = usePineStore((s) => s.batchDownloadEpisodes);
  const cycleEpisodeListSize = usePineStore((s) => s.cycleEpisodeListSize);
  const refreshAllPodcasts = usePineStore((s) => s.refreshAllPodcasts);

  const theme = usePineTheme();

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
          <Text chrome style={{ color: theme.colors.textSecondary, fontSize: 16 }}>Sort</Text>
        </TouchableOpacity>
      ),
    });
  }, [navigation, playlist?.name, theme.colors.textSecondary]);

  const activePlaylistId = playlist?.id ?? '';
  const isManualPlaylist = Boolean(playlist && !playlist.isSmart);
  const playlistSwipeMode: EpisodeSwipeMode = !playlist || !playlist.isSmart
    ? 'manual_playlist'
    : playlist.rules?.downloadStatus === 'downloaded'
      ? 'download_only'
      : playlist.rules?.starred === 'starred' && playlist.rules?.playStatus === 'any'
        ? 'starred'
        : 'episode';

  const handlePlayRowById = useCallback(
    (epId: string) => {
      const state = usePineStore.getState();
      if (state.playback.currentEpisodeId === epId) {
        state.togglePlayPause({ warmVideoLookup: true }).catch(() => {});
        return;
      }
      if (!activePlaylistId) return;
      state.playPlaylist(activePlaylistId, epId, { warmVideoLookup: true }).catch((err) =>
        Alert.alert('Playback Error', err instanceof Error ? err.message : String(err))
      );
    },
    [activePlaylistId]
  );

  const handleDetailsById = useCallback((epId: string) => {
    router.push(`/episode/${encodeURIComponent(epId)}`);
  }, []);

  const handleDownloadRowById = useCallback((epId: string) => {
    const state = usePineStore.getState();
    const ep = findEpisodeById(state.episodes, epId);
    if (!ep) return;
    if (ep.downloadStatus === 'downloading' || ep.downloadStatus === 'queued') {
      state.cancelDownload(ep.id);
    } else {
      state.downloadEpisode(ep.id, { automatic: false }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.toLowerCase().includes('wi-fi')) {
          Alert.alert('Wi-Fi Only Downloads', msg, [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Download Anyway',
              onPress: () =>
                usePineStore
                  .getState()
                  .downloadEpisode(ep.id, {
                    bypassWifiCheck: true,
                    automatic: false,
                  })
                  .catch(() => {}),
            },
          ]);
        } else {
          Alert.alert('Download', msg);
        }
      });
    }
  }, []);

  const handleOpenMenuById = useCallback((epId: string) => {
    setSelectedEpisodeId(epId);
  }, []);

  const handleRemoveFromPlaylistById = useCallback(
    (epId: string) => {
      if (!activePlaylistId) return;
      usePineStore
        .getState()
        .removeEpisodeFromManualPlaylist(activePlaylistId, epId)
        .catch(() => {});
    },
    [activePlaylistId]
  );

  const handleMoveEpisodeById = useCallback(
    (epId: string, delta: -1 | 1) => {
      if (!activePlaylistId) return;
      usePineStore
        .getState()
        .moveEpisodeInManualPlaylistById(activePlaylistId, epId, delta)
        .catch(() => {});
    },
    [activePlaylistId]
  );

  const matchedCount = matchedEpisodes.length;

  const renderPlaylistEpisodeItem = useCallback(
    ({ item, index }: { item: Episode; index: number }) => {
      const pod = podcastsById[item.podcastId];
      const effectiveSpeed = clampSpeedForMediaType(
        pod?.settings.playbackSpeed ?? defaultPlaybackSpeed,
        item.mediaType
      );
      const isCurrent = currentEpisodeId === item.id;
      return (
        <PlaylistEpisodeListRow
          episode={item}
          podcast={pod}
          isCurrentEpisode={isCurrent}
          isPlaying={isCurrent && isPlaying}
          showDescription={showEpisodeDescriptions}
          showRemainingTime={showRemainingTime}
          effectiveSpeed={effectiveSpeed}
          density={rowDensity}
          listSize={episodeListSize}
          theme={theme}
          swipeMode={playlistSwipeMode}
          canRemoveFromManual={isManualPlaylist}
          showReorderControls={reorderMode && isManualPlaylist}
          canMoveUp={index > 0}
          canMoveDown={index < matchedCount - 1}
          onPressPlay={handlePlayRowById}
          onPressDetails={handleDetailsById}
          onPressDownloadAction={handleDownloadRowById}
          onOpenMenu={handleOpenMenuById}
          onRemoveFromPlaylist={handleRemoveFromPlaylistById}
          onMoveEpisode={handleMoveEpisodeById}
        />
      );
    },
    [
      podcastsById,
      defaultPlaybackSpeed,
      currentEpisodeId,
      isPlaying,
      showEpisodeDescriptions,
      showRemainingTime,
      rowDensity,
      episodeListSize,
      theme,
      playlistSwipeMode,
      isManualPlaylist,
      reorderMode,
      matchedCount,
      handlePlayRowById,
      handleDetailsById,
      handleDownloadRowById,
      handleOpenMenuById,
      handleRemoveFromPlaylistById,
      handleMoveEpisodeById,
    ]
  );

  const hasDownloadable = useMemo(
    () =>
      matchedEpisodes.some(
        (e) =>
          !podcastsById[e.podcastId]?.isImportedMedia &&
          (e.downloadStatus === 'not_downloaded' || e.downloadStatus === 'failed')
      ),
    [matchedEpisodes, podcastsById]
  );

  if (!playlist) {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <View style={styles.center}>
          <Text style={{ color: theme.colors.textSecondary }}>Playlist not found.</Text>
        </View>
        <DetailMiniPlayer active={isFocused} atBottomEdge />
      </View>
    );
  }

  const runDeleteAll = () => {
    const deletableIds = matchedEpisodes
      .filter(
        (e) =>
          e.downloadStatus === 'downloaded' &&
          !e.isStarred &&
          e.id !== currentEpisodeId &&
          !podcastsById[e.podcastId]?.isImportedMedia
      )
      .map((e) => e.id);
    if (deletableIds.length === 0) {
      Alert.alert(
        'Nothing to Delete',
        'No unstarred, deletable downloaded episodes in this list.'
      );
      return;
    }
    Alert.alert(
      'Delete All Downloads',
      `Delete local media files for ${deletableIds.length} unstarred ${deletableIds.length === 1 ? 'episode' : 'episodes'} in "${playlist.name}"?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete All',
          style: 'destructive',
          onPress: () => {
            batchDeleteEpisodeDownloads(deletableIds).catch(() => {});
          },
        },
      ]
    );
  };

  const runMarkAll = (played: boolean) => {
    if (matchedEpisodes.length === 0) return;
    const matchedIds = matchedEpisodes.map((e) => e.id);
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
    if (matchedEpisodes.length === 0) return;
    batchSetEpisodesLocked(
      matchedEpisodes.map((e) => e.id),
      locked
    ).catch(() => {});
  };

  const runDownloadAll = async () => {
    const downloadableIds = matchedEpisodes
      .filter(
        (e) =>
          !podcastsById[e.podcastId]?.isImportedMedia &&
          (e.downloadStatus === 'not_downloaded' || e.downloadStatus === 'failed')
      )
      .map((e) => e.id);
    const started = await batchDownloadEpisodes(downloadableIds, false);
    if (started === 0) {
      Alert.alert('Nothing to Download', 'All downloadable episodes in this list are already downloaded or queued.');
    }
  };

  const runShareEpisodeList = () => {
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
    if (matchedEpisodes.length === 0) {
      Alert.alert('Empty Playlist', 'There are no episodes in this playlist yet.');
      return;
    }
    setActionsModalVisible(true);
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
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <FlatList
        contentContainerStyle={listSidePadding}
        data={matchedEpisodes}
        keyExtractor={extractEpisodeId}
        windowSize={7}
        maxToRenderPerBatch={8}
        initialNumToRender={10}
        removeClippedSubviews={Platform.OS === 'android'}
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
        renderItem={renderPlaylistEpisodeItem}
      />

      {/* The now-playing bar sits directly above the toolbar, as it does above the tab bar. */}
      <DetailMiniPlayer active={isFocused} atBottomEdge={false} />

      {/* Exact Downcast Playlist Bottom Toolbar (Screenshots 0, 2, 3, 4) */}
      <View
        style={[
          styles.bottomToolbar,
          horizontalSafePadding(insets, TOOLBAR_SIDE_PADDING),
          {
            backgroundColor: theme.colors.tabBarBackground,
            borderTopColor: theme.colors.separator,
            paddingBottom: Math.max(insets.bottom, TOOLBAR_VERTICAL_PADDING),
          },
        ]}
      >
        <TouchableOpacity
          onPress={handleToggleEdit}
          style={styles.toolbarBtn}
          accessibilityRole="button"
        >
          <Text chrome style={[styles.toolbarEditText, { color: theme.colors.textSecondary }]}>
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
          accessibilityLabel={episodeListSizeLabel(episodeListSize)}
          accessibilityHint="Changes how much of each description shows"
        >
          <ListSizeIcon
            sizeLevel={episodeListSize}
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
        subtitle={episodeBatchScopeLabel(matchedEpisodes.length)}
        items={[
          {
            label: 'Delete All Downloads',
            icon: 'trash-outline',
            destructive: true,
            onPress: runDeleteAll,
          },
          {
            label: 'Mark All Played',
            icon: 'checkmark-done-outline',
            onPress: () => runMarkAll(true),
          },
          {
            label: 'Mark All Unplayed',
            icon: 'radio-button-off-outline',
            onPress: () => runMarkAll(false),
          },
          {
            label: 'Star All',
            icon: 'star',
            onPress: () => runLockAll(true),
          },
          {
            label: 'Unstar All',
            icon: 'star-outline',
            onPress: () => runLockAll(false),
          },
          ...(hasDownloadable
            ? [
                {
                  label: 'Download All',
                  icon: 'cloud-download-outline' as const,
                  onPress: () => runDownloadAll().catch(() => {}),
                },
              ]
            : []),
          {
            label: 'Share Episode List',
            icon: 'share-outline',
            onPress: runShareEpisodeList,
          },
        ]}
        onClose={() => setActionsModalVisible(false)}
        theme={theme}
      />

      <ActionSheetModal
        visible={sortSheetVisible}
        title="Sort Playlist Episodes"
        items={PLAYLIST_SORT_OPTIONS.filter(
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
    paddingTop: TOOLBAR_VERTICAL_PADDING,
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

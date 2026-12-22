import { showRoute } from '../../engine/discovery/previewModel';
import { isSubscribedShow } from '../../engine/library/hiddenShows';
import React, { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Linking,
  Modal,
  Platform,
  RefreshControl,
  ScrollView,
  Share,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text, TextInput } from '../../components/ScaledText';
import { Redirect, router, useIsFocused, useLocalSearchParams, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePineStore } from '../../store/usePineStore';
import { useFocusGatedStore } from '../../components/focusGatedStore';
import { PineTheme, usePineTheme } from '../../theme/theme';
import {
  Episode,
  EpisodeListSize,
  EpisodeSortOrder,
  Podcast,
  RowDensity,
} from '../../models/types';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { BoostZapModal } from '../../components/BoostZapModal';
import {
  ActionSheetModal,
  confirmMarkEpisodes,
  EpisodeActionsCircleIcon,
  findEpisodeById,
  findPodcastById,
  ListSizeIcon,
  SegmentedBar,
  useAppActive,
} from '../../components/DowncastUI';
import { EpisodeRow } from '../../components/EpisodeRow';
import { EpisodeActionSheet } from '../../components/EpisodeActionSheet';
import { closeAllOpenSwipeRows } from '../../components/SwipeToDeleteRow';
import { canDownloadOnCurrentNetwork } from '../../engine/downloads/downloadManager';
import { clampSpeedForMediaType } from '../../engine/downloads/retentionRules';
import { resolvePodcastArtwork } from '../../engine/utils/artwork';
import { safeDecodeParam } from '../../engine/utils/formatters';
import { hapticSelection } from '../../engine/utils/haptics';
import { appendShareUrl, shareableFeedUrl } from '../../engine/utils/shareUrls';
import {
  episodeBatchScopeLabel,
  EpisodeListScope,
  episodeListSizeLabel,
} from '../../engine/utils/uiLabels';
import {
  BacklogIndex,
  countsAsUnplayed,
  getBacklogIndex,
  isBacklogEpisode,
} from '../../engine/library/backlog';
import { buildShowQueueIds } from '../../engine/playback/showQueue';
import { horizontalSafePadding, READABLE_COLUMN } from '../../components/layoutMath';
import { useHorizontalSafeArea } from '../../components/safeLayout';
import { DetailMiniPlayer } from '../../components/DetailMiniPlayer';
import { SuperSearchDivider } from '../../components/SuperSearchDivider';
import { useSuperSearchTerms } from '../../components/useSuperSearch';
import { createSearcher, splitHits } from '../../engine/search/localSearch';
import { canSuperSearchAddMatches } from '../../engine/search/superSearch';

// The toolbar's background spans the window; its buttons keep this side padding plus the insets.
const TOOLBAR_SIDE_PADDING = 20;
// Above the buttons, and below them when there is no bottom safe area.
const TOOLBAR_VERTICAL_PADDING = 10;

type EpisodeFilterTab = EpisodeListScope;

const searchShowEpisodes = createSearcher((ep: Episode) => ({
  title: ep.title,
  body: ep.description,
}));

const extractEpisodeId = (ep: Episode) => ep.id;

interface PodcastEpisodeListRowProps {
  episode: Episode;
  podcast: Podcast;
  showSuperSearchDivider: boolean;
  isCurrentEpisode: boolean;
  isPlaying: boolean;
  showDescription: boolean;
  showRemainingTime: boolean;
  effectiveSpeed: number;
  density: RowDensity;
  listSize: EpisodeListSize;
  theme: PineTheme;
  onPressPlay: (episodeId: string) => void;
  onPressDetails: (episodeId: string) => void;
  onPressDownloadAction: (episodeId: string) => void;
  onOpenMenu: (episodeId: string) => void;
}

const PodcastEpisodeListRow = React.memo(function PodcastEpisodeListRow({
  episode,
  podcast,
  showSuperSearchDivider,
  isCurrentEpisode,
  isPlaying,
  showDescription,
  showRemainingTime,
  effectiveSpeed,
  density,
  listSize,
  theme,
  onPressPlay,
  onPressDetails,
  onPressDownloadAction,
  onOpenMenu,
}: PodcastEpisodeListRowProps) {
  const episodeId = episode.id;
  const handlePlay = useCallback(() => onPressPlay(episodeId), [onPressPlay, episodeId]);
  const handleDetails = useCallback(() => onPressDetails(episodeId), [onPressDetails, episodeId]);
  const handleDownload = useCallback(
    () => onPressDownloadAction(episodeId),
    [onPressDownloadAction, episodeId]
  );
  const handleMenu = useCallback(() => onOpenMenu(episodeId), [onOpenMenu, episodeId]);

  return (
    <>
      {showSuperSearchDivider ? <SuperSearchDivider theme={theme} /> : null}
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
        onPressPlay={handlePlay}
        onPressDetails={handleDetails}
        onPressDownloadAction={handleDownload}
        onOpenMenu={handleMenu}
      />
    </>
  );
});

export default function PodcastDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const podcastId = safeDecodeParam(id);
  const show = usePineStore(s => findPodcastById(s.podcasts, podcastId));
  if (show && !isSubscribedShow(show)) return <Redirect href={showRoute(show)} />;
  return <SubscribedPodcast podcastId={podcastId} />;
}

function SubscribedPodcast({ podcastId }: { podcastId: string }) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const listSidePadding = useHorizontalSafeArea();
  const isFocused = useIsFocused();
  const appActive = useAppActive();

  const podcast = useFocusGatedStore(isFocused, (s) => findPodcastById(s.podcasts, podcastId));
  const episodes = useFocusGatedStore(isFocused, (s) => s.episodes);
  const backlog: BacklogIndex = useFocusGatedStore(isFocused, (s) =>
    getBacklogIndex(s.podcasts, s.episodes)
  );
  const currentEpisodeId = usePineStore((s) => s.playback.currentEpisodeId);
  const isPlaying = usePineStore((s) => s.playback.isPlaying);
  const localEpisodesSort = usePineStore((s) => s.settings.localEpisodesSort);
  const autoRefreshIntervalMinutes = usePineStore(
    (s) => s.settings.autoRefreshIntervalMinutes
  );
  const wifiOnlyRefresh = usePineStore((s) => s.settings.wifiOnlyRefresh);
  const showEpisodeDescriptions = usePineStore(
    (s) => s.settings.showEpisodeDescriptions
  );
  const showRemainingTime = usePineStore((s) => s.settings.showRemainingTime);
  const defaultPlaybackSpeed = usePineStore((s) => s.settings.defaultPlaybackSpeed);
  const rowDensity = usePineStore((s) => s.settings.rowDensity);
  const episodeListSize = usePineStore((s) => s.settings.episodeListSize ?? 2);
  const isRefreshing = usePineStore((s) => Boolean(s.refreshingPodcastIds[podcastId]));

  const refreshPodcast = usePineStore((s) => s.refreshPodcast);
  const refreshPodcastArtwork = usePineStore((s) => s.refreshPodcastArtwork);
  const batchMarkEpisodesPlayed = usePineStore((s) => s.batchMarkEpisodesPlayed);
  const batchSetEpisodesLocked = usePineStore((s) => s.batchSetEpisodesLocked);
  const batchDeleteEpisodeDownloads = usePineStore(
    (s) => s.batchDeleteEpisodeDownloads
  );
  const batchDownloadEpisodes = usePineStore((s) => s.batchDownloadEpisodes);
  const cycleEpisodeListSize = usePineStore((s) => s.cycleEpisodeListSize);
  const updatePodcastSettings = usePineStore((s) => s.updatePodcastSettings);
  const updateGlobalSettings = usePineStore((s) => s.updateGlobalSettings);

  const theme = usePineTheme();

  const [filterTab, setFilterTab] = useState<EpisodeFilterTab>('unplayed');
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string | null>(null);
  const [actionsModalVisible, setActionsModalVisible] = useState(false);
  const [sortSheetVisible, setSortSheetVisible] = useState(false);
  const [batchActionsSheetVisible, setBatchActionsSheetVisible] = useState(false);
  const [infoModalVisible, setInfoModalVisible] = useState(false);
  const [zapModalVisible, setZapModalVisible] = useState(false);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const v4vCheckedPodcastIdRef = useRef<string | null>(null);

  const podcastEpisodes = useMemo(
    () => episodes.filter((e) => e.podcastId === podcastId && !e.isArchived),
    [episodes, podcastId]
  );

  const counts = useMemo(() => {
    let unplayed = 0;
    let downloaded = 0;
    for (const ep of podcastEpisodes) {
      if (countsAsUnplayed(ep, backlog)) unplayed++;
      if (ep.downloadStatus === 'downloaded') downloaded++;
    }
    return { unplayed, all: podcastEpisodes.length, downloaded };
  }, [podcastEpisodes, backlog]);

  const sortOrder: EpisodeSortOrder = podcast?.isImportedMedia
    ? localEpisodesSort === 'date_asc'
      ? 'oldest_first'
      : 'newest_first'
    : podcast?.settings.episodeSortOrder ?? 'newest_first';
  const sortedPodcastEpisodes = useMemo(() => {
    return [...podcastEpisodes].sort((a, b) => {
      switch (sortOrder) {
        case 'oldest_first':
          return (a.pubDate || a.addedAt) - (b.pubDate || b.addedAt);
        case 'shortest_first':
          return (
            (a.durationMs || Number.MAX_SAFE_INTEGER) -
            (b.durationMs || Number.MAX_SAFE_INTEGER)
          );
        case 'longest_first':
          return b.durationMs - a.durationMs;
        case 'newest_first':
        default:
          return (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt);
      }
    });
  }, [podcastEpisodes, sortOrder]);

  const inTabEpisodes = useMemo(
    () =>
      sortedPodcastEpisodes.filter((ep) => {
        if (filterTab === 'unplayed' && !countsAsUnplayed(ep, backlog)) return false;
        if (filterTab === 'downloaded' && ep.downloadStatus !== 'downloaded') return false;
        return true;
      }),
    [sortedPodcastEpisodes, filterTab, backlog]
  );

  const directEpisodeMatches = useMemo(
    () =>
      deferredSearchQuery.trim()
        ? searchShowEpisodes(inTabEpisodes, deferredSearchQuery, { order: 'original' }).map(
            (h) => h.item
          )
        : inTabEpisodes,
    [inTabEpisodes, deferredSearchQuery]
  );

  const superSearchTerms = useSuperSearchTerms(
    searchQuery,
    canSuperSearchAddMatches(inTabEpisodes.length, directEpisodeMatches.length)
  );

  // Direct matches drive counts and batch actions; Super Search matches are only listed.
  const episodeMatches = useMemo(() => {
    if (!deferredSearchQuery.trim() || superSearchTerms.length === 0) {
      return { direct: directEpisodeMatches, related: [] as Episode[] };
    }
    return splitHits(
      searchShowEpisodes(inTabEpisodes, deferredSearchQuery, {
        extraTerms: superSearchTerms,
        order: 'original',
      })
    );
  }, [inTabEpisodes, directEpisodeMatches, deferredSearchQuery, superSearchTerms]);
  const filteredEpisodes: Episode[] = episodeMatches.direct;
  // Bulk actions always scope to the live `searchQuery`, never a lagging `deferredSearchQuery`.
  const getLiveFilteredEpisodes = useCallback((): Episode[] => {
    const trimmedLive = searchQuery.trim();
    if (trimmedLive === deferredSearchQuery.trim()) return filteredEpisodes;
    if (!trimmedLive) return inTabEpisodes;
    return splitHits(searchShowEpisodes(inTabEpisodes, searchQuery, { order: 'original' })).direct;
  }, [searchQuery, deferredSearchQuery, filteredEpisodes, inTabEpisodes]);
  const batchScopeEpisodes = useMemo(
    () => (batchActionsSheetVisible ? getLiveFilteredEpisodes() : filteredEpisodes),
    [batchActionsSheetVisible, getLiveFilteredEpisodes, filteredEpisodes]
  );
  const hasDownloadable = useMemo(
    () =>
      !podcast?.isImportedMedia &&
      batchScopeEpisodes.some(
        (e) => e.downloadStatus === 'not_downloaded' || e.downloadStatus === 'failed'
      ),
    [podcast?.isImportedMedia, batchScopeEpisodes]
  );
  const listedEpisodes = useMemo(
    () => [...episodeMatches.direct, ...episodeMatches.related],
    [episodeMatches]
  );
  const firstSuperSearchId = episodeMatches.related[0]?.id;

  // Fall back to episode-level <podcast:value> if a V4V show sets value tags per-episode instead of on <channel>
  const effectiveShowValueBlock = useMemo(
    () =>
      podcast?.valueBlock ??
      sortedPodcastEpisodes.find((e) => Boolean(e.valueBlock))?.valueBlock,
    [podcast?.valueBlock, sortedPodcastEpisodes]
  );

  // One-time silent refresh when opening a show with no cached V4V block so pre-v4 subscriptions
  // bypass stale HTTP 304 caches and populate <podcast:value> automatically (respects Manual Only & Wi-Fi Only).
  useEffect(() => {
    if (!podcast || podcast.isImportedMedia || effectiveShowValueBlock) return;
    if (autoRefreshIntervalMinutes <= 0) return;
    if (v4vCheckedPodcastIdRef.current === podcast.id) return;
    v4vCheckedPodcastIdRef.current = podcast.id;
    let cancelled = false;
    canDownloadOnCurrentNetwork(wifiOnlyRefresh)
      .then((net) => {
        if (!cancelled && net.allowed) {
          refreshPodcast(podcast.id, false).catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    podcast,
    effectiveShowValueBlock,
    autoRefreshIntervalMinutes,
    wifiOnlyRefresh,
    refreshPodcast,
  ]);

  const sortedPodcastEpisodesRef = useRef(sortedPodcastEpisodes);
  useEffect(() => {
    sortedPodcastEpisodesRef.current = sortedPodcastEpisodes;
  }, [sortedPodcastEpisodes]);

  const handlePlayEpisodeById = useCallback((epId: string) => {
    const state = usePineStore.getState();
    if (state.playback.currentEpisodeId === epId) {
      state.togglePlayPause({ warmVideoLookup: true }).catch(() => {});
      return;
    }
    const queueIds = buildShowQueueIds(
      sortedPodcastEpisodesRef.current,
      epId,
      getBacklogIndex(state.podcasts, state.episodes)
    );
    state.playEpisode(epId, { playlistId: null, queueIds, warmVideoLookup: true }).catch((err) =>
      Alert.alert('Playback Error', err instanceof Error ? err.message : String(err))
    );
  }, []);

  const handleDetailsById = useCallback((epId: string) => {
    router.push(`/episode/${encodeURIComponent(epId)}`);
  }, []);

  const handleDownloadById = useCallback((epId: string) => {
    const state = usePineStore.getState();
    const ep = findEpisodeById(state.episodes, epId);
    if (!ep) return;
    if (ep.downloadStatus === 'downloading' || ep.downloadStatus === 'queued') {
      state.cancelDownload(ep.id);
      return;
    }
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
        Alert.alert('Download Error', msg);
      }
    });
  }, []);

  const handleOpenMenuById = useCallback((epId: string) => {
    setSelectedEpisodeId(epId);
  }, []);

  const audioEffectiveSpeed = clampSpeedForMediaType(
    podcast?.settings.playbackSpeed ?? defaultPlaybackSpeed,
    'audio'
  );
  const videoEffectiveSpeed = clampSpeedForMediaType(
    podcast?.settings.playbackSpeed ?? defaultPlaybackSpeed,
    'video'
  );

  const renderEpisodeItem = useCallback(
    ({ item }: { item: Episode }) => {
      if (!podcast) return null;
      const isCurrent = currentEpisodeId === item.id;
      return (
        <PodcastEpisodeListRow
          episode={item}
          podcast={podcast}
          showSuperSearchDivider={item.id === firstSuperSearchId}
          isCurrentEpisode={isCurrent}
          isPlaying={isCurrent && isPlaying}
          showDescription={showEpisodeDescriptions}
          showRemainingTime={showRemainingTime}
          effectiveSpeed={
            item.mediaType === 'video' ? videoEffectiveSpeed : audioEffectiveSpeed
          }
          density={rowDensity}
          listSize={episodeListSize}
          theme={theme}
          onPressPlay={handlePlayEpisodeById}
          onPressDetails={handleDetailsById}
          onPressDownloadAction={handleDownloadById}
          onOpenMenu={handleOpenMenuById}
        />
      );
    },
    [
      podcast,
      currentEpisodeId,
      isPlaying,
      firstSuperSearchId,
      showEpisodeDescriptions,
      showRemainingTime,
      audioEffectiveSpeed,
      videoEffectiveSpeed,
      rowDensity,
      episodeListSize,
      theme,
      handlePlayEpisodeById,
      handleDetailsById,
      handleDownloadById,
      handleOpenMenuById,
    ]
  );

  const hasShowActions = Boolean(podcast && !podcast.isImportedMedia);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: podcast?.title ?? 'Podcast',
      headerRight: () => (
        <View style={styles.headerRight}>
          {hasShowActions ? (
            <TouchableOpacity
              onPress={() => setActionsModalVisible(true)}
              hitSlop={6}
              style={styles.headerBtn}
              accessibilityRole="button"
              accessibilityLabel="Podcast actions"
            >
              <Ionicons name="ellipsis-horizontal-circle-outline" size={22} color={theme.colors.accent} />
            </TouchableOpacity>
          ) : null}
          <TouchableOpacity
            onPress={() => router.push(`/podcast/${encodeURIComponent(podcastId)}/settings`)}
            hitSlop={6}
            style={styles.headerBtn}
            accessibilityRole="button"
            accessibilityLabel="Podcast Settings"
          >
            <Ionicons name="settings-outline" size={21} color={theme.colors.accent} />
          </TouchableOpacity>
        </View>
      ),
    });
  }, [navigation, podcast?.title, hasShowActions, podcastId, theme]);

  if (!podcast) {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <View style={styles.center}>
          <Text style={{ color: theme.colors.textSecondary }}>Podcast not found.</Text>
        </View>
        <DetailMiniPlayer active={isFocused} atBottomEdge />
      </View>
    );
  }

  const artUri = resolvePodcastArtwork(podcast);

  const handlePullRefresh = async () => {
    setPullRefreshing(true);
    try {
      await refreshPodcast(podcastId, true);
    } finally {
      setPullRefreshing(false);
    }
  };

  const isBacklog = (ep: Episode) => isBacklogEpisode(ep, backlog);

  const confirmMarkVisible = (played: boolean) => {
    const targets = getLiveFilteredEpisodes();
    confirmMarkEpisodes(
      targets,
      played,
      () => batchMarkEpisodesPlayed(targets.map((e) => e.id), played),
      isBacklog
    );
  };

  const runDeleteAllDownloads = () => {
    const targets = getLiveFilteredEpisodes();
    const deletableIds = podcast.isImportedMedia
      ? []
      : targets
          .filter(
            (e) =>
              e.downloadStatus === 'downloaded' &&
              !e.isStarred &&
              e.id !== currentEpisodeId
          )
          .map((e) => e.id);
    if (deletableIds.length === 0) {
      Alert.alert(
        'Nothing to Delete',
        'No unstarred, deletable downloaded episodes here.'
      );
      return;
    }
    Alert.alert(
      'Delete All Downloads',
      `Delete ${deletableIds.length} unstarred downloaded ${deletableIds.length === 1 ? 'episode' : 'episodes'}?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete All',
          style: 'destructive',
          onPress: () => batchDeleteEpisodeDownloads(deletableIds).catch(() => {}),
        },
      ]
    );
  };

  const handleShareShow = () => {
    Share.share({
      title: podcast.title,
      message: appendShareUrl(podcast.title, shareableFeedUrl(podcast)),
    }).catch(() => {});
  };

  const handleDownloadLatestUnplayed = () => {
    const latest = podcastEpisodes
      .filter((e) => countsAsUnplayed(e, backlog) && e.downloadStatus === 'not_downloaded')
      .sort((a, b) => b.pubDate - a.pubDate)[0];
    if (!latest) {
      Alert.alert('Nothing to Download', 'All unplayed episodes are already downloaded.');
      return;
    }
    handleDownloadById(latest.id);
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <FlatList
        contentContainerStyle={listSidePadding}
        data={listedEpisodes}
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
        ListHeaderComponent={
          <View>
            {/* Compact Downcast Podcast Summary Header */}
            <View
              style={[
                styles.showHeader,
                {
                  backgroundColor: theme.colors.surfaceElevated,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
            >
              <PodcastArtwork
                uri={artUri}
                title={podcast.title}
                size={68}
                radius={9}
                theme={theme}
                isImportedMedia={podcast.isImportedMedia}
              />
              <View style={styles.showHeaderText}>
                <Text
                  numberOfLines={2}
                  style={[styles.showTitle, { color: theme.colors.text }]}
                >
                  {podcast.title}
                </Text>
                <Text
                  numberOfLines={1}
                  style={[styles.showAuthor, { color: theme.colors.textSecondary }]}
                >
                  {podcast.author || 'Unknown Author'}
                </Text>
                <View style={styles.showQuickActions}>
                  {effectiveShowValueBlock ? (
                    <TouchableOpacity
                      onPress={() => setZapModalVisible(true)}
                      style={[
                        styles.chipBtn,
                        styles.zapChipBtn,
                      ]}
                      accessibilityRole="button"
                      accessibilityLabel="Zap Podcast via Lightning"
                    >
                      <Ionicons name="flash" size={14} color="#F59E0B" />
                      <Text chrome style={[styles.chipBtnText, { color: '#F59E0B', fontWeight: '700' }]}>
                        Zap
                      </Text>
                    </TouchableOpacity>
                  ) : null}

                  <TouchableOpacity
                    onPress={() => setInfoModalVisible(true)}
                    accessibilityRole="button"
                    style={[
                      styles.chipBtn,
                      { backgroundColor: theme.colors.surfaceHighlight },
                    ]}
                  >
                    <Ionicons
                      name="information-circle-outline"
                      size={14}
                      color={theme.colors.accent}
                    />
                    <Text chrome style={[styles.chipBtnText, { color: theme.colors.text }]}>
                      Show Info
                    </Text>
                  </TouchableOpacity>

                  {!podcast.isImportedMedia ? (
                    <TouchableOpacity
                      onPress={() => refreshPodcast(podcastId, true).catch(() => {})}
                      disabled={isRefreshing}
                      accessibilityRole="button"
                      accessibilityLabel="Refresh feed"
                      accessibilityState={{ disabled: isRefreshing, busy: isRefreshing }}
                      style={[
                        styles.chipBtn,
                        { backgroundColor: theme.colors.surfaceHighlight },
                      ]}
                    >
                      {isRefreshing ? (
                        <ActivityIndicator
                          animating={isFocused && appActive}
                          size={12}
                          color={theme.colors.accent}
                        />
                      ) : (
                        <Ionicons name="refresh" size={13} color={theme.colors.accent} />
                      )}
                      <Text chrome style={[styles.chipBtnText, { color: theme.colors.text }]}>
                        Refresh
                      </Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
              </View>
            </View>

            {/* Downcast Filter Segmented Bar + Episode Search */}
            <View
              style={[
                styles.controlsWrap,
                {
                  backgroundColor: theme.colors.headerBackground,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
            >
              <SegmentedBar<EpisodeFilterTab>
                value={filterTab}
                onChange={setFilterTab}
                theme={theme}
                options={[
                  { value: 'unplayed', label: `Unplayed (${counts.unplayed})` },
                  { value: 'all', label: `All (${counts.all})` },
                  { value: 'downloaded', label: `Downloaded (${counts.downloaded})` },
                ]}
              />

              <View
                style={[
                  styles.searchWrap,
                  { backgroundColor: theme.colors.surfaceHighlight },
                ]}
              >
                <Ionicons name="search" size={14} color={theme.colors.textTertiary} />
                <TextInput
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  placeholder="Search episodes in this show"
                  accessibilityLabel="Search episodes in this show"
                  placeholderTextColor={theme.colors.textTertiary}
                  style={[styles.searchInput, { color: theme.colors.text }]}
                  clearButtonMode="while-editing"
                />
              </View>
            </View>
          </View>
        }
        ListEmptyComponent={
          <View style={styles.emptyList}>
            <Text style={[styles.emptyListTitle, { color: theme.colors.textSecondary }]}>
              {filterTab === 'unplayed'
                ? 'All caught up! No unplayed episodes.'
                : filterTab === 'downloaded'
                  ? 'No downloaded episodes for this show.'
                  : 'No episodes match your filter.'}
            </Text>
            {filterTab !== 'all' && counts.all > 0 ? (
              <TouchableOpacity
                onPress={() => setFilterTab('all')}
                accessibilityRole="button"
                style={[styles.showAllBtn, { borderColor: theme.colors.accent }]}
              >
                <Text style={{ color: theme.colors.accent, fontWeight: '600', fontSize: 13 }}>
                  Browse All {counts.all} Episodes
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>
        }
        renderItem={renderEpisodeItem}
      />

      {/* The now-playing bar sits directly above the toolbar, as it does above the tab bar. */}
      <DetailMiniPlayer active={isFocused} atBottomEdge={false} />

      {/* Exact Downcast Bottom Toolbar on Podcast Detail too */}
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
          onPress={() => setSortSheetVisible(true)}
          style={styles.toolbarBtn}
          accessibilityRole="button"
          accessibilityLabel="Sort episodes"
        >
          <Text chrome style={[styles.toolbarEditText, { color: theme.colors.textSecondary }]}>
            Sort
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => {
            if (getLiveFilteredEpisodes().length === 0) {
              Alert.alert('No Episodes', 'No episodes in the current view.');
              return;
            }
            setBatchActionsSheetVisible(true);
          }}
          style={styles.toolbarBtn}
          accessibilityRole="button"
          accessibilityLabel="Episode Actions"
        >
          <EpisodeActionsCircleIcon size={27} color={theme.colors.textSecondary} />
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => {
            hapticSelection();
            cycleEpisodeListSize().catch(() => {});
          }}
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
      </View>

      <EpisodeActionSheet
        episodeId={selectedEpisodeId}
        visible={Boolean(selectedEpisodeId)}
        onClose={() => setSelectedEpisodeId(null)}
        theme={theme}
      />

      {effectiveShowValueBlock ? (
        <BoostZapModal
          visible={zapModalVisible}
          onClose={() => setZapModalVisible(false)}
          valueBlock={effectiveShowValueBlock}
          podcastTitle={podcast.title}
          feedUrl={podcast.feedUrl}
          zapTarget="podcast"
          theme={theme}
        />
      ) : null}

      {/* Sort sheet: the toolbar "Sort" button holds only sort orders */}
      <ActionSheetModal
        visible={sortSheetVisible}
        title="Sort Episodes"
        items={
          podcast.isImportedMedia
            ? [
                {
                  label: 'Newest First',
                  icon: 'arrow-down-outline',
                  selected: localEpisodesSort === 'date_desc',
                  onPress: () => updateGlobalSettings({ localEpisodesSort: 'date_desc' }),
                },
                {
                  label: 'Oldest First',
                  icon: 'arrow-up-outline',
                  selected: localEpisodesSort === 'date_asc',
                  onPress: () => updateGlobalSettings({ localEpisodesSort: 'date_asc' }),
                },
              ]
            : [
                {
                  label: 'Newest First',
                  icon: 'arrow-down-outline',
                  selected: podcast.settings.episodeSortOrder === 'newest_first',
                  onPress: () =>
                    updatePodcastSettings(podcastId, { episodeSortOrder: 'newest_first' }),
                },
                {
                  label: 'Oldest First',
                  icon: 'arrow-up-outline',
                  selected: podcast.settings.episodeSortOrder === 'oldest_first',
                  onPress: () =>
                    updatePodcastSettings(podcastId, { episodeSortOrder: 'oldest_first' }),
                },
                {
                  label: 'Shortest First',
                  icon: 'hourglass-outline',
                  selected: podcast.settings.episodeSortOrder === 'shortest_first',
                  onPress: () =>
                    updatePodcastSettings(podcastId, { episodeSortOrder: 'shortest_first' }),
                },
                {
                  label: 'Longest First',
                  icon: 'time-outline',
                  selected: podcast.settings.episodeSortOrder === 'longest_first',
                  onPress: () =>
                    updatePodcastSettings(podcastId, { episodeSortOrder: 'longest_first' }),
                },
              ]
        }
        onClose={() => setSortSheetVisible(false)}
        theme={theme}
      />

      {/* Show actions sheet (header "…" button); bulk episode actions live on bottom (≡) */}
      <ActionSheetModal
        visible={actionsModalVisible && !podcast.isImportedMedia}
        title={podcast.title}
        items={[
          {
            label: 'Download Latest Unplayed Episode',
            icon: 'cloud-download-outline',
            onPress: handleDownloadLatestUnplayed,
          },
          {
            label: 'Refresh Artwork',
            icon: 'image-outline',
            onPress: () => {
              refreshPodcastArtwork(podcastId)
                .then((res) =>
                  Alert.alert(
                    'Artwork Refreshed',
                    res.updated
                      ? `Updated show artwork for "${podcast.title}".`
                      : `No new artwork found for "${podcast.title}".`
                  )
                )
                .catch((err) =>
                  Alert.alert(
                    'Artwork Refresh Error',
                    err instanceof Error ? err.message : String(err)
                  )
                );
            },
          },
          {
            label: 'Share Podcast',
            icon: 'share-outline',
            onPress: handleShareShow,
          },
        ]}
        onClose={() => setActionsModalVisible(false)}
        theme={theme}
      />

      {/* Batch Episode Actions sheet for the current tab/search view */}
      <ActionSheetModal
        visible={batchActionsSheetVisible}
        title="Episode Actions"
        subtitle={episodeBatchScopeLabel(
          batchScopeEpisodes.length,
          filterTab,
          searchQuery.trim().length > 0
        )}
        items={[
          ...(!podcast.isImportedMedia
            ? [
                {
                  label: 'Delete All Downloads',
                  icon: 'trash-outline' as const,
                  destructive: true,
                  onPress: runDeleteAllDownloads,
                },
              ]
            : []),
          {
            label: 'Mark All Played',
            icon: 'checkmark-done-outline',
            onPress: () => confirmMarkVisible(true),
          },
          {
            label: 'Mark All Unplayed',
            icon: 'radio-button-off-outline',
            onPress: () => confirmMarkVisible(false),
          },
          {
            label: 'Star All',
            icon: 'star',
            onPress: () =>
              batchSetEpisodesLocked(
                getLiveFilteredEpisodes().map((e) => e.id),
                true
              ).catch(() => {}),
          },
          {
            label: 'Unstar All',
            icon: 'star-outline',
            onPress: () =>
              batchSetEpisodesLocked(
                getLiveFilteredEpisodes().map((e) => e.id),
                false
              ).catch(() => {}),
          },
          ...(hasDownloadable
            ? [
                {
                  label: 'Download All',
                  icon: 'cloud-download-outline' as const,
                  onPress: () => {
                    const downloadableIds = podcast.isImportedMedia
                      ? []
                      : getLiveFilteredEpisodes()
                          .filter(
                            (e) =>
                              e.downloadStatus === 'not_downloaded' ||
                              e.downloadStatus === 'failed'
                          )
                          .map((e) => e.id);
                    batchDownloadEpisodes(downloadableIds, false).catch(() => {});
                  },
                },
              ]
            : []),
        ]}
        onClose={() => setBatchActionsSheetVisible(false)}
        theme={theme}
      />

      {/* Show Info Modal */}
      <Modal
        visible={infoModalVisible}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setInfoModalVisible(false)}
      >
        {infoModalVisible ? (
        <View
          style={[
            styles.modalContainer,
            { backgroundColor: theme.colors.background },
            horizontalSafePadding(insets),
          ]}
        >
          <View
            style={[
              styles.modalHeader,
              {
                backgroundColor: theme.colors.headerBackground,
                borderBottomColor: theme.colors.separator,
              },
            ]}
          >
            <Text chrome style={[styles.modalTitle, { color: theme.colors.text }]}>
              Podcast Information
            </Text>
            <TouchableOpacity
              onPress={() => setInfoModalVisible(false)}
              accessibilityRole="button"
            >
              <Text chrome style={{ color: theme.colors.accent, fontSize: 16, fontWeight: '600' }}>
                Done
              </Text>
            </TouchableOpacity>
          </View>
          <ScrollView contentContainerStyle={[{ padding: 18 }, READABLE_COLUMN]}>
            <View style={{ alignItems: 'center', marginBottom: 16 }}>
              <PodcastArtwork
                uri={artUri}
                title={podcast.title}
                size={132}
                radius={14}
                theme={theme}
                isImportedMedia={podcast.isImportedMedia}
              />
              <Text
                style={[
                  styles.infoTitle,
                  { color: theme.colors.text, marginTop: 12, textAlign: 'center' },
                ]}
              >
                {podcast.title}
              </Text>
              <Text style={{ color: theme.colors.textSecondary, marginTop: 4 }}>
                {podcast.author}
              </Text>
            </View>
            <Text
              style={{
                color: theme.colors.text,
                fontSize: 14.5,
                lineHeight: 21,
                marginBottom: 16,
              }}
            >
              {podcast.description || 'No description provided.'}
            </Text>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12, marginBottom: 4 }}>
              FEED URL
            </Text>
            <Text
              selectable
              style={{ color: theme.colors.text, fontSize: 13, marginBottom: 16 }}
            >
              {podcast.feedUrl}
            </Text>
            {podcast.link ? (
              <TouchableOpacity
                onPress={() => Linking.openURL(podcast.link!).catch(() => {})}
                accessibilityRole="link"
                style={[styles.linkBtn, { borderColor: theme.colors.accent }]}
              >
                <Ionicons name="globe-outline" size={16} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.accent, fontWeight: '600' }}>
                  Open Podcast Website
                </Text>
              </TouchableOpacity>
            ) : null}
            {podcast.fundingUrl ? (
              <TouchableOpacity
                onPress={() => Linking.openURL(podcast.fundingUrl!).catch(() => {})}
                accessibilityRole="link"
                style={[
                  styles.linkBtn,
                  { borderColor: theme.colors.accent, marginTop: 10 },
                ]}
              >
                <Ionicons name="heart-outline" size={16} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.accent, fontWeight: '600' }}>
                  {podcast.fundingLabel || 'Support This Podcast'}
                </Text>
              </TouchableOpacity>
            ) : null}
          </ScrollView>
        </View>
        ) : null}
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  headerBtn: { padding: 6 },
  showHeader: {
    flexDirection: 'row',
    padding: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  showHeaderText: {
    flex: 1,
    marginLeft: 12,
    justifyContent: 'center',
  },
  showTitle: { fontSize: 16, fontWeight: '700' },
  showAuthor: { fontSize: 13, marginTop: 2 },
  showQuickActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 8,
  },
  chipBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  zapChipBtn: {
    backgroundColor: 'rgba(245, 158, 11, 0.2)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(245, 158, 11, 0.5)',
    paddingHorizontal: 10,
  },
  chipBtnText: { fontSize: 12, fontWeight: '600' },
  controlsWrap: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 8,
    paddingHorizontal: 10,
    minHeight: 32,
    gap: 6,
  },
  searchInput: { flex: 1, fontSize: 13.5, paddingVertical: 0 },
  emptyList: {
    alignItems: 'center',
    paddingVertical: 48,
    paddingHorizontal: 24,
  },
  emptyListTitle: { fontSize: 14, textAlign: 'center' },
  showAllBtn: {
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  modalContainer: { flex: 1 },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  // Takes the room Done leaves, and wraps: Done always stays on screen.
  modalTitle: { fontSize: 17, fontWeight: '700', flex: 1 },
  infoTitle: { fontSize: 19, fontWeight: '700' },
  linkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 11,
    borderRadius: 9,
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

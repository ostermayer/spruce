import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActionSheetIOS,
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
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { Episode, EpisodeSortOrder } from '../../models/types';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { BoostZapModal } from '../../components/BoostZapModal';
import {
  ActionSheetModal,
  confirmMarkEpisodes,
  EpisodeActionsCircleIcon,
  ListSizeIcon,
  SegmentedBar,
} from '../../components/DowncastUI';
import { EpisodeRow } from '../../components/EpisodeRow';
import { EpisodeActionSheet } from '../../components/EpisodeActionSheet';
import { closeAllOpenSwipeRows } from '../../components/SwipeToDeleteRow';
import { canDownloadOnCurrentNetwork } from '../../engine/downloads/downloadManager';
import { resolveEffectivePlaybackRules } from '../../engine/downloads/retentionRules';
import { resolvePodcastArtwork } from '../../engine/utils/artwork';
import { safeDecodeParam } from '../../engine/utils/formatters';
import { hapticSelection } from '../../engine/utils/haptics';
import { appendShareUrl, shareableFeedUrl } from '../../engine/utils/shareUrls';
import { episodeListSizeLabel } from '../../engine/utils/uiLabels';
import {
  BacklogIndex,
  countsAsUnplayed,
  getBacklogIndex,
  isBacklogEpisode,
} from '../../engine/library/backlog';
import { horizontalSafePadding, READABLE_COLUMN } from '../../components/layoutMath';
import { SuperSearchDivider } from '../../components/SuperSearchDivider';
import { useSuperSearchTerms } from '../../components/useSuperSearch';
import { createSearcher, splitHits } from '../../engine/search/localSearch';

type EpisodeFilterTab = 'unplayed' | 'all' | 'downloaded';

const searchShowEpisodes = createSearcher((ep: Episode) => ({
  title: ep.title,
  body: ep.description,
}));

export default function PodcastDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const podcastId = safeDecodeParam(id);
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();

  const podcast = usePineStore((s) => s.podcasts.find((p) => p.id === podcastId));
  const episodes = usePineStore((s) => s.episodes);
  const backlog: BacklogIndex = usePineStore((s) => getBacklogIndex(s.podcasts, s.episodes));
  const settings = usePineStore((s) => s.settings);
  const playback = usePineStore((s) => s.playback);
  const isRefreshing = usePineStore((s) => Boolean(s.refreshingPodcastIds[podcastId]));

  const refreshPodcast = usePineStore((s) => s.refreshPodcast);
  const refreshPodcastArtwork = usePineStore((s) => s.refreshPodcastArtwork);
  const playEpisode = usePineStore((s) => s.playEpisode);
  const togglePlayPause = usePineStore((s) => s.togglePlayPause);
  const downloadEpisode = usePineStore((s) => s.downloadEpisode);
  const cancelDownload = usePineStore((s) => s.cancelDownload);
  const markAllEpisodesPlayed = usePineStore((s) => s.markAllEpisodesPlayed);
  const batchMarkEpisodesPlayed = usePineStore((s) => s.batchMarkEpisodesPlayed);
  const batchSetEpisodesLocked = usePineStore((s) => s.batchSetEpisodesLocked);
  const batchDeleteEpisodeDownloads = usePineStore(
    (s) => s.batchDeleteEpisodeDownloads
  );
  const batchDownloadEpisodes = usePineStore((s) => s.batchDownloadEpisodes);
  const cycleEpisodeListSize = usePineStore((s) => s.cycleEpisodeListSize);
  const updatePodcastSettings = usePineStore((s) => s.updatePodcastSettings);
  const updateGlobalSettings = usePineStore((s) => s.updateGlobalSettings);

  const theme = usePineTheme(settings.theme);

  const [filterTab, setFilterTab] = useState<EpisodeFilterTab>('unplayed');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string | null>(null);
  const [actionsModalVisible, setActionsModalVisible] = useState(false);
  const [sortSheetVisible, setSortSheetVisible] = useState(false);
  const [batchActionsSheetVisible, setBatchActionsSheetVisible] = useState(false);
  const [infoModalVisible, setInfoModalVisible] = useState(false);
  const [zapModalVisible, setZapModalVisible] = useState(false);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const v4vCheckedPodcastIdRef = useRef<string | null>(null);
  const superSearchTerms = useSuperSearchTerms(searchQuery);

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

  const sortedPodcastEpisodes = useMemo(() => {
    const sortOrder: EpisodeSortOrder = podcast?.isImportedMedia
      ? settings.localEpisodesSort === 'date_asc'
        ? 'oldest_first'
        : 'newest_first'
      : podcast?.settings.episodeSortOrder ?? 'newest_first';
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
  }, [
    podcastEpisodes,
    podcast?.isImportedMedia,
    podcast?.settings.episodeSortOrder,
    settings.localEpisodesSort,
  ]);

  // Direct matches drive counts and batch actions; Super Search matches are only listed.
  const episodeMatches = useMemo(() => {
    const inTab = sortedPodcastEpisodes.filter((ep) => {
      if (filterTab === 'unplayed' && !countsAsUnplayed(ep, backlog)) return false;
      if (filterTab === 'downloaded' && ep.downloadStatus !== 'downloaded') return false;
      return true;
    });
    if (!searchQuery.trim()) return { direct: inTab, related: [] as Episode[] };
    return splitHits(
      searchShowEpisodes(inTab, searchQuery, { extraTerms: superSearchTerms, order: 'original' })
    );
  }, [sortedPodcastEpisodes, filterTab, searchQuery, superSearchTerms, backlog]);
  const filteredEpisodes: Episode[] = episodeMatches.direct;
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
    if (settings.autoRefreshIntervalMinutes <= 0) return;
    if (v4vCheckedPodcastIdRef.current === podcast.id) return;
    v4vCheckedPodcastIdRef.current = podcast.id;
    let cancelled = false;
    canDownloadOnCurrentNetwork(settings.wifiOnlyRefresh)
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
    settings.autoRefreshIntervalMinutes,
    settings.wifiOnlyRefresh,
    refreshPodcast,
  ]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: podcast?.title ?? 'Podcast',
      headerRight: () => (
        <View style={styles.headerRight}>
          <TouchableOpacity
            onPress={() => setActionsModalVisible(true)}
            hitSlop={6}
            style={styles.headerBtn}
            accessibilityRole="button"
            accessibilityLabel="Podcast actions"
          >
            <Ionicons name="ellipsis-horizontal-circle-outline" size={22} color={theme.colors.accent} />
          </TouchableOpacity>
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
  }, [navigation, podcast?.title, podcastId, theme]);

  if (!podcast) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.background }]}>
        <Text style={{ color: theme.colors.textSecondary }}>Podcast not found.</Text>
      </View>
    );
  }

  const artUri = resolvePodcastArtwork(podcast);

  const handlePlayEpisode = (ep: Episode) => {
    if (playback.currentEpisodeId === ep.id) {
      togglePlayPause().catch(() => {});
      return;
    }
    const queueIds = sortedPodcastEpisodes
      .filter((item) => item.id === ep.id || !item.isPlayed)
      .map((item) => item.id);
    playEpisode(ep.id, { playlistId: null, queueIds }).catch((err) =>
      Alert.alert('Playback Error', err instanceof Error ? err.message : String(err))
    );
  };

  const handleDownloadAction = (ep: Episode) => {
    if (ep.downloadStatus === 'downloading' || ep.downloadStatus === 'queued') {
      cancelDownload(ep.id);
      return;
    }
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
        Alert.alert('Download Error', msg);
      }
    });
  };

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
    confirmMarkEpisodes(
      filteredEpisodes,
      played,
      () => batchMarkEpisodesPlayed(filteredEpisodes.map((e) => e.id), played),
      isBacklog
    );
  };

  const confirmMarkWholeShow = (played: boolean) => {
    // Match the store, which marks archived episodes of the show too.
    const showEpisodes = episodes.filter((e) => e.podcastId === podcastId);
    confirmMarkEpisodes(
      showEpisodes,
      played,
      () => markAllEpisodesPlayed(podcastId, played),
      isBacklog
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
    handleDownloadAction(latest);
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
        data={listedEpisodes}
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
                      <Text style={[styles.chipBtnText, { color: '#F59E0B', fontWeight: '700' }]}>
                        Zap
                      </Text>
                    </TouchableOpacity>
                  ) : null}

                  <TouchableOpacity
                    onPress={() => setInfoModalVisible(true)}
                    accessibilityRole="button"
                    style={[
                      styles.chipBtn,
                      { backgroundColor: theme.colors.accentSubtle },
                    ]}
                  >
                    <Ionicons
                      name="information-circle-outline"
                      size={14}
                      color={theme.colors.accent}
                    />
                    <Text style={[styles.chipBtnText, { color: theme.colors.accent }]}>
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
                        { backgroundColor: theme.colors.accentSubtle },
                      ]}
                    >
                      {isRefreshing ? (
                        <ActivityIndicator size={12} color={theme.colors.accent} />
                      ) : (
                        <Ionicons name="refresh" size={13} color={theme.colors.accent} />
                      )}
                      <Text style={[styles.chipBtnText, { color: theme.colors.accent }]}>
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
                  { backgroundColor: theme.isDark ? '#1A211D' : '#EAEFEA' },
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
        renderItem={({ item }) => (
          <>
            {item.id === firstSuperSearchId ? <SuperSearchDivider theme={theme} /> : null}
            <EpisodeRow
              episode={item}
              podcast={podcast}
              isCurrentEpisode={playback.currentEpisodeId === item.id}
              isPlaying={playback.isPlaying}
              showPodcastInfo
              showDescription={settings.showEpisodeDescriptions}
              showRemainingTime={settings.showRemainingTime}
              effectiveSpeed={
                resolveEffectivePlaybackRules(podcast, settings, item.mediaType)
                  .playbackSpeed
              }
              density={settings.rowDensity}
              listSize={settings.episodeListSize}
              theme={theme}
              onPressPlay={() => handlePlayEpisode(item)}
              onPressDetails={() =>
                router.push(`/episode/${encodeURIComponent(item.id)}`)
              }
              onPressDownloadAction={() => handleDownloadAction(item)}
              onOpenMenu={() => setSelectedEpisodeId(item.id)}
            />
          </>
        )}
      />

      {/* Exact Downcast Bottom Toolbar on Podcast Detail too */}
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
          onPress={() => setSortSheetVisible(true)}
          style={styles.toolbarBtn}
          accessibilityRole="button"
          accessibilityLabel="Sort episodes"
        >
          <Text style={[styles.toolbarEditText, { color: theme.colors.textSecondary }]}>
            Sort
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => {
            const visibleIds = filteredEpisodes.map((e) => e.id);
            const runDeleteAll = () => {
              const dlCount = filteredEpisodes.filter(
                (e) =>
                  e.downloadStatus === 'downloaded' &&
                  !e.isStarred &&
                  e.id !== playback.currentEpisodeId &&
                  !podcast.isImportedMedia
              ).length;
              if (dlCount === 0) {
                Alert.alert(
                  'Nothing to Delete',
                  'No unlocked, deletable downloaded episodes here.'
                );
                return;
              }
              Alert.alert(
                'Delete All Downloads',
                `Delete ${dlCount} unlocked downloaded episode(s)?`,
                [
                  { text: 'Cancel', style: 'cancel' },
                  {
                    text: 'Delete All',
                    style: 'destructive',
                    onPress: () => batchDeleteEpisodeDownloads(visibleIds).catch(() => {}),
                  },
                ]
              );
            };
            if (Platform.OS === 'ios') {
              const hasDownloadable =
                !podcast.isImportedMedia &&
                filteredEpisodes.some(
                  (e) =>
                    e.downloadStatus === 'not_downloaded' || e.downloadStatus === 'failed'
                );
              const disabledButtonIndices: number[] = [];
              if (filteredEpisodes.length === 0) {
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
                (idx) => {
                  if (idx === 0) runDeleteAll();
                  else if (idx === 1) confirmMarkVisible(true);
                  else if (idx === 2) confirmMarkVisible(false);
                  else if (idx === 3) batchSetEpisodesLocked(visibleIds, true).catch(() => {});
                  else if (idx === 4) batchSetEpisodesLocked(visibleIds, false).catch(() => {});
                  else if (idx === 5) batchDownloadEpisodes(visibleIds, false).catch(() => {});
                  else if (idx === 6) handleShareShow();
                }
              );
            } else {
              if (filteredEpisodes.length === 0) {
                Alert.alert('No Episodes', 'No episodes in the current view.');
                return;
              }
              setBatchActionsSheetVisible(true);
            }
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
          accessibilityLabel={episodeListSizeLabel(settings.episodeListSize ?? 2)}
          accessibilityHint="Changes how much of each description shows"
        >
          <ListSizeIcon
            sizeLevel={settings.episodeListSize ?? 2}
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
                  selected: settings.localEpisodesSort === 'date_desc',
                  onPress: () => updateGlobalSettings({ localEpisodesSort: 'date_desc' }),
                },
                {
                  label: 'Oldest First',
                  icon: 'arrow-up-outline',
                  selected: settings.localEpisodesSort === 'date_asc',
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

      {/* Podcast actions sheet (header "…" button); settings stay on the header gear */}
      <ActionSheetModal
        visible={actionsModalVisible}
        title={podcast.title}
        items={[
          ...(podcast.isImportedMedia
            ? []
            : [
                {
                  label: 'Download Latest Unplayed Episode',
                  icon: 'cloud-download-outline' as const,
                  onPress: handleDownloadLatestUnplayed,
                },
                ...(effectiveShowValueBlock
                  ? [
                      {
                        label: 'Podcast Zap (Lightning)',
                        icon: 'flash-outline' as const,
                        onPress: () => setTimeout(() => setZapModalVisible(true), 60),
                      },
                    ]
                  : []),
                {
                  label: 'Refresh Artwork',
                  icon: 'image-outline' as const,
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
              ]),
          {
            label: 'Mark All Episodes Played',
            icon: 'checkmark-done-outline',
            onPress: () => confirmMarkWholeShow(true),
          },
          {
            label: 'Mark All Episodes Unplayed',
            icon: 'radio-button-off-outline',
            onPress: () => confirmMarkWholeShow(false),
          },
        ]}
        onClose={() => setActionsModalVisible(false)}
        theme={theme}
      />

      {/* Cross-Platform Downcast (≡) Episode Actions Sheet (Android) */}
      <ActionSheetModal
        visible={batchActionsSheetVisible}
        title="Episode Actions"
        items={[
          ...(!podcast.isImportedMedia
            ? [
                {
                  label: 'Delete All',
                  destructive: true,
                  onPress: () => {
                    const visibleIds = filteredEpisodes.map((e) => e.id);
                    const dlCount = filteredEpisodes.filter(
                      (e) =>
                        e.downloadStatus === 'downloaded' &&
                        !e.isStarred &&
                        e.id !== playback.currentEpisodeId
                    ).length;
                    if (dlCount === 0) {
                      Alert.alert(
                        'Nothing to Delete',
                        'No unlocked, deletable downloaded episodes here.'
                      );
                      return;
                    }
                    Alert.alert(
                      'Delete All Downloads',
                      `Delete ${dlCount} unlocked downloaded episode(s)?`,
                      [
                        { text: 'Cancel', style: 'cancel' },
                        {
                          text: 'Delete All',
                          style: 'destructive',
                          onPress: () =>
                            batchDeleteEpisodeDownloads(visibleIds).catch(() => {}),
                        },
                      ]
                    );
                  },
                },
              ]
            : []),
          { label: 'Mark All as Played', onPress: () => confirmMarkVisible(true) },
          { label: 'Mark All as Unplayed', onPress: () => confirmMarkVisible(false) },
          {
            label: 'Lock',
            onPress: () =>
              batchSetEpisodesLocked(
                filteredEpisodes.map((e) => e.id),
                true
              ).catch(() => {}),
          },
          {
            label: 'Unlock',
            onPress: () =>
              batchSetEpisodesLocked(
                filteredEpisodes.map((e) => e.id),
                false
              ).catch(() => {}),
          },
          ...(!podcast.isImportedMedia &&
          filteredEpisodes.some(
            (e) => e.downloadStatus === 'not_downloaded' || e.downloadStatus === 'failed'
          )
            ? [
                {
                  label: 'Convert to Download',
                  onPress: () =>
                    batchDownloadEpisodes(
                      filteredEpisodes.map((e) => e.id),
                      false
                    ).catch(() => {}),
                },
              ]
            : []),
          { label: 'Share Media', onPress: handleShareShow },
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
            <Text style={[styles.modalTitle, { color: theme.colors.text }]}>
              Podcast Information
            </Text>
            <TouchableOpacity
              onPress={() => setInfoModalVisible(false)}
              accessibilityRole="button"
            >
              <Text style={{ color: theme.colors.accent, fontSize: 16, fontWeight: '600' }}>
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
    height: 32,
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
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modalTitle: { fontSize: 17, fontWeight: '700' },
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

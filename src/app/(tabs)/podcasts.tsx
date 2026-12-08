import React, { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { Podcast, PodcastSortOrder } from '../../models/types';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { ActionSheetModal, confirmAction } from '../../components/DowncastUI';
import { PineLogo } from '../../components/PineLogo';
import { useHorizontalSafeArea } from '../../components/safeLayout';
import { READABLE_COLUMN } from '../../components/layoutMath';
import { SuperSearchDivider } from '../../components/SuperSearchDivider';
import { useSuperSearchTerms } from '../../components/useSuperSearch';
import {
  closeAllOpenSwipeRows,
  SwipeToDeleteRow,
} from '../../components/SwipeToDeleteRow';
import { STARTER_PODCASTS } from '../../engine/discovery/directoryService';
import { resolvePodcastArtwork } from '../../engine/utils/artwork';
import { formatRelativeDate } from '../../engine/utils/formatters';
import { countsAsUnplayed, getBacklogIndex } from '../../engine/library/backlog';
import { createSearcher, splitHits } from '../../engine/search/localSearch';
import {
  deleteImportedMediaConfirmation,
  deleteShowDownloadsConfirmation,
  nothingToDeleteNotice,
  planShowDownloadDeletion,
} from '../../engine/utils/confirmationCopy';

const searchLibraryShows = createSearcher((p: Podcast) => ({ title: p.title, author: p.author }));

/** Shows for the search box: direct matches, then shows found through Super Search terms. */
function matchLibraryShows(
  podcasts: Podcast[],
  query: string,
  extraTerms: readonly string[]
): { direct: Podcast[]; related: Podcast[] } {
  if (!query.trim()) return { direct: podcasts, related: [] };
  return splitHits(searchLibraryShows(podcasts, query, { extraTerms, order: 'original' }));
}

interface PodcastListItem {
  podcast: Podcast;
  totalCount: number;
  unplayedCount: number;
  partiallyPlayedCount: number;
  downloadedCount: number;
  latestEpisodeDate: number;
}

const EMPTY_STATE_SIDE_PADDING = 28;

const SORT_LABELS: Record<PodcastSortOrder, string> = {
  recent_desc: 'Most Recent Episode',
  title_asc: 'Title (A–Z)',
  unplayed_desc: 'Most Unplayed',
  priority_asc: 'Playlist Priority',
};

function formatRefreshedSubtitle(lastMs: number, isRefreshing: boolean): string {
  if (isRefreshing) return 'Refreshing…';
  if (!lastMs) return 'Pull down to refresh';
  const diffMin = Math.floor((Date.now() - lastMs) / 60_000);
  if (diffMin < 1) return 'Refreshed just now';
  if (diffMin === 1) return 'Refreshed a minute ago';
  if (diffMin < 60) return `Refreshed ${diffMin} minutes ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr === 1) return 'Refreshed an hour ago';
  if (diffHr < 24) return `Refreshed ${diffHr} hours ago`;
  const diffDays = Math.floor(diffHr / 24);
  return diffDays === 1 ? 'Refreshed yesterday' : `Refreshed ${diffDays} days ago`;
}

/**
 * Exact Downcast `Podcasts` Tab:
 *  - Two-line center header: "Podcasts" + "Refreshed an hour ago"
 *  - Left "Edit" / "Done"; Right "Sort" in Edit mode
 *  - Clean iOS Search bar
 *  - Sectioned list: centered accent "Unplayed" header & "Played/Empty" header
 *  - Clean Downcast rows: 72px artwork, bold show title, "Today · 1 unplayed, 1 partially played"
 */
export default function PodcastsTabScreen() {
  const navigation = useNavigation();
  const podcasts = usePineStore((s) => s.podcasts);
  const episodes = usePineStore((s) => s.episodes);
  const settings = usePineStore((s) => s.settings);
  const isRefreshingAll = usePineStore((s) => s.isRefreshingAll);
  const refreshAllPodcasts = usePineStore((s) => s.refreshAllPodcasts);
  const subscribeToFeed = usePineStore((s) => s.subscribeToFeed);
  const unsubscribeFromPodcast = usePineStore((s) => s.unsubscribeFromPodcast);
  const deleteDownloadsForPodcast = usePineStore((s) => s.deleteDownloadsForPodcast);
  const reorderPodcastPriorities = usePineStore((s) => s.reorderPodcastPriorities);
  const updateGlobalSettings = usePineStore((s) => s.updateGlobalSettings);
  const theme = usePineTheme(settings.theme);
  const sidePadding = useHorizontalSafeArea();
  const emptyStatePadding = useHorizontalSafeArea(EMPTY_STATE_SIDE_PADDING);

  const [editMode, setEditMode] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [sortSheetVisible, setSortSheetVisible] = useState(false);
  const [addingStarters, setAddingStarters] = useState(false);
  const [nowTick, setNowTick] = useState(0);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const superSearchTerms = useSuperSearchTerms(filterQuery, !editMode);

  // Nothing left to edit: leave Edit mode in this render rather than after it paints.
  if (podcasts.length === 0 && editMode) {
    setEditMode(false);
  }

  useEffect(() => {
    const id = setInterval(() => setNowTick((t) => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);

  const lastRefreshedMs = useMemo(
    () =>
      podcasts.reduce(
        (max, p) => Math.max(max, p.isImportedMedia ? 0 : p.lastRefreshedAt || 0),
        0
      ),
    [podcasts]
  );

  const sortOrder = settings.podcastsSortOrder;
  const sections = useMemo(() => {
    const map = new Map<
      string,
      {
        total: number;
        unplayed: number;
        partial: number;
        downloaded: number;
        latestDate: number;
      }
    >();

    const backlog = getBacklogIndex(podcasts, episodes);
    for (const ep of episodes) {
      if (ep.isArchived) continue;
      let agg = map.get(ep.podcastId);
      if (!agg) {
        agg = { total: 0, unplayed: 0, partial: 0, downloaded: 0, latestDate: 0 };
        map.set(ep.podcastId, agg);
      }
      agg.total++;
      if (countsAsUnplayed(ep, backlog)) {
        if (ep.positionMs > 0) {
          agg.partial++;
        } else {
          agg.unplayed++;
        }
      }
      if (ep.downloadStatus === 'downloaded') agg.downloaded++;
      const d = ep.pubDate || ep.addedAt;
      if (d >= agg.latestDate) {
        agg.latestDate = d;
      }
    }

    const toListItem = (p: Podcast): PodcastListItem => {
      const agg = map.get(p.id);
      return {
        podcast: p,
        totalCount: agg?.total ?? 0,
        unplayedCount: agg?.unplayed ?? 0,
        partiallyPlayedCount: agg?.partial ?? 0,
        downloadedCount: agg?.downloaded ?? 0,
        latestEpisodeDate: agg?.latestDate ?? p.subscribedAt,
      };
    };
    const matches = matchLibraryShows(podcasts, filterQuery, superSearchTerms);
    const list = matches.direct.map(toListItem);

    const sortList = (items: PodcastListItem[]) => {
      if (editMode && sortOrder === 'priority_asc') {
        return [...items].sort(
          (a, b) => a.podcast.settings.priority - b.podcast.settings.priority
        );
      }
      switch (sortOrder) {
        case 'title_asc':
          return [...items].sort((a, b) =>
            a.podcast.title.localeCompare(b.podcast.title)
          );
        case 'unplayed_desc':
          return [...items].sort(
            (a, b) =>
              b.unplayedCount +
              b.partiallyPlayedCount -
              (a.unplayedCount + a.partiallyPlayedCount) ||
              b.latestEpisodeDate - a.latestEpisodeDate
          );
        case 'priority_asc':
          return [...items].sort(
            (a, b) => a.podcast.settings.priority - b.podcast.settings.priority
          );
        case 'recent_desc':
        default:
          return [...items].sort((a, b) => b.latestEpisodeDate - a.latestEpisodeDate);
      }
    };

    const unplayedShows = sortList(
      list.filter((i) => i.unplayedCount > 0 || i.partiallyPlayedCount > 0)
    );
    const playedOrEmptyShows = sortList(
      list.filter((i) => i.unplayedCount === 0 && i.partiallyPlayedCount === 0)
    );

    const out: {
      title: string;
      isPlayedSection: boolean;
      isSuperSearch?: boolean;
      data: PodcastListItem[];
    }[] = [];
    if (unplayedShows.length > 0) {
      out.push({ title: 'Unplayed', isPlayedSection: false, data: unplayedShows });
    }
    if (playedOrEmptyShows.length > 0) {
      out.push({
        title: 'Played/Empty',
        isPlayedSection: true,
        data: playedOrEmptyShows,
      });
    }
    if (matches.related.length > 0) {
      out.push({
        title: 'Super Search',
        isPlayedSection: false,
        isSuperSearch: true,
        data: sortList(matches.related.map(toListItem)),
      });
    }
    return out;
  }, [podcasts, episodes, filterQuery, superSearchTerms, sortOrder, editMode]);

  const refreshedText = useMemo(
    () => formatRefreshedSubtitle(lastRefreshedMs, isRefreshingAll),
    // nowTick ensures relative timestamp updates every minute
    [lastRefreshedMs, isRefreshingAll, nowTick]
  );

  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <View style={styles.headerTitleWrap}>
          <Text style={[styles.headerTitleMain, { color: theme.colors.text }]}>
            Podcasts
          </Text>
          {podcasts.length > 0 ? (
            <Text numberOfLines={1} style={[styles.headerTitleSub, { color: theme.colors.textSecondary }]}>
              {refreshedText}
            </Text>
          ) : null}
        </View>
      ),
      headerLeft: () =>
        podcasts.length > 0 ? (
          <TouchableOpacity
            onPress={() => setEditMode((v) => !v)}
            style={styles.headerBtnLeft}
            accessibilityRole="button"
          >
            <Text
              style={[
                styles.headerActionText,
                {
                  color: editMode ? theme.colors.text : theme.colors.textSecondary,
                  fontWeight: editMode ? '600' : '400',
                },
              ]}
            >
              {editMode ? 'Done' : 'Edit'}
            </Text>
          </TouchableOpacity>
        ) : null,
      headerRight: () =>
        podcasts.length > 0 ? (
          editMode ? (
            <TouchableOpacity
              onPress={() => setSortSheetVisible(true)}
              style={styles.headerBtnRight}
              accessibilityRole="button"
              accessibilityLabel="Sort podcasts"
            >
              <Text style={[styles.headerActionText, { color: theme.colors.textSecondary }]}>
                Sort
              </Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              onPress={() => refreshAllPodcasts().catch(() => {})}
              disabled={isRefreshingAll}
              hitSlop={8}
              style={styles.headerBtnRight}
              accessibilityRole="button"
              accessibilityLabel="Refresh All Feeds"
              accessibilityState={{ disabled: isRefreshingAll, busy: isRefreshingAll }}
            >
              {isRefreshingAll ? (
                <ActivityIndicator size="small" color={theme.colors.accent} />
              ) : (
                <Ionicons name="refresh-outline" size={20} color={theme.colors.textSecondary} />
              )}
            </TouchableOpacity>
          )
        ) : null,
    });
  }, [
    navigation,
    podcasts.length,
    editMode,
    theme,
    refreshedText,
    isRefreshingAll,
    refreshAllPodcasts,
  ]);

  const handleConfirmDeleteImportedMedia = (podcast: Podcast) => {
    const fileCount = episodes.filter((e) => e.podcastId === podcast.id).length;
    confirmAction(deleteImportedMediaConfirmation(fileCount), () => {
      unsubscribeFromPodcast(podcast.id).catch(() => {});
    });
  };

  const handleConfirmUnsubscribe = (podcast: Podcast) => {
    if (podcast.isImportedMedia) {
      handleConfirmDeleteImportedMedia(podcast);
      return;
    }
    Alert.alert(
      'Unsubscribe',
      `Remove "${podcast.title}" and delete its downloaded episodes?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unsubscribe',
          style: 'destructive',
          onPress: () => unsubscribeFromPodcast(podcast.id).catch(() => {}),
        },
      ]
    );
  };

  const deleteShowDownloads = async (podcast: Podcast) => {
    try {
      const res = await deleteDownloadsForPodcast(podcast.id);
      if (res.deletedCount === 0 && res.skippedCurrent) {
        Alert.alert(
          'Currently Playing',
          'Cannot delete the currently playing episode. Switch to another episode first.'
        );
      }
    } catch (err) {
      Alert.alert('Delete Error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmDeleteShowDownloads = ({ podcast }: PodcastListItem) => {
    // Read at tap time: subscribing to playback would re-render this list on every tick.
    const { currentEpisodeId } = usePineStore.getState().playback;
    const plan = planShowDownloadDeletion(episodes, podcast.id, currentEpisodeId);
    if (plan.deletableCount === 0) {
      const notice = nothingToDeleteNotice(plan);
      Alert.alert(notice.title, notice.message);
      return;
    }
    confirmAction(deleteShowDownloadsConfirmation(plan, podcast.title), () => {
      deleteShowDownloads(podcast).catch(() => {});
    });
  };

  const handlePullRefresh = async () => {
    setPullRefreshing(true);
    try {
      await refreshAllPodcasts();
    } finally {
      setPullRefreshing(false);
    }
  };

  const handleMovePriority = (
    sectionItems: PodcastListItem[],
    index: number,
    delta: number
  ) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= sectionItems.length) return;
    const ids = podcasts
      .slice()
      .sort((a, b) => a.settings.priority - b.settings.priority)
      .map((p) => p.id);
    const aId = sectionItems[index].podcast.id;
    const bId = sectionItems[nextIdx].podcast.id;
    const posA = ids.indexOf(aId);
    const posB = ids.indexOf(bId);
    if (posA === -1 || posB === -1) return;
    ids.splice(posA, 1);
    ids.splice(posB, 0, aId);
    reorderPodcastPriorities(ids).catch(() => {});
  };

  const handleAddStarterPodcasts = async () => {
    setAddingStarters(true);
    let added = 0;
    try {
      for (const starter of STARTER_PODCASTS.slice(0, 4)) {
        try {
          await subscribeToFeed(starter.feedUrl);
          added++;
        } catch {
          // skip individual feed failures gracefully
        }
      }
      if (added === 0) {
        Alert.alert(
          'Offline',
          'Could not reach starter feeds. Check your internet connection or add a feed in the Add tab.'
        );
      }
    } finally {
      setAddingStarters(false);
    }
  };

  const formatShowSubline = (item: PodcastListItem) => {
    const datePart = formatRelativeDate(item.latestEpisodeDate);
    const statusParts: string[] = [];
    if (item.unplayedCount > 0) {
      statusParts.push(`${item.unplayedCount} unplayed`);
    }
    if (item.partiallyPlayedCount > 0) {
      statusParts.push(`${item.partiallyPlayedCount} partially played`);
    }
    const statusStr =
      statusParts.length > 0
        ? statusParts.join(', ')
        : item.totalCount > 0
          ? 'All played'
          : 'No Episodes';
    return datePart ? `${datePart} · ${statusStr}` : statusStr;
  };

  if (podcasts.length === 0) {
    return (
      <View
        style={[
          styles.emptyContainer,
          { backgroundColor: theme.colors.groupedBackground },
          emptyStatePadding,
        ]}
      >
        {/* A readable column: on a wide window the text and buttons stop spanning it. */}
        <View style={[READABLE_COLUMN, styles.emptyContent]}>
          <PineLogo size={92} rounded />
          <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
            Welcome to Spruce
          </Text>
          <Text style={[styles.emptyBody, { color: theme.colors.textSecondary }]}>
            Send your OPML directly from Downcast (“Send to Application → Spruce”),
            search podcasts in the Add tab, or start with 4 popular shows below.
          </Text>

          <TouchableOpacity
            activeOpacity={0.8}
            onPress={() => router.push('/(tabs)/add')}
            accessibilityRole="button"
            style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Ionicons name="search" size={18} color={theme.colors.accentText} />
            <Text style={[styles.primaryBtnText, { color: theme.colors.accentText }]}>
              Add Podcasts or Import OPML
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            activeOpacity={0.8}
            disabled={addingStarters}
            onPress={handleAddStarterPodcasts}
            accessibilityRole="button"
            accessibilityState={{ disabled: addingStarters, busy: addingStarters }}
            style={[
              styles.secondaryBtn,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
              },
            ]}
          >
            {addingStarters ? (
              <ActivityIndicator size="small" color={theme.colors.accent} />
            ) : (
              <Ionicons name="sparkles-outline" size={18} color={theme.colors.accent} />
            )}
            <Text style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
              {addingStarters
                ? 'Subscribing to Starter Shows…'
                : 'Quick Start: Add 4 Popular Podcasts'}
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <View
      style={[styles.container, { backgroundColor: theme.colors.background }, sidePadding]}
    >
      {/* Downcast Native-Style Rounded Search Bar */}
      <View
        style={[
          styles.filterBar,
          {
            backgroundColor: theme.colors.headerBackground,
            borderBottomColor: theme.colors.separator,
          },
        ]}
      >
        <View
          style={[
            styles.searchInputWrap,
            {
              backgroundColor: theme.isDark ? '#1A211D' : '#EFEFEF',
            },
          ]}
        >
          <Ionicons name="search" size={16} color={theme.colors.textTertiary} />
          <TextInput
            value={filterQuery}
            onChangeText={setFilterQuery}
            placeholder="Search"
            accessibilityLabel="Search podcasts"
            placeholderTextColor={theme.colors.textTertiary}
            style={[styles.searchInput, { color: theme.colors.text }]}
            clearButtonMode="while-editing"
            returnKeyType="search"
          />
        </View>
      </View>

      <SectionList
        sections={sections}
        keyExtractor={(item) => item.podcast.id}
        stickySectionHeadersEnabled={false}
        contentInsetAdjustmentBehavior="never"
        onScrollBeginDrag={closeAllOpenSwipeRows}
        ListEmptyComponent={
          filterQuery.trim().length > 0 ? (
            <View style={{ alignItems: 'center', paddingVertical: 48, paddingHorizontal: 24 }}>
              <Ionicons name="search-outline" size={32} color={theme.colors.textTertiary} />
              <Text
                style={{
                  color: theme.colors.textSecondary,
                  marginTop: 10,
                  fontSize: 15,
                  textAlign: 'center',
                }}
              >
                No podcasts matching “{filterQuery.trim()}”.
              </Text>
            </View>
          ) : undefined
        }
        refreshControl={
          <RefreshControl
            refreshing={pullRefreshing}
            onRefresh={() => {
              handlePullRefresh().catch(() => {});
            }}
            tintColor={theme.colors.accent}
          />
        }
        renderSectionHeader={({ section }) =>
          section.isSuperSearch ? (
            <SuperSearchDivider theme={theme} />
          ) : (
            <View
              style={[
                styles.sectionHeader,
                {
                  backgroundColor: theme.colors.surface,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
            >
              <Text style={[styles.sectionHeaderText, { color: theme.colors.accent }]}>
                {section.title}
              </Text>
            </View>
          )
        }
        renderItem={({ item, index, section }) => {
          const { podcast } = item;
          const artUri = resolvePodcastArtwork(podcast);
          const muted = section.isPlayedSection;
          const canSwipeDeleteDownloads =
            !editMode && item.downloadedCount > 0 && !podcast.isImportedMedia;

          return (
            <SwipeToDeleteRow
              enabled={canSwipeDeleteDownloads}
              actionLabel={'Delete\nDownloads'}
              actionIcon="trash-outline"
              actionWidth={112}
              allowFullSwipe={false}
              accessibilityLabel={`Delete downloads for ${podcast.title}`}
              onAction={() => handleConfirmDeleteShowDownloads(item)}
            >
              <TouchableOpacity
                activeOpacity={editMode ? 1 : 0.65}
                // In edit mode the row has no action, so VoiceOver must reach its nested buttons.
                accessible={!editMode}
                accessibilityRole="button"
                onPress={() => {
                  if (!editMode) {
                    closeAllOpenSwipeRows();
                    router.push(`/podcast/${encodeURIComponent(podcast.id)}`);
                  }
                }}
                style={[
                  styles.listRow,
                  {
                    backgroundColor: theme.colors.surface,
                    borderBottomColor: theme.colors.separator,
                  },
                ]}
              >
              {editMode ? (
                <TouchableOpacity
                  onPress={() => handleConfirmUnsubscribe(podcast)}
                  hitSlop={6}
                  style={styles.deleteCircleBtn}
                  accessibilityRole="button"
                  accessibilityLabel={
                    podcast.isImportedMedia
                      ? 'Delete all imported media'
                      : `Unsubscribe from ${podcast.title}`
                  }
                >
                  <Ionicons
                    name="remove-circle"
                    size={24}
                    color={theme.colors.destructive}
                  />
                </TouchableOpacity>
              ) : null}

              <PodcastArtwork
                uri={artUri}
                title={podcast.title}
                size={72}
                radius={8}
                theme={theme}
                isImportedMedia={podcast.isImportedMedia}
              />

              <View style={styles.rowTextCol}>
                <Text
                  numberOfLines={2}
                  style={[
                    styles.podcastTitle,
                    {
                      color: muted ? theme.colors.textSecondary : theme.colors.text,
                    },
                  ]}
                >
                  {podcast.title}
                </Text>
                <Text
                  numberOfLines={1}
                  style={[
                    styles.podcastSub,
                    {
                      color: muted
                        ? theme.colors.textTertiary
                        : theme.colors.textSecondary,
                    },
                  ]}
                >
                  {formatShowSubline(item)}
                </Text>
              </View>

              {editMode && settings.podcastsSortOrder === 'priority_asc' ? (
                <View style={styles.priorityControls}>
                  <TouchableOpacity
                    onPress={() => handleMovePriority(section.data, index, -1)}
                    disabled={index === 0}
                    style={styles.priorityBtn}
                    accessibilityRole="button"
                    accessibilityLabel={`Move ${podcast.title} up in priority`}
                    accessibilityState={{ disabled: index === 0 }}
                  >
                    <Ionicons
                      name="chevron-up"
                      size={19}
                      color={
                        index === 0 ? theme.colors.textTertiary : theme.colors.accent
                      }
                    />
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => handleMovePriority(section.data, index, 1)}
                    disabled={index === section.data.length - 1}
                    style={styles.priorityBtn}
                    accessibilityRole="button"
                    accessibilityLabel={`Move ${podcast.title} down in priority`}
                    accessibilityState={{ disabled: index === section.data.length - 1 }}
                  >
                    <Ionicons
                      name="chevron-down"
                      size={19}
                      color={
                        index === section.data.length - 1
                          ? theme.colors.textTertiary
                          : theme.colors.accent
                      }
                    />
                  </TouchableOpacity>
                </View>
              ) : null}
              </TouchableOpacity>
            </SwipeToDeleteRow>
          );
        }}
      />

      <ActionSheetModal
        visible={sortSheetVisible}
        title="Sort Podcasts"
        items={(Object.keys(SORT_LABELS) as PodcastSortOrder[]).map((order) => ({
          label: SORT_LABELS[order],
          selected: settings.podcastsSortOrder === order,
          onPress: () => updateGlobalSettings({ podcastsSortOrder: order }),
        }))}
        onClose={() => setSortSheetVisible(false)}
        theme={theme}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  headerTitleWrap: { alignItems: 'center' },
  headerTitleMain: { fontSize: 16.5, fontWeight: '700' },
  headerTitleSub: { fontSize: 11.5, marginTop: 1 },
  headerBtnLeft: { paddingHorizontal: 14, paddingVertical: 6 },
  headerBtnRight: { paddingHorizontal: 14, paddingVertical: 6 },
  headerActionText: { fontSize: 16.5 },
  filterBar: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchInputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 10,
    paddingHorizontal: 10,
    height: 36,
    gap: 6,
  },
  searchInput: {
    flex: 1,
    fontSize: 16,
    paddingVertical: 0,
  },
  sectionHeader: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sectionHeaderText: {
    fontSize: 14,
    fontWeight: '600',
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  deleteCircleBtn: {
    marginRight: 10,
  },
  rowTextCol: {
    flex: 1,
    marginLeft: 13,
    minHeight: 70,
    justifyContent: 'space-between',
    paddingVertical: 2,
  },
  podcastTitle: {
    fontSize: 17,
    fontWeight: '600',
    lineHeight: 22,
  },
  podcastSub: {
    fontSize: 14,
    marginTop: 5,
    fontVariant: ['tabular-nums'],
  },
  priorityControls: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  priorityBtn: { padding: 6 },
  emptyContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyContent: { alignItems: 'center' },
  emptyTitle: {
    fontSize: 22,
    fontWeight: '700',
    marginTop: 18,
  },
  emptyBody: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    marginTop: 8,
    marginBottom: 26,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    width: '100%',
    paddingVertical: 13,
    borderRadius: 10,
    marginBottom: 12,
  },
  primaryBtnText: { fontSize: 15, fontWeight: '700' },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    width: '100%',
    paddingVertical: 13,
    borderRadius: 10,
    borderWidth: 1,
  },
  secondaryBtnText: { fontSize: 14.5, fontWeight: '600' },
});

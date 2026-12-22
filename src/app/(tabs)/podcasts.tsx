import { subscribedShows } from '../../engine/library/hiddenShows';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  RefreshControl,
  ScrollView,
  SectionList,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text, TextInput } from '../../components/ScaledText';
import { usePhoneFontScale, useTextScale } from '../../theme/textSizeContext';
import { chromeAppFactor } from '../../theme/textScale';
import { router, useIsFocused, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { usePineStore } from '../../store/usePineStore';
import { useFocusGatedStore } from '../../components/focusGatedStore';
import { usePineTheme } from '../../theme/theme';
import { Podcast, PodcastSortOrder } from '../../models/types';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { ActionSheetModal, confirmAction, useAppActive } from '../../components/DowncastUI';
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
import { canSuperSearchAddMatches } from '../../engine/search/superSearch';
import {
  deleteImportedMediaConfirmation,
  unsubscribePodcastConfirmation,
} from '../../engine/utils/confirmationCopy';
import {
  comparePodcastsByPriority,
  PodcastPriorityLevel,
  priorityLabelOf,
  priorityLevelOf,
} from '../../engine/library/podcastPriority';
import { PriorityStepControls } from '../../components/PriorityStepControls';

/**
 * The title and the "Refreshed" line fill the 44 pt navigation bar at about this text scale.
 * When Text Size raises them past it, only the title shows (it then also speaks the refresh
 * time). The phone's own size alone never hides the line, as before Text Size.
 */
const TWO_LINE_TITLE_MAX_SCALE = 1.2;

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

interface PodcastSection {
  title: string;
  isPlayedSection: boolean;
  isSuperSearch?: boolean;
  data: PodcastListItem[];
}

function currentDateClockKey(): string {
  const now = new Date();
  return `${Math.floor(now.getTime() / 60_000)}|${now.getTimezoneOffset()}`;
}

function formatShowSubline(item: PodcastListItem, dateLabel: string): string {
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
  return dateLabel ? `${dateLabel} · ${statusStr}` : statusStr;
}

interface PodcastShowRowProps {
  item: PodcastListItem;
  dateLabel: string;
  muted: boolean;
  editMode: boolean;
  editingPriority: boolean;
  theme: ReturnType<typeof usePineTheme>;
  onOpenPodcast: (podcastId: string) => void;
  onUnsubscribe: (podcast: Podcast) => void;
  onStepPriority: (podcast: Podcast, level: PodcastPriorityLevel) => void;
}

const PodcastShowRow = React.memo(function PodcastShowRow({
  item,
  dateLabel,
  muted,
  editMode,
  editingPriority,
  theme,
  onOpenPodcast,
  onUnsubscribe,
  onStepPriority,
}: PodcastShowRowProps) {
  const { podcast } = item;
  const artUri = resolvePodcastArtwork(podcast);
  const priorityLevel = priorityLevelOf(podcast.settings.priority);
  const swipeLabel = podcast.isImportedMedia ? 'Delete All' : 'Unsubscribe';

  const handleUnsubscribe = useCallback(() => {
    onUnsubscribe(podcast);
  }, [onUnsubscribe, podcast]);

  const handlePress = useCallback(() => {
    if (!editMode) {
      closeAllOpenSwipeRows();
      onOpenPodcast(podcast.id);
    }
  }, [editMode, onOpenPodcast, podcast.id]);

  const handleStep = useCallback(
    (next: PodcastPriorityLevel) => {
      onStepPriority(podcast, next);
    },
    [onStepPriority, podcast]
  );

  return (
    <SwipeToDeleteRow
      enabled={!editMode}
      actionLabel={swipeLabel}
      actionIcon="trash-outline"
      actionWidth={104}
      allowFullSwipe
      accessibilityLabel={
        podcast.isImportedMedia
          ? 'Delete all imported media'
          : `Unsubscribe from ${podcast.title}`
      }
      onAction={handleUnsubscribe}
    >
      <TouchableOpacity
        activeOpacity={editMode ? 1 : 0.65}
        // In edit mode the row has no action, so VoiceOver must reach its nested buttons.
        accessible={!editMode}
        accessibilityRole="button"
        onPress={handlePress}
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
            onPress={handleUnsubscribe}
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
            {editingPriority
              ? `Priority: ${priorityLabelOf(priorityLevel)}`
              : formatShowSubline(item, dateLabel)}
          </Text>
        </View>

        {editingPriority ? (
          <PriorityStepControls
            title={podcast.title}
            level={priorityLevel}
            onStep={handleStep}
            theme={theme}
          />
        ) : null}
      </TouchableOpacity>
    </SwipeToDeleteRow>
  );
});

const EMPTY_STATE_SIDE_PADDING = 28;

const SORT_LABELS: Record<PodcastSortOrder, string> = {
  recent_desc: 'Most Recent Episode',
  title_asc: 'Title (A–Z)',
  unplayed_desc: 'Most Unplayed',
  priority_asc: 'Priority',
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
  const isFocused = useIsFocused();
  const appActive = useAppActive();
  const allPodcasts = useFocusGatedStore(isFocused, (s) => s.podcasts);
  const podcasts = useMemo(() => subscribedShows(allPodcasts), [allPodcasts]);
  const episodes = useFocusGatedStore(isFocused, (s) => s.episodes);
  const sortOrder = usePineStore((s) => s.settings.podcastsSortOrder);
  const isRefreshingAll = usePineStore((s) => s.isRefreshingAll);
  const refreshAllPodcasts = usePineStore((s) => s.refreshAllPodcasts);
  const subscribeToFeed = usePineStore((s) => s.subscribeToFeed);
  const unsubscribeFromPodcast = usePineStore((s) => s.unsubscribeFromPodcast);
  const setPodcastPriorityLevel = usePineStore((s) => s.setPodcastPriorityLevel);
  const updateGlobalSettings = usePineStore((s) => s.updateGlobalSettings);
  const theme = usePineTheme();
  const sidePadding = useHorizontalSafeArea();
  const emptyStatePadding = useHorizontalSafeArea(EMPTY_STATE_SIDE_PADDING);

  const [editMode, setEditMode] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [sortSheetVisible, setSortSheetVisible] = useState(false);
  const [addingStarters, setAddingStarters] = useState(false);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const directShowMatches = useMemo(
    () =>
      filterQuery.trim()
        ? searchLibraryShows(podcasts, filterQuery, { order: 'original' }).map((h) => h.item)
        : podcasts,
    [podcasts, filterQuery]
  );
  const superSearchTerms = useSuperSearchTerms(
    filterQuery,
    !editMode && canSuperSearchAddMatches(podcasts.length, directShowMatches.length)
  );

  // Nothing left to edit: leave Edit mode in this render rather than after it paints.
  if (podcasts.length === 0 && editMode) {
    setEditMode(false);
  }
  // Edit with the Priority sort: each row steps its show's level up or down.
  const editingPriority = editMode && sortOrder === 'priority_asc';

  const lastRefreshedMs = useMemo(
    () =>
      podcasts.reduce(
        (max, p) => Math.max(max, p.isImportedMedia ? 0 : p.lastRefreshedAt || 0),
        0
      ),
    [podcasts]
  );

  const [refreshedText, setRefreshedText] = useState(() =>
    formatRefreshedSubtitle(lastRefreshedMs, isRefreshingAll)
  );
  const [lastRefreshedInputs, setLastRefreshedInputs] = useState({
    lastRefreshedMs,
    isRefreshingAll,
  });
  if (
    lastRefreshedInputs.lastRefreshedMs !== lastRefreshedMs ||
    lastRefreshedInputs.isRefreshingAll !== isRefreshingAll
  ) {
    setLastRefreshedInputs({ lastRefreshedMs, isRefreshingAll });
    setRefreshedText(formatRefreshedSubtitle(lastRefreshedMs, isRefreshingAll));
  }

  const [dateClockKey, setDateClockKey] = useState(currentDateClockKey);

  // Re-evaluate show date labels every minute while visible & active (and on foreground return
  // or timezone change) so memoized rows update across both midnight and the 7-day elapsed-ms cutoff.
  useEffect(() => {
    if (!isFocused || !appActive) return;
    const syncClock = () => {
      const next = currentDateClockKey();
      setDateClockKey((prev) => (prev === next ? prev : next));
    };
    syncClock();
    const id = setInterval(syncClock, 60_000);
    return () => clearInterval(id);
  }, [isFocused, appActive]);

  // Only tick relative-time labels while this tab is visible and the app is active,
  // and skip state updates when the formatted string has not changed.
  useEffect(() => {
    if (!isFocused || !appActive || isRefreshingAll || !lastRefreshedMs) return;
    const syncLabel = () => {
      const next = formatRefreshedSubtitle(lastRefreshedMs, isRefreshingAll);
      setRefreshedText((prev) => (prev === next ? prev : next));
    };
    syncLabel();
    const id = setInterval(syncLabel, 60_000);
    return () => clearInterval(id);
  }, [isFocused, appActive, isRefreshingAll, lastRefreshedMs]);
  // Split the O(episodes) aggregation pass from the O(podcasts) filter/sort pass so typing in
  // Search, receiving Super Search terms, or switching sort order never rescans 40k episodes.
  const { itemsById, allCountsByPodcastId } = useMemo(() => {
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
    const allCounts = new Map<string, number>();

    const backlog = getBacklogIndex(podcasts, episodes);
    for (const ep of episodes) {
      allCounts.set(ep.podcastId, (allCounts.get(ep.podcastId) ?? 0) + 1);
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

    const items = new Map<string, PodcastListItem>();
    for (const p of podcasts) {
      const agg = map.get(p.id);
      items.set(p.id, {
        podcast: p,
        totalCount: agg?.total ?? 0,
        unplayedCount: agg?.unplayed ?? 0,
        partiallyPlayedCount: agg?.partial ?? 0,
        downloadedCount: agg?.downloaded ?? 0,
        latestEpisodeDate: agg?.latestDate ?? p.subscribedAt,
      });
    }
    return { itemsById: items, allCountsByPodcastId: allCounts };
  }, [podcasts, episodes]);

  const allCountsRef = useRef(allCountsByPodcastId);
  useEffect(() => {
    allCountsRef.current = allCountsByPodcastId;
  }, [allCountsByPodcastId]);

  const sections = useMemo(() => {
    const toListItem = (p: Podcast): PodcastListItem =>
      itemsById.get(p.id) ?? {
        podcast: p,
        totalCount: 0,
        unplayedCount: 0,
        partiallyPlayedCount: 0,
        downloadedCount: 0,
        latestEpisodeDate: p.subscribedAt,
      };
    const matches =
      superSearchTerms.length > 0
        ? matchLibraryShows(podcasts, filterQuery, superSearchTerms)
        : { direct: directShowMatches, related: [] as Podcast[] };
    const list = matches.direct.map(toListItem);

    const sortList = (items: PodcastListItem[]) => {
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
          return [...items].sort((a, b) => comparePodcastsByPriority(a.podcast, b.podcast));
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

    const out: PodcastSection[] = [];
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
  }, [podcasts, itemsById, filterQuery, directShowMatches, superSearchTerms, sortOrder]);

  const refreshSpinnerAnimating = isRefreshingAll && isFocused && appActive;
  // Read from the screen's numeric menus factor, so other areas' sizes do not re-render it.
  const menusFactor = useTextScale();
  const phoneScale = usePhoneFontScale();
  const headerAppPart = chromeAppFactor(menusFactor, phoneScale);
  const showRefreshLine =
    headerAppPart <= 1 || headerAppPart * phoneScale <= TWO_LINE_TITLE_MAX_SCALE;

  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <View style={styles.headerTitleWrap}>
          <Text
            chrome
            accessibilityLabel={
              podcasts.length > 0 && !showRefreshLine ? `Podcasts, ${refreshedText}` : undefined
            }
            style={[styles.headerTitleMain, { color: theme.colors.text }]}
          >
            Podcasts
          </Text>
          {podcasts.length > 0 && showRefreshLine ? (
            <Text
              chrome
              numberOfLines={1}
              style={[styles.headerTitleSub, { color: theme.colors.textSecondary }]}
            >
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
              chrome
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
              <Text chrome style={[styles.headerActionText, { color: theme.colors.textSecondary }]}>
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
                <ActivityIndicator
                  animating={refreshSpinnerAnimating}
                  size="small"
                  color={theme.colors.accent}
                />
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
    refreshSpinnerAnimating,
    refreshAllPodcasts,
    showRefreshLine,
  ]);

  const handleConfirmDeleteImportedMedia = useCallback(
    (podcast: Podcast) => {
      const fileCount = allCountsRef.current.get(podcast.id) ?? 0;
      confirmAction(deleteImportedMediaConfirmation(fileCount), () => {
        unsubscribeFromPodcast(podcast.id).catch(() => {});
      });
    },
    [unsubscribeFromPodcast]
  );

  const handleConfirmUnsubscribe = useCallback(
    (podcast: Podcast) => {
      if (podcast.isImportedMedia) {
        handleConfirmDeleteImportedMedia(podcast);
        return;
      }
      confirmAction(unsubscribePodcastConfirmation(podcast.title), () => {
        unsubscribeFromPodcast(podcast.id).catch(() => {});
      });
    },
    [handleConfirmDeleteImportedMedia, unsubscribeFromPodcast]
  );

  const handleOpenPodcast = useCallback((podcastId: string) => {
    router.push(`/podcast/${encodeURIComponent(podcastId)}`);
  }, []);

  const handlePullRefresh = async () => {
    setPullRefreshing(true);
    try {
      await refreshAllPodcasts();
    } finally {
      setPullRefreshing(false);
    }
  };

  const handleStepPriority = useCallback(
    (podcast: Podcast, level: PodcastPriorityLevel) => {
      setPodcastPriorityLevel(podcast.id, level).catch(() => {});
    },
    [setPodcastPriorityLevel]
  );

  const keyExtractor = useCallback((item: PodcastListItem) => item.podcast.id, []);

  const renderSectionHeader = useCallback(
    ({ section }: { section: PodcastSection }) =>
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
      ),
    [theme]
  );

  const renderPodcastItem = useCallback(
    ({ item, section }: { item: PodcastListItem; section: PodcastSection }) => {
      void dateClockKey;
      return (
        <PodcastShowRow
          item={item}
          dateLabel={formatRelativeDate(item.latestEpisodeDate)}
          muted={section.isPlayedSection}
          editMode={editMode}
          editingPriority={editingPriority}
          theme={theme}
          onOpenPodcast={handleOpenPodcast}
          onUnsubscribe={handleConfirmUnsubscribe}
          onStepPriority={handleStepPriority}
        />
      );
    },
    [
      dateClockKey,
      editMode,
      editingPriority,
      theme,
      handleOpenPodcast,
      handleConfirmUnsubscribe,
      handleStepPriority,
    ]
  );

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

  if (podcasts.length === 0) {
    // Centered while it fits; at large text it scrolls, so both buttons stay reachable.
    return (
      <ScrollView
        style={[styles.emptyScroll, { backgroundColor: theme.colors.groupedBackground }]}
        contentContainerStyle={[styles.emptyContainer, emptyStatePadding]}
        bounces={false}
      >
        {/* A readable column: on a wide window the text and buttons stop spanning it. */}
        <View style={[READABLE_COLUMN, styles.emptyContent]}>
          <PineLogo size={92} rounded />
          <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
            Welcome to Spruce
          </Text>
          <Text style={[styles.emptyBody, { color: theme.colors.textSecondary }]}>
            Import your OPML from another podcast app, search podcasts in the Add
            tab, or start with 4 popular shows below.
          </Text>

          <TouchableOpacity
            activeOpacity={0.8}
            onPress={() => router.push('/(tabs)/add')}
            accessibilityRole="button"
            style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Ionicons name="search" size={18} color={theme.colors.accentText} />
            <Text chrome style={[styles.primaryBtnText, { color: theme.colors.accentText }]}>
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
              <ActivityIndicator
                animating={isFocused && appActive}
                size="small"
                color={theme.colors.accent}
              />
            ) : (
              <Ionicons name="sparkles-outline" size={18} color={theme.colors.accent} />
            )}
            <Text chrome style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
              {addingStarters
                ? 'Subscribing to Starter Shows…'
                : 'Quick Start: Add 4 Popular Podcasts'}
            </Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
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
              backgroundColor: theme.colors.surfaceHighlight,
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
        keyExtractor={keyExtractor}
        windowSize={7}
        maxToRenderPerBatch={8}
        initialNumToRender={10}
        removeClippedSubviews={Platform.OS === 'android'}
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
        renderSectionHeader={renderSectionHeader}
        renderItem={renderPodcastItem}
      />

      <ActionSheetModal
        visible={sortSheetVisible}
        title="Sort Podcasts"
        items={(Object.keys(SORT_LABELS) as PodcastSortOrder[]).map((order) => ({
          label: SORT_LABELS[order],
          selected: sortOrder === order,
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
    minHeight: 36,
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
  emptyScroll: { flex: 1 },
  emptyContainer: {
    flexGrow: 1,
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

import { subscribedShows } from '../../engine/library/hiddenShows';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { RefreshControl, SectionList, StyleSheet, View } from 'react-native';
import { router, useFocusEffect, useNavigation } from 'expo-router';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { ActionSheetModal, ActionSheetItem } from '../../components/DowncastUI';
import { NotesCreditsModal } from '../../components/NotesPaywallModal';
import { READABLE_COLUMN } from '../../components/layoutMath';
import { useHorizontalSafeArea } from '../../components/safeLayout';
import { ArchivedEpisodeItem, usePineNotesStore } from '../../engine/notes/notesService';
import { ArchiveShow } from '../../engine/notes/archiveShows';
import { ArchivedEpisodeRow } from '../../components/archive/ArchivedEpisodeRow';
import { ArchiveShowHeader, describeArchiveShow } from '../../components/archive/ArchiveShowHeader';
import { ArchiveBrowseHeader } from '../../components/archive/ArchiveBrowseHeader';
import { ArchiveJumpSheet } from '../../components/archive/ArchiveJumpSheet';
import { ArchiveSettingsSections } from '../../components/archive/ArchiveSettingsSections';
import { SuperSearchDivider } from '../../components/SuperSearchDivider';
import { ArchiveSection, useArchiveBrowser } from '../../components/archive/useArchiveBrowser';
import {
  deleteArchivedEpisode,
  deleteArchivedEpisodes,
  useArchivedEpisodePlayer,
  usePlayingArchiveKey,
} from '../../components/archive/archiveRowActions';

type ArchiveListRef = SectionList<ArchivedEpisodeItem, ArchiveSection>;
const JUMP_RETRY_MS = 120;

/**
 * Loads the notes wallet, then the archive list whenever there is a recovery key. The list
 * reloads on every visit, so a top-up made elsewhere clears stale grace warnings.
 */
function useArchiveLoader() {
  const initialized = usePineNotesStore((s) => s.initialized);
  const creditKey = usePineNotesStore((s) => s.wallet.creditKey);
  const refreshArchiveList = usePineNotesStore((s) => s.refreshArchiveList);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  useEffect(() => {
    if (!initialized) usePineNotesStore.getState().initializeNotes().catch(() => {});
  }, [initialized]);
  useFocusEffect(
    useCallback(() => {
      if (initialized && creditKey) refreshArchiveList().catch(() => {});
    }, [initialized, creditKey, refreshArchiveList])
  );
  const pullToRefresh = useCallback(() => {
    setPullRefreshing(true);
    refreshArchiveList()
      .catch(() => {})
      .finally(() => setPullRefreshing(false));
  }, [refreshArchiveList]);
  return { canRefresh: Boolean(creditKey), pullRefreshing, pullToRefresh };
}

/**
 * Opens a show and scrolls its header to the top. Opening a show does not move its own
 * header, so the scroll can start at once; far sections are measured first if needed.
 * The show is found by key at each try: a refresh or delete can move or remove it meanwhile.
 */
function useJumpToShow(
  listRef: React.RefObject<ArchiveListRef | null>,
  sections: readonly ArchiveSection[],
  expandShow: (key: string) => void
) {
  const sectionsRef = useRef(sections);
  const target = useRef<{ key: string; retried: boolean } | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    sectionsRef.current = sections;
  }, [sections]);
  const clearRetry = useCallback(() => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
  }, []);
  useEffect(() => clearRetry, [clearRetry]);
  const scrollTo = useCallback(
    (key: string) => {
      const sectionIndex = sectionsRef.current.findIndex((s) => s.key === key);
      if (sectionIndex < 0) return;
      listRef.current?.scrollToLocation({ sectionIndex, itemIndex: 0, viewPosition: 0, animated: true });
    },
    [listRef]
  );
  const onScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      const current = target.current;
      if (!current || current.retried) return;
      current.retried = true;
      listRef.current?.getScrollResponder()?.scrollTo({ y: info.averageItemLength * info.index, animated: false });
      clearRetry();
      retryTimer.current = setTimeout(() => scrollTo(current.key), JUMP_RETRY_MS);
    },
    [listRef, scrollTo, clearRetry]
  );
  const jump = useCallback(
    (key: string) => {
      expandShow(key);
      clearRetry();
      target.current = { key, retried: false };
      // One frame for the Jump sheet to start closing.
      requestAnimationFrame(() => scrollTo(key));
    },
    [expandShow, scrollTo, clearRetry]
  );
  return { jump, onScrollToIndexFailed };
}

function useShowMenuItems(show: ArchiveShow | null): ActionSheetItem[] {
  return useMemo(() => {
    if (!show) return [];
    const items: ActionSheetItem[] = [];
    const podcastId = show.podcastId;
    if (podcastId) {
      items.push({
        label: 'Open Show',
        icon: 'albums-outline',
        onPress: () => router.push(`/podcast/${encodeURIComponent(podcastId)}`),
      });
    }
    items.push({
      label: 'Delete from Archive',
      subtitle: `${show.episodes.length} archived episode${show.episodes.length === 1 ? '' : 's'}`,
      icon: 'trash-outline',
      destructive: true,
      onPress: () =>
        deleteArchivedEpisodes(show.episodes, {
          kind: 'show',
          showTitle: show.title,
          episodeCount: show.episodes.length,
        }),
    });
    return items;
  }, [show]);
}

/**
 * Archive: every archived show, open or closed, with offline search and Jump to Show;
 * Recently Archived on top; the credits and settings that keep the Archive running below.
 */
export default function ArchiveScreen() {
  const navigation = useNavigation();
  const theme = usePineTheme(usePineStore((s) => s.settings.theme));
  const allPodcasts = usePineStore((s) => s.podcasts);
  const podcasts = useMemo(() => subscribedShows(allPodcasts), [allPodcasts]);
  const episodes = usePineStore((s) => s.episodes);
  const archivedEpisodes = usePineNotesStore((s) => s.archivedEpisodes);
  const isRefreshingArchive = usePineNotesStore((s) => s.isRefreshingArchive);
  const sidePadding = useHorizontalSafeArea();
  const loader = useArchiveLoader();
  const browser = useArchiveBrowser(archivedEpisodes, allPodcasts, episodes);
  const { loadingKey, play } = useArchivedEpisodePlayer();
  const playingKey = usePlayingArchiveKey();
  const listRef = useRef<ArchiveListRef>(null);
  const { jump, onScrollToIndexFailed } = useJumpToShow(listRef, browser.sections, browser.expandShow);
  const [creditsVisible, setCreditsVisible] = useState(false);
  const [jumpVisible, setJumpVisible] = useState(false);
  const [menuShow, setMenuShow] = useState<ArchiveShow | null>(null);
  const menuItems = useShowMenuItems(menuShow);

  useLayoutEffect(() => {
    navigation.setOptions({ title: 'Archive' });
  }, [navigation]);

  const subscribedPodcasts = useMemo(
    () =>
      podcasts
        .filter((p) => !p.isImportedMedia && Boolean(p.feedUrl?.trim()))
        .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })),
    [podcasts]
  );
  const openCredits = useCallback(() => setCreditsVisible(true), []);
  const onPlay = useCallback((item: ArchivedEpisodeItem) => void play(item), [play]);

  const renderRow = (item: ArchivedEpisodeItem, show: ArchiveShow, isLast: boolean, withShowTitle: boolean) => (
    <ArchivedEpisodeRow
      key={item.episodeKey}
      item={item}
      show={show}
      libraryEpisode={browser.libraryIndex.get(item.episodeKey)}
      withShowTitle={withShowTitle}
      isLoading={loadingKey === item.episodeKey}
      isPlayingNow={playingKey === item.episodeKey}
      isLast={isLast}
      theme={theme}
      onPlay={onPlay}
      onDelete={deleteArchivedEpisode}
    />
  );
  const recentRows = browser.recent.flatMap((item, idx) => {
    const show = browser.showByEpisodeKey.get(item.episodeKey);
    return show ? [renderRow(item, show, idx === browser.recent.length - 1, true)] : [];
  });

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.groupedBackground }, sidePadding]}>
      <SectionList
        ref={listRef}
        sections={browser.sections}
        keyExtractor={(item) => item.episodeKey}
        extraData={{ loadingKey, playingKey, libraryIndex: browser.libraryIndex, theme }}
        renderSectionHeader={({ section }) => (
          <ArchiveShowHeader
            show={section.show}
            matchCount={section.matchCount}
            expanded={section.expanded}
            theme={theme}
            onToggle={browser.toggleShow}
            onMore={setMenuShow}
          />
        )}
        renderItem={({ item, index, section }) => (
          <>
            {item.episodeKey === section.firstRelatedKey ? (
              <View style={{ backgroundColor: theme.colors.surface }}>
                <SuperSearchDivider theme={theme} />
              </View>
            ) : null}
            {renderRow(item, section.show, index === section.data.length - 1, false)}
          </>
        )}
        ListHeaderComponent={
          <ArchiveBrowseHeader
            theme={theme}
            totalEpisodes={archivedEpisodes.length}
            showCount={browser.shows.length}
            resultCount={browser.sections.length}
            query={browser.query}
            isSearching={browser.isSearching}
            onQueryChange={browser.setQuery}
            isRefreshing={isRefreshingArchive}
            anyExpanded={browser.anyExpanded}
            onSetAllExpanded={browser.setAllExpanded}
            onOpenJump={() => setJumpVisible(true)}
            recent={recentRows}
            recentItems={browser.recent}
          />
        }
        ListFooterComponent={
          <ArchiveSettingsSections
            theme={theme}
            subscribedPodcasts={subscribedPodcasts}
            showCount={browser.shows.length}
            onOpenCredits={openCredits}
          />
        }
        stickySectionHeadersEnabled
        initialNumToRender={12}
        onScrollToIndexFailed={onScrollToIndexFailed}
        style={styles.list}
        contentContainerStyle={[styles.content, READABLE_COLUMN]}
        contentInsetAdjustmentBehavior="never"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={
          loader.canRefresh ? (
            <RefreshControl
              refreshing={loader.pullRefreshing}
              onRefresh={loader.pullToRefresh}
              tintColor={theme.colors.textSecondary}
            />
          ) : undefined
        }
      />

      <ArchiveJumpSheet
        visible={jumpVisible}
        shows={browser.sections.map((s) => s.show)}
        theme={theme}
        onClose={() => setJumpVisible(false)}
        onJump={(key) => {
          setJumpVisible(false);
          jump(key);
        }}
      />
      <ActionSheetModal
        visible={menuShow !== null}
        title={menuShow?.title}
        subtitle={menuShow ? describeArchiveShow(menuShow, menuShow.episodes.length) : undefined}
        items={menuItems}
        onClose={() => setMenuShow(null)}
        theme={theme}
      />
      <NotesCreditsModal
        visible={creditsVisible}
        theme={theme}
        onClose={() => setCreditsVisible(false)}
        onTopupCompleted={() => {
          usePineNotesStore.getState().refreshArchiveList().catch(() => {});
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  list: { flex: 1 },
  content: { paddingBottom: 48 },
});

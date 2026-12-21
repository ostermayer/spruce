import React, { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  BackHandler,
  FlatList,
  Keyboard,
  Platform,
  ScrollView,
  ScrollViewProps,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text, TextInput } from '../../components/ScaledText';
import { useContentAppFactor } from '../../theme/textSizeContext';
import { router, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import { usePineStore } from '../../store/usePineStore';
import { PineTheme, usePineTheme } from '../../theme/theme';
import {
  fetchTopPodcastsChart,
  PODCAST_GENRES,
  PodcastGenre,
  searchPodcastsDirectory,
} from '../../engine/discovery/directoryService';
import {
  buildSubscribedShowIndex,
  directoryRowsMatchShow,
  findSubscribedPodcastId,
  IdentifiedDirectoryPodcast,
} from '../../engine/discovery/showIdentity';
import { directoryIdentityOf } from '../../engine/discovery/savedShowIdentities';
import { readTextFileFromUri } from '../../engine/downloads/downloadManager';
import { directoryRowLabel, subscribeButtonLabel } from '../../engine/utils/uiLabels';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { GroupedSection, SettingsRow } from '../../components/DowncastUI';
import { ShowPreviewSheet } from '../../components/ShowPreviewSheet';
import { VoiceSearchButton } from '../../components/VoiceSearchButton';
import { useHorizontalSafeArea } from '../../components/safeLayout';
import { SuperSearchDivider } from '../../components/SuperSearchDivider';
import {
  loadSuperSearchTerms,
  useDeviceOffline,
  useSuperSearchAvailable,
} from '../../components/useSuperSearch';
import {
  mergeSuperSearchRows,
  offlineDirectoryResults,
  showIdsWithVideo,
  recentDirectoryRows,
  SUPER_SEARCH_DIRECTORY_LIMIT,
} from '../../engine/search/directorySearch';

type AddView =
  | { kind: 'home' }
  | { kind: 'manual' }
  | { kind: 'search' }
  | { kind: 'import' }
  | { kind: 'trending' }
  | { kind: 'genre'; genre: PodcastGenre };

type MediaFilter = 'all' | 'audio' | 'video';

// The first home row already opens the overall chart, so the category list skips `all`.
const BROWSE_GENRES = PODCAST_GENRES.filter((genre) => genre.id !== 'all');

const CHART_ERROR_MESSAGE = "Couldn't load charts. Check your connection.";
const OFFLINE_SEARCH_NOTICE = "You're offline. Showing shows you already have and recent results.";
const UNREACHABLE_SEARCH_NOTICE =
  "Can't reach the podcast directory. Showing shows you already have and recent results.";
const DIRECTORY_SEARCH_LIMIT = 30;
// Keeps the import alert short; the failed count still covers every file.
const MAX_LISTED_IMPORT_FAILURES = 3;

// Keeps a focused field and its button above the iOS keyboard on the form screens.
const KEYBOARD_AWARE_SCROLL_PROPS = {
  automaticallyAdjustKeyboardInsets: true,
  keyboardShouldPersistTaps: 'handled',
  keyboardDismissMode: 'interactive',
} as const satisfies ScrollViewProps;

type MediaImportOutcome = { imported: number; failures: string[] };

function isChartView(view: AddView): boolean {
  return view.kind === 'trending' || view.kind === 'genre';
}

function reportMediaImport({ imported, failures }: MediaImportOutcome) {
  const viewButtons = [
    { text: 'View in Podcasts', onPress: () => router.push('/(tabs)/podcasts') },
    { text: 'OK' },
  ];
  if (failures.length === 0) {
    Alert.alert(
      'Media Imported',
      `Imported ${imported} file(s) into "Imported Media" in your Podcasts tab.`,
      viewButtons
    );
    return;
  }
  const listed = failures.slice(0, MAX_LISTED_IMPORT_FAILURES).join('\n');
  Alert.alert(
    imported > 0 ? 'Some Files Failed' : 'Import Failed',
    `Imported ${imported}, failed ${failures.length}.\n\n${listed}`,
    imported > 0 ? viewButtons : undefined
  );
}

/**
 * Exact Downcast `Add Podcasts` Screen (Screenshot 4):
 *  - Top rows: "Top Podcasts", "Add Podcast Manually", "Search for Podcasts", "Import OPML / Media Files"
 *  - Section "BROWSE BY CATEGORY": genre charts (Video Podcasts, Arts, Business, Comedy, ...)
 *  - Tapping any item navigates smoothly into that view with "< Add Podcasts" back button
 */
export default function AddTabScreen() {
  const navigation = useNavigation();
  const podcasts = usePineStore((s) => s.podcasts);
  const discoveryRegion = usePineStore((s) => s.settings.discoveryRegion);
  const subscribeToFeed = usePineStore((s) => s.subscribeToFeed);
  const importOpmlXml = usePineStore((s) => s.importOpmlXml);
  const importLocalMediaFile = usePineStore((s) => s.importLocalMediaFile);
  const importMediaFromUrl = usePineStore((s) => s.importMediaFromUrl);
  const playEpisode = usePineStore((s) => s.playEpisode);
  // The library keeps only feed URLs; shows added here also remember their iTunes id and
  // GUID across launches, so a chart row under another feed URL still reads "Added".
  const directoryIdentities = usePineStore((s) => s.directoryIdentities);
  const rememberDirectoryIdentity = usePineStore((s) => s.rememberDirectoryIdentity);
  const ensureDirectoryIdentitiesLoaded = usePineStore((s) => s.ensureDirectoryIdentitiesLoaded);
  const theme = usePineTheme();
  const sidePadding = useHorizontalSafeArea();

  const [view, setView] = useState<AddView>({ kind: 'home' });

  // Search & Charts state
  const [query, setQuery] = useState('');
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>('all');
  const [results, setResults] = useState<IdentifiedDirectoryPodcast[]>([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [loadingDirectory, setLoadingDirectory] = useState(false);
  const [chartFailed, setChartFailed] = useState(false);
  const [chartReloadKey, setChartReloadKey] = useState(0);
  const [inFlightShows, setInFlightShows] = useState<IdentifiedDirectoryPodcast[]>([]);
  const inFlightDirectoryOpsRef = useRef<IdentifiedDirectoryPodcast[]>([]);
  const [previewShow, setPreviewShow] = useState<IdentifiedDirectoryPodcast | null>(null);
  // Search only: why results are local, and where Super Search rows start.
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [superSearchFrom, setSuperSearchFrom] = useState<number | null>(null);
  const deviceOffline = useDeviceOffline();
  const superSearchAvailable = useSuperSearchAvailable();
  // Read after each await: the switch or the network can change while a search runs.
  const superSearchAvailableRef = useRef(superSearchAvailable);
  useEffect(() => {
    superSearchAvailableRef.current = superSearchAvailable;
  }, [superSearchAvailable]);

  // Manual RSS feed state
  const [manualUrl, setManualUrl] = useState('');
  const [manualUsername, setManualUsername] = useState('');
  const [manualPassword, setManualPassword] = useState('');
  const [addingManual, setAddingManual] = useState(false);

  // Import state
  const [opmlPasteText, setOpmlPasteText] = useState('');
  const [importingOpml, setImportingOpml] = useState(false);
  const [opmlProgress, setOpmlProgress] = useState<{ done: number; total: number } | null>(
    null
  );
  const [importingMedia, setImportingMedia] = useState(false);
  const [directMediaUrl, setDirectMediaUrl] = useState('');
  const [directMediaTitle, setDirectMediaTitle] = useState('');
  const [importingMediaUrl, setImportingMediaUrl] = useState(false);
  const [mediaUrlProgress, setMediaUrlProgress] = useState(0);

  const searchAbortRef = useRef<AbortController | null>(null);
  const searchSeqRef = useRef(0);
  const pendingSearchRef = useRef<{ text: string; filter: MediaFilter } | null>(null);

  const navigateToView = useCallback((nextView: AddView) => {
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    searchSeqRef.current += 1;
    pendingSearchRef.current = null;
    // A chart shows its spinner from the first frame, never the previous list.
    setLoadingDirectory(isChartView(nextView));
    setPreviewShow(null);
    setSearchNotice(null);
    setSuperSearchFrom(null);
    setView(nextView);
  }, []);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!navigation.isFocused()) return false;
      if (view.kind !== 'home') {
        navigateToView({ kind: 'home' });
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [navigation, view.kind, navigateToView]);

  const subscribedShowIndex = useMemo(
    () => buildSubscribedShowIndex(podcasts, directoryIdentities),
    [podcasts, directoryIdentities]
  );

  // After a failed read at launch, read the saved identities again when rows arrive, so a
  // show already added is not offered twice. Once read, this returns at once.
  useEffect(() => {
    ensureDirectoryIdentitiesLoaded().catch(() => {});
  }, [ensureDirectoryIdentitiesLoaded, results]);

  useLayoutEffect(() => {
    const title =
      view.kind === 'home'
        ? 'Add Podcasts'
        : view.kind === 'manual'
          ? 'Add Podcast Manually'
          : view.kind === 'search'
            ? 'Search for Podcasts'
            : view.kind === 'import'
              ? 'Import OPML & Media'
              : view.kind === 'trending'
                ? 'Top Podcasts'
                : view.genre.name;

    navigation.setOptions({
      title,
      headerLeft:
        view.kind === 'home'
          ? () => null
          : () => (
              <TouchableOpacity
                onPress={() => navigateToView({ kind: 'home' })}
                style={styles.backBtn}
                accessibilityRole="button"
                accessibilityLabel="Back to Add Podcasts"
              >
                <Ionicons name="chevron-back" size={22} color={theme.colors.textSecondary} />
                <Text chrome style={[styles.backText, { color: theme.colors.textSecondary }]}>
                  Add
                </Text>
              </TouchableOpacity>
            ),
    });
  }, [navigation, view, theme, navigateToView]);

  // A new chart fetch shows its spinner and clears the last failure in this render,
  // before the fetch effect below starts.
  const chartFetchInputs = { view, region: discoveryRegion, reloadKey: chartReloadKey };
  const [lastChartFetchInputs, setLastChartFetchInputs] = useState(chartFetchInputs);
  if (
    lastChartFetchInputs.view !== view ||
    lastChartFetchInputs.region !== discoveryRegion ||
    lastChartFetchInputs.reloadKey !== chartReloadKey
  ) {
    setLastChartFetchInputs(chartFetchInputs);
    if (isChartView(view)) {
      setLoadingDirectory(true);
      setChartFailed(false);
    }
  }

  // Fetch the Top Podcasts or genre chart whenever opened or retried
  useEffect(() => {
    if (!isChartView(view)) return;
    pendingSearchRef.current = null;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const seq = ++searchSeqRef.current;
    const isCurrent = () => !controller.signal.aborted && searchSeqRef.current === seq;
    const genre = view.kind === 'genre' ? view.genre : undefined;

    fetchTopPodcastsChart(
      genre?.itunesGenreId,
      30,
      discoveryRegion || 'us',
      controller.signal,
      { genreKey: genre?.id, podcastIndexCategory: genre?.podcastIndexCategory }
    )
      .catch((): IdentifiedDirectoryPodcast[] => [])
      .then((list) => {
        if (!isCurrent()) return;
        setResults(list);
        recentDirectoryRows.remember(list);
        // An empty chart means every source failed; say so rather than show other shows.
        setChartFailed(list.length === 0);
        setLoadingDirectory(false);
      });

    return () => controller.abort();
  }, [view, discoveryRegion, chartReloadKey]);

  // Offline, or every directory unreachable: matching shows already on this phone.
  const localResults = (searchText: string, filter: MediaFilter) => {
    // Read episodes once here rather than re-render the Add tab on every episode change.
    const videoShowIds = showIdsWithVideo(usePineStore.getState().episodes);
    return offlineDirectoryResults(searchText, podcasts, recentDirectoryRows.list(), filter, videoShowIds);
  };

  const showOfflineResults = (searchText: string, filter: MediaFilter, notice: string) => {
    setResults(localResults(searchText, filter));
    setSearchNotice(notice);
    // An aborted search never clears its spinner, so the offline answer must.
    setLoadingDirectory(false);
  };

  // Super Search: one more directory search for the top related term, listed below.
  const addSuperSearchRows = async (
    searchText: string,
    filter: MediaFilter,
    direct: IdentifiedDirectoryPodcast[],
    signal: AbortSignal,
    isCurrent: () => boolean
  ) => {
    const topTerm = (await loadSuperSearchTerms(searchText, signal))?.[0];
    if (!topTerm || !isCurrent() || !superSearchAvailableRef.current) return;
    const related = await searchPodcastsDirectory(
      topTerm,
      SUPER_SEARCH_DIRECTORY_LIMIT,
      signal,
      discoveryRegion || 'us',
      { mediaFilter: filter }
    ).catch((): IdentifiedDirectoryPodcast[] => []);
    if (!isCurrent()) return;
    recentDirectoryRows.remember(related);
    const merged = mergeSuperSearchRows(direct, related);
    setResults(merged.rows);
    setSuperSearchFrom(merged.relatedFrom);
  };

  const executeSearch = async (searchText: string, filter: MediaFilter) => {
    const trimmed = searchText.trim();
    if (!trimmed) return;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const seq = ++searchSeqRef.current;
    const isCurrent = () => !controller.signal.aborted && searchSeqRef.current === seq;

    setHasSearched(true);
    setSearchNotice(null);
    setSuperSearchFrom(null);
    if (deviceOffline) {
      pendingSearchRef.current = null;
      return showOfflineResults(trimmed, filter, OFFLINE_SEARCH_NOTICE);
    }
    pendingSearchRef.current = { text: trimmed, filter };
    setLoadingDirectory(true);
    try {
      const found = await searchPodcastsDirectory(
        trimmed,
        DIRECTORY_SEARCH_LIMIT,
        controller.signal,
        discoveryRegion || 'us',
        { mediaFilter: filter }
      );
      if (!isCurrent()) return;
      recentDirectoryRows.remember(found);
      // The directories can miss a show the listener already has (a private or new feed).
      const shown = found.length > 0 ? found : localResults(trimmed, filter);
      setResults(shown);
      if (superSearchAvailableRef.current) {
        addSuperSearchRows(trimmed, filter, shown, controller.signal, isCurrent).catch(() => {});
      }
    } catch {
      if (isCurrent()) showOfflineResults(trimmed, filter, UNREACHABLE_SEARCH_NOTICE);
    } finally {
      if (isCurrent()) {
        pendingSearchRef.current = null;
        setLoadingDirectory(false);
      }
    }
  };

  const resumePendingSearch = useEffectEvent((text: string, filter: MediaFilter) => {
    if (view.kind === 'search') {
      executeSearch(text, filter).catch(() => {});
    } else {
      pendingSearchRef.current = null;
      setLoadingDirectory(false);
    }
  });

  // Under <Tabs activityEnabled>, switching tabs aborts any in-flight directory search while
  // preserving React state; resume it automatically when the Add tab becomes active again.
  useEffect(() => {
    const pending = pendingSearchRef.current;
    if (pending) {
      resumePendingSearch(pending.text, pending.filter);
    }
    return () => {
      searchAbortRef.current?.abort();
    };
  }, []);

  const handleSearchSubmit = () => {
    executeSearch(query, mediaFilter).catch(() => {});
  };

  const handleSelectMediaFilter = (nextFilter: MediaFilter) => {
    setMediaFilter(nextFilter);
    if (query.trim()) {
      executeSearch(query, nextFilter).catch(() => {});
    }
  };

  const handleSubscribeDirectory = useCallback(
    async (item: IdentifiedDirectoryPodcast) => {
      // Synchronous lock per show identity so rapid taps or alternate feed URLs cannot duplicate work.
      if (inFlightDirectoryOpsRef.current.some((active) => directoryRowsMatchShow(active, item))) {
        return;
      }
      inFlightDirectoryOpsRef.current = [...inFlightDirectoryOpsRef.current, item];
      setInFlightShows(inFlightDirectoryOpsRef.current);
      try {
        // Match against the saved identities, read again first if launch could not read them.
        await ensureDirectoryIdentitiesLoaded();
        const { podcasts: library, directoryIdentities: saved } = usePineStore.getState();
        const existingId = findSubscribedPodcastId(item, buildSubscribedShowIndex(library, saved));
        if (existingId) {
          // An added show opens its page; dismiss the keyboard and close the preview first.
          Keyboard.dismiss();
          setPreviewShow(null);
          router.push(`/podcast/${encodeURIComponent(existingId)}`);
          return;
        }

        const pod = await subscribeToFeed(item.feedUrl, undefined, {
          fallbackArtworkUrl: item.artworkUrl,
          fallbackValueBlock: item.valueBlock,
          // The row lists this exact address: evidence for its listing before its first download.
          directoryIdentity: directoryIdentityOf(item),
        });
        // Only the "Added" match is lost if the save fails; the show is subscribed either way.
        rememberDirectoryIdentity(pod.id, directoryIdentityOf(item)).catch(() => {});
        // The row's "Added ✓" confirms it on screen; VoiceOver keeps focus on the button,
        // so say it aloud too instead of a blocking alert.
        AccessibilityInfo.announceForAccessibility(subscribeButtonLabel(item.title, true));
      } catch (err) {
        Alert.alert(
          'Subscription Failed',
          err instanceof Error ? err.message : 'Could not fetch RSS feed.'
        );
      } finally {
        inFlightDirectoryOpsRef.current = inFlightDirectoryOpsRef.current.filter(
          (active) => active !== item
        );
        setInFlightShows(inFlightDirectoryOpsRef.current);
      }
    },
    [ensureDirectoryIdentitiesLoaded, subscribeToFeed, rememberDirectoryIdentity]
  );

  const handlePreviewAdd = () => {
    if (previewShow) handleSubscribeDirectory(previewShow).catch(() => {});
  };

  const handleSubscribeManual = async () => {
    const url = manualUrl.trim();
    if (!url) {
      Alert.alert('Enter Feed URL', 'Paste a podcast RSS or Atom feed URL.');
      return;
    }
    setAddingManual(true);
    try {
      const pod = await subscribeToFeed(url, {
        username: manualUsername.trim() || undefined,
        password: manualPassword || undefined,
      });
      setManualUrl('');
      setManualUsername('');
      setManualPassword('');
      Alert.alert('Subscribed', `Added "${pod.title}"!`, [
        {
          text: 'Open Podcast',
          onPress: () => router.push(`/podcast/${encodeURIComponent(pod.id)}`),
        },
        { text: 'OK' },
      ]);
    } catch (err) {
      Alert.alert('Could Not Add Feed', err instanceof Error ? err.message : String(err));
    } finally {
      setAddingManual(false);
    }
  };

  const handlePickOpmlFile = async () => {
    if (importingOpml) return;
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['text/xml', 'application/xml', 'text/x-opml', '*/*'],
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets?.[0]) return;
      setImportingOpml(true);
      setOpmlProgress(null);
      const xml = await readTextFileFromUri(picked.assets[0].uri);
      const res = await importOpmlXml(xml, (done, total) =>
        setOpmlProgress({ done, total })
      );
      Alert.alert(
        'OPML Import Complete',
        `Subscribed to ${res.imported} podcast(s). Skipped ${res.skipped} already subscribed, ${res.failed} failed.`
      );
    } catch (err) {
      Alert.alert('OPML Import Error', err instanceof Error ? err.message : String(err));
    } finally {
      setImportingOpml(false);
      setOpmlProgress(null);
    }
  };

  const handleImportOpmlText = async () => {
    if (!opmlPasteText.trim()) return;
    setImportingOpml(true);
    setOpmlProgress(null);
    try {
      const res = await importOpmlXml(opmlPasteText, (done, total) =>
        setOpmlProgress({ done, total })
      );
      setOpmlPasteText('');
      Alert.alert(
        'OPML Import Complete',
        `Subscribed to ${res.imported} podcast(s). Skipped ${res.skipped}, failed ${res.failed}.`
      );
    } catch (err) {
      Alert.alert('Invalid OPML', err instanceof Error ? err.message : String(err));
    } finally {
      setImportingOpml(false);
      setOpmlProgress(null);
    }
  };

  const importMediaAssets = async (
    assets: DocumentPicker.DocumentPickerAsset[]
  ): Promise<MediaImportOutcome> => {
    const outcome: MediaImportOutcome = { imported: 0, failures: [] };
    for (const asset of assets) {
      try {
        await importLocalMediaFile({
          uri: asset.uri,
          name: asset.name,
          mimeType: asset.mimeType,
          size: asset.size,
        });
        outcome.imported++;
      } catch (err) {
        // One bad file must not stop the rest of the batch.
        outcome.failures.push(`${asset.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return outcome;
  };

  const handleImportMediaFiles = async () => {
    if (importingMedia) return;
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['audio/*', 'video/*'],
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets || picked.assets.length === 0) return;

      setImportingMedia(true);
      reportMediaImport(await importMediaAssets(picked.assets));
    } catch (err) {
      Alert.alert('Import Failed', err instanceof Error ? err.message : String(err));
    } finally {
      setImportingMedia(false);
    }
  };

  const handleImportMediaFromUrl = async () => {
    const trimmedUrl = directMediaUrl.trim();
    if (!trimmedUrl) {
      Alert.alert('Enter Media URL', 'Paste a direct link to an MP3, M4A, or MP4 file.');
      return;
    }
    setImportingMediaUrl(true);
    setMediaUrlProgress(0);
    try {
      const ep = await importMediaFromUrl({
        url: trimmedUrl,
        title: directMediaTitle.trim() || undefined,
        onProgress: (ratio) => setMediaUrlProgress(ratio),
      });
      setDirectMediaUrl('');
      setDirectMediaTitle('');
      Alert.alert(
        'Media Downloaded',
        `"${ep.title}" has been added to Imported Media.`,
        [
          {
            text: 'Play Now',
            onPress: () => {
              playEpisode(ep.id)
                .then(() => router.push('/player'))
                .catch(() => {});
            },
          },
          { text: 'OK' },
        ]
      );
    } catch (err) {
      Alert.alert('Download Failed', err instanceof Error ? err.message : String(err));
    } finally {
      setImportingMediaUrl(false);
      setMediaUrlProgress(0);
    }
  };

  const renderDirectoryList = () => (
    <>
      {loadingDirectory ? (
        <View style={styles.loaderBox}>
          <ActivityIndicator color={theme.colors.accent} />
          <Text style={{ color: theme.colors.textSecondary, marginTop: 8 }}>
            Loading podcasts…
          </Text>
        </View>
      ) : (
        <FlatList
          data={results}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          keyExtractor={(item) => `${item.id}_${item.feedUrl}`}
          windowSize={7}
          maxToRenderPerBatch={8}
          initialNumToRender={10}
          removeClippedSubviews={Platform.OS === 'android'}
          ListHeaderComponent={
            view.kind === 'search' && searchNotice ? (
              <SearchNotice notice={searchNotice} theme={theme} />
            ) : undefined
          }
          ListEmptyComponent={
            <View style={styles.loaderBox}>
              <Text style={{ color: theme.colors.textSecondary }}>
                {view.kind === 'search' && !hasSearched
                  ? 'Type a podcast name or topic to search.'
                  : 'No podcasts found.'}
              </Text>
            </View>
          }
          renderItem={({ item, index }) => (
            <>
              {view.kind === 'search' && index === superSearchFrom ? (
                <SuperSearchDivider theme={theme} />
              ) : null}
              <DirectoryRow
                item={item}
                subscribed={findSubscribedPodcastId(item, subscribedShowIndex) !== undefined}
                busy={inFlightShows.some((active) => directoryRowsMatchShow(active, item))}
                onPreview={() => {
                  Keyboard.dismiss();
                  setPreviewShow(item);
                }}
                onSubscribe={() => handleSubscribeDirectory(item)}
                theme={theme}
              />
            </>
          )}
        />
      )}
      <ShowPreviewSheet
        show={previewShow}
        subscribed={
          previewShow !== null &&
          findSubscribedPodcastId(previewShow, subscribedShowIndex) !== undefined
        }
        busy={
          previewShow !== null &&
          inFlightShows.some((active) => directoryRowsMatchShow(active, previewShow))
        }
        onAdd={handlePreviewAdd}
        onClose={() => setPreviewShow(null)}
        theme={theme}
      />
    </>
  );

  // ── HOME VIEW (EXACT DOWNCAST SCREENSHOT 4) ────────────────────────────────
  if (view.kind === 'home') {
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
        contentContainerStyle={[{ paddingBottom: 40 }, sidePadding]}
      >
        <GroupedSection theme={theme}>
          <SettingsRow
            title="Top Podcasts"
            subtitle="The most popular shows in your region"
            onPress={() => navigateToView({ kind: 'trending' })}
            theme={theme}
          />
          <SettingsRow
            title="Add Podcast Manually"
            onPress={() => navigateToView({ kind: 'manual' })}
            theme={theme}
          />
          <SettingsRow
            title="Search for Podcasts"
            onPress={() => {
              setQuery('');
              setMediaFilter('all');
              setResults([]);
              setHasSearched(false);
              navigateToView({ kind: 'search' });
            }}
            theme={theme}
          />
          <SettingsRow
            title="Import OPML or Media Files"
            onPress={() => navigateToView({ kind: 'import' })}
            isLast
            theme={theme}
          />
        </GroupedSection>

        <GroupedSection title="Browse by Category" theme={theme}>
          {BROWSE_GENRES.map((genre, idx) => (
            <SettingsRow
              key={genre.id}
              title={genre.name}
              onPress={() => navigateToView({ kind: 'genre', genre })}
              isLast={idx === BROWSE_GENRES.length - 1}
              theme={theme}
            />
          ))}
        </GroupedSection>
      </ScrollView>
    );
  }

  // ── SEARCH SUBVIEW ─────────────────────────────────────────────────────────
  if (view.kind === 'search') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }, sidePadding]}>
        <View
          style={[
            styles.searchRow,
            {
              backgroundColor: theme.colors.headerBackground,
              borderBottomColor: theme.colors.separator,
            },
          ]}
        >
          <View
            style={[
              styles.searchField,
              { backgroundColor: theme.colors.surfaceHighlight },
            ]}
          >
            <Ionicons name="search" size={16} color={theme.colors.textTertiary} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              onSubmitEditing={handleSearchSubmit}
              autoFocus
              placeholder="Search podcasts…"
              accessibilityLabel="Search podcasts"
              placeholderTextColor={theme.colors.textTertiary}
              returnKeyType="search"
              clearButtonMode="while-editing"
              style={[styles.searchInput, { color: theme.colors.text }]}
            />
          </View>
          <VoiceSearchButton
            size={34}
            onTranscript={(text, isFinal) => {
              setQuery(text);
              if (isFinal && text.trim()) {
                executeSearch(text, mediaFilter).catch(() => {});
              }
            }}
          />
          <TouchableOpacity
            onPress={handleSearchSubmit}
            accessibilityRole="button"
            style={[styles.goBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Text chrome style={{ color: theme.colors.accentText, fontWeight: '700', fontSize: 13 }}>
              Search
            </Text>
          </TouchableOpacity>
        </View>
        {/* All | Audio | Video filter chips + Active Directory Badge */}
        <View
          style={[
            styles.searchMetaBar,
            {
              backgroundColor: theme.colors.headerBackground,
              borderBottomColor: theme.colors.separator,
            },
          ]}
        >
          <View style={styles.filterChipsRow} accessibilityRole="tablist">
            {(
              [
                { key: 'all', label: 'All' },
                { key: 'audio', label: 'Audio' },
                { key: 'video', label: 'Video' },
              ] as Array<{ key: MediaFilter; label: string }>
            ).map((chip) => {
              const active = mediaFilter === chip.key;
              return (
                <TouchableOpacity
                  key={chip.key}
                  onPress={() => handleSelectMediaFilter(chip.key)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  style={[
                    styles.filterChip,
                    {
                      backgroundColor: active
                        ? theme.colors.accent
                        : theme.colors.surface,
                      borderColor: active
                        ? theme.colors.accent
                        : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    chrome
                    style={{
                      color: active ? theme.colors.accentText : theme.colors.textSecondary,
                      fontSize: 12,
                      fontWeight: '700',
                    }}
                  >
                    {chip.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
        {renderDirectoryList()}
      </View>
    );
  }

  // ── TOP PODCASTS & GENRE CHART SUBVIEW ─────────────────────────────────────
  if (view.kind === 'genre' || view.kind === 'trending') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }, sidePadding]}>
        {chartFailed && !loadingDirectory ? (
          <ChartErrorState theme={theme} onRetry={() => setChartReloadKey((key) => key + 1)} />
        ) : (
          renderDirectoryList()
        )}
      </View>
    );
  }

  // ── ADD PODCAST MANUALLY SUBVIEW ───────────────────────────────────────────
  if (view.kind === 'manual') {
    return (
      <ScrollView
        {...KEYBOARD_AWARE_SCROLL_PROPS}
        style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
        contentContainerStyle={[{ paddingBottom: 40 }, sidePadding]}
      >
        <GroupedSection
          title="Podcast Feed URL"
          footer="Supports standard RSS 2.0, Atom 1.0, Podcasting 2.0, and password-protected Patreon / Memberful / EM:RAP private feeds."
          theme={theme}
        >
          <View
            style={[
              styles.manualInputRow,
              { borderBottomColor: theme.colors.separator },
            ]}
          >
            <Text style={[styles.manualLabel, { color: theme.colors.textSecondary }]}>
              Feed URL *
            </Text>
            <TextInput
              value={manualUrl}
              onChangeText={setManualUrl}
              placeholder="https://example.com/feed.xml"
              accessibilityLabel="Feed URL"
              placeholderTextColor={theme.colors.textTertiary}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              style={[styles.manualInput, { color: theme.colors.text }]}
            />
          </View>
          <View
            style={[
              styles.manualInputRow,
              { borderBottomColor: theme.colors.separator },
            ]}
          >
            <Text style={[styles.manualLabel, { color: theme.colors.textSecondary }]}>
              Username (Optional — for private feeds)
            </Text>
            <TextInput
              value={manualUsername}
              onChangeText={setManualUsername}
              placeholder="Username"
              accessibilityLabel="Username, optional"
              placeholderTextColor={theme.colors.textTertiary}
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.manualInput, { color: theme.colors.text }]}
            />
          </View>
          <View style={styles.manualInputRow}>
            <Text style={[styles.manualLabel, { color: theme.colors.textSecondary }]}>
              Password (Optional — stored securely on this device)
            </Text>
            <TextInput
              value={manualPassword}
              onChangeText={setManualPassword}
              placeholder="Password"
              accessibilityLabel="Password, optional"
              placeholderTextColor={theme.colors.textTertiary}
              secureTextEntry
              autoCapitalize="none"
              style={[styles.manualInput, { color: theme.colors.text }]}
            />
          </View>
        </GroupedSection>

        <View style={{ paddingHorizontal: 16, marginTop: 18 }}>
          <TouchableOpacity
            onPress={handleSubscribeManual}
            disabled={addingManual}
            accessibilityRole="button"
            accessibilityState={{ disabled: addingManual, busy: addingManual }}
            style={[styles.bigActionBtn, { backgroundColor: theme.colors.accent }]}
          >
            {addingManual ? (
              <ActivityIndicator color={theme.colors.accentText} />
            ) : (
              <Ionicons name="add-circle-outline" size={20} color={theme.colors.accentText} />
            )}
            <Text chrome style={[styles.bigActionText, { color: theme.colors.accentText }]}>
              {addingManual ? 'Validating & Subscribing…' : 'Subscribe'}
            </Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    );
  }

  // ── IMPORT OPML & MEDIA SUBVIEW ────────────────────────────────────────────
  return (
    <ScrollView
      {...KEYBOARD_AWARE_SCROLL_PROPS}
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 40 }, sidePadding]}
    >
      <GroupedSection
        title="Import OPML Subscriptions"
        footer="Tip: You can also export an OPML file from your current podcast app and share or open it directly in Spruce."
        theme={theme}
      >
        <SettingsRow
          icon="document-outline"
          title={
            importingOpml
              ? opmlProgress
                ? `Importing OPML (${opmlProgress.done}/${opmlProgress.total})…`
                : 'Importing OPML…'
              : 'Choose OPML File (.opml / .xml)'
          }
          subtitle="Pick an exported OPML file from Files"
          onPress={handlePickOpmlFile}
          isLast
          theme={theme}
        />
      </GroupedSection>

      <GroupedSection title="Or Paste OPML XML" theme={theme}>
        <View style={{ padding: 12 }}>
          <TextInput
            value={opmlPasteText}
            onChangeText={setOpmlPasteText}
            accessibilityLabel="OPML XML"
            placeholder='<opml version="2.0"><body><outline xmlUrl="..." /></body></opml>'
            placeholderTextColor={theme.colors.textTertiary}
            multiline
            numberOfLines={4}
            textAlignVertical="top"
            autoCapitalize="none"
            autoCorrect={false}
            style={[
              styles.opmlTextarea,
              {
                color: theme.colors.text,
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
              },
            ]}
          />
          <TouchableOpacity
            onPress={handleImportOpmlText}
            disabled={importingOpml || !opmlPasteText.trim()}
            accessibilityRole="button"
            style={[
              styles.bigActionBtn,
              {
                marginTop: 10,
                backgroundColor:
                  !importingOpml && opmlPasteText.trim()
                    ? theme.colors.accent
                    : theme.colors.border,
              },
            ]}
          >
            <Text
              chrome
              style={[
                styles.bigActionText,
                {
                  color:
                    !importingOpml && opmlPasteText.trim()
                      ? theme.colors.accentText
                      : theme.colors.textTertiary,
                },
              ]}
            >
              {importingOpml
                ? opmlProgress
                  ? `Importing (${opmlProgress.done}/${opmlProgress.total})…`
                  : 'Importing…'
                : 'Import Pasted OPML'}
            </Text>
          </TouchableOpacity>
        </View>
      </GroupedSection>

      <GroupedSection
        title="Import Standalone Audio & Video Media"
        footer="Import local MP3, M4A, M4B audiobooks, or MP4 videos—or download any direct audio/video URL into Imported Media."
        theme={theme}
      >
        <SettingsRow
          icon="musical-notes-outline"
          title={
            importingMedia ? 'Importing Media Files…' : 'Import Local Audio / Video Files'
          }
          subtitle="Adds files to your Imported Media collection"
          onPress={handleImportMediaFiles}
          theme={theme}
        />
        <View style={{ paddingHorizontal: 14, paddingVertical: 12 }}>
          <Text style={[styles.manualLabel, { color: theme.colors.text }]}>
            Download Audio / Video from URL
          </Text>
          <TextInput
            value={directMediaUrl}
            onChangeText={setDirectMediaUrl}
            placeholder="https://example.com/audio.mp3"
            accessibilityLabel="Media URL"
            placeholderTextColor={theme.colors.textTertiary}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            editable={!importingMediaUrl}
            style={[
              styles.urlFieldInput,
              {
                color: theme.colors.text,
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
              },
            ]}
          />
          <TextInput
            value={directMediaTitle}
            onChangeText={setDirectMediaTitle}
            placeholder="Custom title (optional)"
            accessibilityLabel="Custom title, optional"
            placeholderTextColor={theme.colors.textTertiary}
            editable={!importingMediaUrl}
            style={[
              styles.urlFieldInput,
              {
                marginTop: 8,
                color: theme.colors.text,
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
              },
            ]}
          />
          {importingMediaUrl ? (
            <View
              style={[
                styles.urlProgressTrack,
                { backgroundColor: theme.colors.border },
              ]}
            >
              <View
                style={[
                  styles.urlProgressFill,
                  {
                    backgroundColor: theme.colors.accent,
                    width: `${Math.max(4, Math.round(mediaUrlProgress * 100))}%`,
                  },
                ]}
              />
            </View>
          ) : null}
          <TouchableOpacity
            onPress={handleImportMediaFromUrl}
            disabled={importingMediaUrl || !directMediaUrl.trim()}
            accessibilityRole="button"
            style={[
              styles.bigActionBtn,
              {
                marginTop: 10,
                backgroundColor:
                  !importingMediaUrl && directMediaUrl.trim()
                    ? theme.colors.accent
                    : theme.colors.border,
              },
            ]}
          >
            {importingMediaUrl ? (
              <ActivityIndicator size="small" color={theme.colors.textTertiary} />
            ) : (
              <Ionicons
                name="cloud-download-outline"
                size={18}
                color={
                  directMediaUrl.trim()
                    ? theme.colors.accentText
                    : theme.colors.textTertiary
                }
              />
            )}
            <Text
              chrome
              style={[
                styles.bigActionText,
                {
                  color:
                    !importingMediaUrl && directMediaUrl.trim()
                      ? theme.colors.accentText
                      : theme.colors.textTertiary,
                },
              ]}
            >
              {importingMediaUrl
                ? `Downloading… ${Math.round(mediaUrlProgress * 100)}%`
                : 'Download to Imported Media'}
            </Text>
          </TouchableOpacity>
        </View>
      </GroupedSection>
    </ScrollView>
  );
}

/** Shown in place of the chart when no source answered, so nothing else poses as the chart. */
/** Says why search results come from this phone; read once when it appears. */
function SearchNotice({ notice, theme }: { notice: string; theme: PineTheme }) {
  // accessibilityLiveRegion works on Android only; VoiceOver needs an explicit announcement.
  useEffect(() => {
    if (Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);

  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLiveRegion="polite"
      style={[styles.searchNotice, { borderBottomColor: theme.colors.separator }]}
    >
      <Ionicons name="cloud-offline-outline" size={16} color={theme.colors.textSecondary} />
      <Text style={[styles.searchNoticeText, { color: theme.colors.textSecondary }]}>{notice}</Text>
    </View>
  );
}

function ChartErrorState({ theme, onRetry }: { theme: PineTheme; onRetry: () => void }) {
  return (
    <View style={styles.loaderBox}>
      <Ionicons name="cloud-offline-outline" size={28} color={theme.colors.textTertiary} />
      <Text style={[styles.chartErrorText, { color: theme.colors.textSecondary }]}>
        {CHART_ERROR_MESSAGE}
      </Text>
      <TouchableOpacity
        onPress={onRetry}
        accessibilityRole="button"
        accessibilityLabel="Retry loading charts"
        style={[styles.subBtn, styles.retryBtn, { backgroundColor: theme.colors.accent }]}
      >
        <Text chrome style={[styles.retryText, { color: theme.colors.accentText }]}>Retry</Text>
      </TouchableOpacity>
    </View>
  );
}

/**
 * One directory result: tapping the show opens its preview; the Add button beside it is a
 * separate control, so VoiceOver reaches both.
 */
function DirectoryRow({
  item,
  subscribed,
  busy,
  onPreview,
  onSubscribe,
  theme,
}: {
  item: IdentifiedDirectoryPodcast;
  subscribed: boolean;
  busy: boolean;
  onPreview: () => void;
  onSubscribe: () => void;
  theme: PineTheme;
}) {
  return (
    <View
      style={[
        styles.dirRow,
        { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.separator },
      ]}
    >
      <TouchableOpacity
        activeOpacity={0.7}
        onPress={onPreview}
        accessibilityRole="button"
        accessibilityLabel={directoryRowLabel(item.title, item.author, item.hasVideo)}
        accessibilityHint="Opens a preview"
        style={styles.dirPreviewArea}
      >
        <PodcastArtwork
          uri={item.artworkUrl}
          title={item.title}
          size={56}
          radius={8}
          theme={theme}
          isVideo={item.hasVideo}
        />
        <DirectoryRowText item={item} theme={theme} />
      </TouchableOpacity>
      <TouchableOpacity
        onPress={onSubscribe}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel={subscribeButtonLabel(item.title, subscribed)}
        accessibilityHint={subscribed ? 'Opens the show' : undefined}
        accessibilityState={{ disabled: busy, busy }}
        style={[
          styles.subBtn,
          { backgroundColor: subscribed ? theme.colors.accentSubtle : theme.colors.accent },
        ]}
      >
        {busy ? (
          <ActivityIndicator
            size="small"
            color={subscribed ? theme.colors.accent : theme.colors.accentText}
          />
        ) : (
          <Text
            chrome
            style={[
              styles.subBtnText,
              { color: subscribed ? theme.colors.accent : theme.colors.accentText },
            ]}
          >
            {subscribed ? 'Added ✓' : '+ Add'}
          </Text>
        )}
      </TouchableOpacity>
    </View>
  );
}

function DirectoryRowText({
  item,
  theme,
}: {
  item: IdentifiedDirectoryPodcast;
  theme: PineTheme;
}) {
  // While Text Size raises the row, the badges wrap under a title that needs the width.
  const badgesWrap = useContentAppFactor() > 1;
  return (
    <View style={styles.dirText}>
      <View style={[styles.dirTitleRow, badgesWrap && styles.dirTitleRowWrap]}>
        <Text numberOfLines={1} style={[styles.dirTitle, { color: theme.colors.text }]}>
          {item.title}
        </Text>
        {item.hasVideo ? (
          <View style={[styles.videoBadge, { backgroundColor: theme.colors.accentSubtle }]}>
            <Text chrome style={[styles.videoBadgeText, { color: theme.colors.accent }]}>VIDEO</Text>
          </View>
        ) : null}
        {item.valueBlock ? (
          <View style={[styles.videoBadge, { backgroundColor: 'rgba(245, 158, 11, 0.18)' }]}>
            <Text chrome style={[styles.videoBadgeText, { color: '#F59E0B' }]}>⚡ V4V</Text>
          </View>
        ) : null}
      </View>
      <Text numberOfLines={1} style={[styles.dirAuthor, { color: theme.colors.textSecondary }]}>
        {item.author}
      </Text>
      {item.genres.length > 0 ? (
        <Text numberOfLines={1} style={[styles.dirGenre, { color: theme.colors.textTertiary }]}>
          {item.genres.slice(0, 2).join(' • ')}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  backBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  backText: { fontSize: 16.5 },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchField: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 9,
    paddingHorizontal: 10,
    minHeight: 36,
    gap: 6,
  },
  searchInput: { flex: 1, fontSize: 15, paddingVertical: 0 },
  goBtn: {
    minHeight: 36,
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loaderBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 48,
  },
  chartErrorText: { fontSize: 15, textAlign: 'center', marginTop: 10, paddingHorizontal: 24 },
  searchNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchNoticeText: { flex: 1, fontSize: 13 },
  retryBtn: { marginTop: 16 },
  retryText: { fontSize: 12.5, fontWeight: '700' },
  dirRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  // Carries the row's vertical padding so the whole show area, edges included, opens the preview.
  dirPreviewArea: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
  },
  dirText: { flex: 1, marginHorizontal: 11 },
  dirTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  dirTitleRowWrap: { flexWrap: 'wrap', rowGap: 2 },
  dirTitle: { fontSize: 15, fontWeight: '600', flexShrink: 1 },
  videoBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1.5,
    borderRadius: 4,
  },
  videoBadgeText: {
    fontSize: 9.5,
    fontWeight: '800',
    letterSpacing: 0.4,
  },
  searchMetaBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  filterChipsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  filterChip: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dirAuthor: { fontSize: 12.5, marginTop: 2 },
  dirGenre: { fontSize: 11.5, marginTop: 2 },
  subBtn: {
    minWidth: 74,
    minHeight: 31,
    paddingVertical: 4,
    paddingHorizontal: 12,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  subBtnText: { fontSize: 12.5, fontWeight: '700' },
  manualInputRow: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  manualLabel: { fontSize: 12, fontWeight: '600', marginBottom: 4 },
  manualInput: { fontSize: 15, paddingVertical: 4 },
  bigActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 44,
    paddingVertical: 8,
    borderRadius: 10,
  },
  bigActionText: { fontSize: 15, fontWeight: '700' },
  opmlTextarea: {
    minHeight: 100,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    fontSize: 13,
  },
  urlFieldInput: {
    minHeight: 40,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 14,
  },
  urlProgressTrack: {
    height: 5,
    borderRadius: 3,
    overflow: 'hidden',
    marginTop: 10,
  },
  urlProgressFill: {
    height: '100%',
    borderRadius: 3,
  },
});

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { DirectoryPodcast } from '../../models/types';
import {
  fetchTopPodcastsChart,
  PODCAST_GENRES,
  PodcastGenre,
  searchPodcastsDirectory,
  STARTER_PODCASTS,
} from '../../engine/discovery/directoryService';
import { readTextFileFromUri } from '../../engine/downloads/downloadManager';
import { normalizeFeedUrl } from '../../engine/utils/formatters';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { GroupedSection, SettingsRow } from '../../components/DowncastUI';
import { VoiceSearchButton } from '../../components/VoiceSearchButton';

type AddView =
  | { kind: 'home' }
  | { kind: 'manual' }
  | { kind: 'search' }
  | { kind: 'import' }
  | { kind: 'trending' }
  | { kind: 'genre'; genre: PodcastGenre };

type MediaFilter = 'all' | 'audio' | 'video';

/**
 * Exact Downcast `Add Podcasts` Screen (Screenshot 4):
 *  - Top rows: "Add Podcast Manually", "Search for Podcasts", "Import OPML / Media Files"
 *  - Section "TOP PODCASTS": full alphabetical genre list (All, Arts, Business, Comedy, ...)
 *  - Tapping any item navigates smoothly into that view with "< Add Podcasts" back button
 */
export default function AddTabScreen() {
  const navigation = useNavigation();
  const podcasts = usePineStore((s) => s.podcasts);
  const settings = usePineStore((s) => s.settings);
  const podcastIndexConfigured = usePineStore((s) => s.podcastIndexConfigured);
  const getPodcastIndexCredentials = usePineStore((s) => s.getPodcastIndexCredentials);
  const subscribeToFeed = usePineStore((s) => s.subscribeToFeed);
  const importOpmlXml = usePineStore((s) => s.importOpmlXml);
  const importLocalMediaFile = usePineStore((s) => s.importLocalMediaFile);
  const importMediaFromUrl = usePineStore((s) => s.importMediaFromUrl);
  const playEpisode = usePineStore((s) => s.playEpisode);
  const theme = usePineTheme(settings.theme);

  const [view, setView] = useState<AddView>({ kind: 'home' });

  // Search & Charts state
  const [query, setQuery] = useState('');
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>('all');
  const [results, setResults] = useState<DirectoryPodcast[]>(STARTER_PODCASTS);
  const [hasSearched, setHasSearched] = useState(false);
  const [loadingDirectory, setLoadingDirectory] = useState(false);
  const [subscribingUrls, setSubscribingUrls] = useState<Record<string, boolean>>({});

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

  const navigateToView = useCallback((nextView: AddView) => {
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    searchSeqRef.current += 1;
    setLoadingDirectory(false);
    setView(nextView);
  }, []);

  useEffect(() => {
    return () => {
      searchAbortRef.current?.abort();
    };
  }, []);

  const subscribedFeedUrls = useMemo(
    () => new Set(podcasts.map((p) => normalizeFeedUrl(p.feedUrl))),
    [podcasts]
  );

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
                ? 'Trending Podcasts'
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
              >
                <Ionicons name="chevron-back" size={22} color={theme.colors.textSecondary} />
                <Text style={[styles.backText, { color: theme.colors.textSecondary }]}>
                  Add
                </Text>
              </TouchableOpacity>
            ),
    });
  }, [navigation, view, theme, navigateToView]);

  // Fetch Trending or Genre chart whenever opened
  useEffect(() => {
    if (view.kind !== 'genre' && view.kind !== 'trending') return;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const seq = ++searchSeqRef.current;

    setLoadingDirectory(true);
    getPodcastIndexCredentials()
      .then((creds) =>
        fetchTopPodcastsChart(
          view.kind === 'genre' ? view.genre.itunesGenreId : undefined,
          30,
          settings.discoveryRegion || 'us',
          controller.signal,
          {
            genreKey: view.kind === 'genre' ? view.genre.id : undefined,
            podcastIndexCategory:
              view.kind === 'genre' ? view.genre.podcastIndexCategory : undefined,
            podcastIndexCreds: creds,
          }
        )
      )
      .then((list) => {
        if (!controller.signal.aborted && searchSeqRef.current === seq) {
          setResults(list);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && searchSeqRef.current === seq) {
          setResults(STARTER_PODCASTS);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && searchSeqRef.current === seq) {
          setLoadingDirectory(false);
        }
      });

    return () => controller.abort();
  }, [view, settings.discoveryRegion, podcastIndexConfigured, getPodcastIndexCredentials]);

  const executeSearch = async (searchText: string, filter: MediaFilter) => {
    const trimmed = searchText.trim();
    if (!trimmed) return;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const seq = ++searchSeqRef.current;

    setHasSearched(true);
    setLoadingDirectory(true);
    try {
      const creds = await getPodcastIndexCredentials();
      const found = await searchPodcastsDirectory(
        trimmed,
        30,
        controller.signal,
        settings.discoveryRegion || 'us',
        {
          podcastIndexCreds: creds,
          mediaFilter: filter,
        }
      );
      if (!controller.signal.aborted && searchSeqRef.current === seq) {
        setResults(found);
      }
    } catch (err) {
      if (controller.signal.aborted || searchSeqRef.current !== seq) return;
      Alert.alert(
        'Search Failed',
        err instanceof Error ? err.message : 'Unable to query podcast directory.'
      );
    } finally {
      if (!controller.signal.aborted && searchSeqRef.current === seq) {
        setLoadingDirectory(false);
      }
    }
  };

  const handleSearchSubmit = () => {
    executeSearch(query, mediaFilter).catch(() => {});
  };

  const handleSelectMediaFilter = (nextFilter: MediaFilter) => {
    setMediaFilter(nextFilter);
    if (query.trim()) {
      executeSearch(query, nextFilter).catch(() => {});
    }
  };

  const handleSubscribeDirectory = async (item: DirectoryPodcast) => {
    const key = normalizeFeedUrl(item.feedUrl);
    if (subscribedFeedUrls.has(key)) {
      const existing = podcasts.find((p) => normalizeFeedUrl(p.feedUrl) === key);
      if (existing) router.push(`/podcast/${encodeURIComponent(existing.id)}`);
      return;
    }

    setSubscribingUrls((s) => ({ ...s, [key]: true }));
    try {
      const pod = await subscribeToFeed(item.feedUrl, undefined, {
        fallbackArtworkUrl: item.artworkUrl,
        fallbackValueBlock: item.valueBlock,
      });
      Alert.alert('Subscribed', `Added "${pod.title}" to your Podcasts.`);
    } catch (err) {
      Alert.alert(
        'Subscription Failed',
        err instanceof Error ? err.message : 'Could not fetch RSS feed.'
      );
    } finally {
      setSubscribingUrls((s) => {
        const next = { ...s };
        delete next[key];
        return next;
      });
    }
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

  const handleImportMediaFiles = async () => {
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['audio/*', 'video/*'],
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets || picked.assets.length === 0) return;

      setImportingMedia(true);
      let count = 0;
      for (const asset of picked.assets) {
        await importLocalMediaFile({
          uri: asset.uri,
          name: asset.name,
          mimeType: asset.mimeType,
          size: asset.size,
        });
        count++;
      }
      Alert.alert(
        'Media Imported',
        `Imported ${count} file(s) into "Imported Media" in your Podcasts tab.`,
        [
          {
            text: 'View in Podcasts',
            onPress: () => router.push('/(tabs)/podcasts'),
          },
          { text: 'OK' },
        ]
      );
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
          keyExtractor={(item) => `${item.id}_${item.feedUrl}`}
          ListEmptyComponent={
            <View style={styles.loaderBox}>
              <Text style={{ color: theme.colors.textSecondary }}>
                {view.kind === 'search' && !hasSearched
                  ? 'Type a podcast name or topic to search.'
                  : 'No podcasts found.'}
              </Text>
            </View>
          }
          renderItem={({ item }) => {
            const key = normalizeFeedUrl(item.feedUrl);
            const isSubbed = subscribedFeedUrls.has(key);
            const isBusy = Boolean(subscribingUrls[key]);
            return (
              <View
                style={[
                  styles.dirRow,
                  {
                    backgroundColor: theme.colors.surface,
                    borderBottomColor: theme.colors.separator,
                  },
                ]}
              >
                <PodcastArtwork
                  uri={item.artworkUrl}
                  title={item.title}
                  size={56}
                  radius={8}
                  theme={theme}
                  isVideo={item.hasVideo}
                />
                <View style={styles.dirText}>
                  <View style={styles.dirTitleRow}>
                    <Text
                      numberOfLines={1}
                      style={[styles.dirTitle, { color: theme.colors.text }]}
                    >
                      {item.title}
                    </Text>
                    {item.hasVideo ? (
                      <View
                        style={[
                          styles.videoBadge,
                          { backgroundColor: theme.colors.accentSubtle },
                        ]}
                      >
                        <Text
                          style={[styles.videoBadgeText, { color: theme.colors.accent }]}
                        >
                          VIDEO
                        </Text>
                      </View>
                    ) : null}
                    {item.valueBlock ? (
                      <View
                        style={[
                          styles.videoBadge,
                          { backgroundColor: 'rgba(245, 158, 11, 0.18)' },
                        ]}
                      >
                        <Text style={[styles.videoBadgeText, { color: '#F59E0B' }]}>
                          ⚡ V4V
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Text
                    numberOfLines={1}
                    style={[styles.dirAuthor, { color: theme.colors.textSecondary }]}
                  >
                    {item.author}
                  </Text>
                  {item.genres.length > 0 ? (
                    <Text
                      numberOfLines={1}
                      style={[styles.dirGenre, { color: theme.colors.textTertiary }]}
                    >
                      {item.genres.slice(0, 2).join(' • ')}
                    </Text>
                  ) : null}
                </View>
                <TouchableOpacity
                  onPress={() => handleSubscribeDirectory(item)}
                  disabled={isBusy}
                  style={[
                    styles.subBtn,
                    {
                      backgroundColor: isSubbed
                        ? theme.colors.accentSubtle
                        : theme.colors.accent,
                    },
                  ]}
                >
                  {isBusy ? (
                    <ActivityIndicator size="small" color={theme.colors.accentText} />
                  ) : (
                    <Text
                      style={{
                        color: isSubbed ? theme.colors.accent : theme.colors.accentText,
                        fontSize: 12.5,
                        fontWeight: '700',
                      }}
                    >
                      {isSubbed ? 'Added ✓' : '+ Add'}
                    </Text>
                  )}
                </TouchableOpacity>
              </View>
            );
          }}
        />
      )}
    </>
  );

  // ── HOME VIEW (EXACT DOWNCAST SCREENSHOT 4) ────────────────────────────────
  if (view.kind === 'home') {
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
        contentContainerStyle={{ paddingBottom: 40 }}
      >
        <GroupedSection theme={theme}>
          <SettingsRow
            title="Trending Podcasts"
            subtitle={
              podcastIndexConfigured
                ? 'Live charts via Podcast Index + Apple'
                : 'Live charts via Apple Podcasts'
            }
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

        <View
          style={[
            styles.directoryStatusBanner,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <View style={{ flex: 1 }}>
            <Text style={[styles.directoryStatusTitle, { color: theme.colors.text }]}>
              Directory: {podcastIndexConfigured ? 'Podcast Index + Apple' : 'Apple + fyyd'}
            </Text>
            <Text
              style={[
                styles.directoryStatusSub,
                { color: theme.colors.textSecondary },
              ]}
            >
              {podcastIndexConfigured
                ? '4M+ live podcasts & fresh artwork lookup active'
                : 'Add a free Podcast Index API key for 4M+ shows & live charts'}
            </Text>
          </View>
          <TouchableOpacity
            onPress={() => router.push('/settings/global?openPodcastIndex=1')}
            style={[
              styles.directoryConfigBtn,
              { backgroundColor: theme.colors.accentSubtle },
            ]}
          >
            <Text
              style={{
                color: theme.colors.accent,
                fontSize: 12,
                fontWeight: '700',
              }}
            >
              {podcastIndexConfigured ? 'Manage' : 'Set Key'}
            </Text>
          </TouchableOpacity>
        </View>

        <GroupedSection title="Top Podcasts" theme={theme}>
          {PODCAST_GENRES.map((genre, idx) => (
            <SettingsRow
              key={genre.id}
              title={genre.name}
              onPress={() => navigateToView({ kind: 'genre', genre })}
              isLast={idx === PODCAST_GENRES.length - 1}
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
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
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
              { backgroundColor: theme.isDark ? '#1A211D' : '#EFEFEF' },
            ]}
          >
            <Ionicons name="search" size={16} color={theme.colors.textTertiary} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              onSubmitEditing={handleSearchSubmit}
              autoFocus
              placeholder="Search podcasts…"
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
            style={[styles.goBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Text style={{ color: theme.colors.accentText, fontWeight: '700', fontSize: 13 }}>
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
          <View style={styles.filterChipsRow}>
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

          <TouchableOpacity
            onPress={() => router.push('/settings/global?openPodcastIndex=1')}
            style={[
              styles.dirSourcePill,
              {
                backgroundColor: theme.colors.accentSubtle,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Ionicons
              name={podcastIndexConfigured ? 'checkmark-circle' : 'key-outline'}
              size={12}
              color={theme.colors.accent}
            />
            <Text style={[styles.dirSourcePillText, { color: theme.colors.accent }]}>
              {podcastIndexConfigured ? 'Podcast Index + Apple' : 'Apple + fyyd'}
            </Text>
          </TouchableOpacity>
        </View>
        {renderDirectoryList()}
      </View>
    );
  }

  // ── TRENDING & GENRE CHART SUBVIEW ─────────────────────────────────────────
  if (view.kind === 'genre' || view.kind === 'trending') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        {renderDirectoryList()}
      </View>
    );
  }

  // ── ADD PODCAST MANUALLY SUBVIEW ───────────────────────────────────────────
  if (view.kind === 'manual') {
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
        contentContainerStyle={{ paddingBottom: 40 }}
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
              placeholderTextColor={theme.colors.textTertiary}
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.manualInput, { color: theme.colors.text }]}
            />
          </View>
          <View style={styles.manualInputRow}>
            <Text style={[styles.manualLabel, { color: theme.colors.textSecondary }]}>
              Password (Optional — stored in Keychain)
            </Text>
            <TextInput
              value={manualPassword}
              onChangeText={setManualPassword}
              placeholder="Password"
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
            style={[styles.bigActionBtn, { backgroundColor: theme.colors.accent }]}
          >
            {addingManual ? (
              <ActivityIndicator color={theme.colors.accentText} />
            ) : (
              <Ionicons name="add-circle-outline" size={20} color={theme.colors.accentText} />
            )}
            <Text style={[styles.bigActionText, { color: theme.colors.accentText }]}>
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
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={{ paddingBottom: 40 }}
    >
      <GroupedSection
        title="Import OPML Subscriptions"
        footer='Tip: You can also export OPML from Downcast and choose "Send to Application → Spruce" directly from iOS!'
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
            style={[
              styles.bigActionBtn,
              {
                marginTop: 10,
                backgroundColor: opmlPasteText.trim()
                  ? theme.colors.accent
                  : theme.colors.border,
              },
            ]}
          >
            <Text style={[styles.bigActionText, { color: theme.colors.accentText }]}>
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
              <ActivityIndicator size="small" color={theme.colors.accentText} />
            ) : (
              <Ionicons
                name="cloud-download-outline"
                size={18}
                color={theme.colors.accentText}
              />
            )}
            <Text style={[styles.bigActionText, { color: theme.colors.accentText }]}>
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
    height: 36,
    gap: 6,
  },
  searchInput: { flex: 1, fontSize: 15, paddingVertical: 0 },
  goBtn: {
    height: 36,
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
  dirRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  dirText: { flex: 1, marginHorizontal: 11 },
  dirTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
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
  directoryStatusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginHorizontal: 16,
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  directoryStatusTitle: {
    fontSize: 13.5,
    fontWeight: '700',
  },
  directoryStatusSub: {
    fontSize: 12,
    marginTop: 2,
  },
  directoryConfigBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 7,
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
  dirSourcePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dirSourcePillText: {
    fontSize: 11,
    fontWeight: '700',
  },
  dirAuthor: { fontSize: 12.5, marginTop: 2 },
  dirGenre: { fontSize: 11.5, marginTop: 2 },
  subBtn: {
    minWidth: 74,
    height: 31,
    paddingHorizontal: 12,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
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
    height: 44,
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
    height: 40,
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

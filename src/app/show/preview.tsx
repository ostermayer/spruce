import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, FlatList, StyleSheet, TouchableOpacity, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '../../components/ScaledText';
import { useReadableContentStyle } from '../../components/safeLayout';
import { addDirectoryShow } from '../../components/addDirectoryShow';
import { requestDownloadNow } from '../../components/downloadNow';
import { findEpisodeById } from '../../components/DowncastUI';
import { EpisodeActionSheet } from '../../components/EpisodeActionSheet';
import { EpisodeRow } from '../../components/EpisodeRow';
import { AddShowButton, ShowPreviewHeader } from '../../components/ShowPreviewHeader';
import { useDeviceOffline } from '../../components/useSuperSearch';
import { takePreviewHandoff } from '../../engine/discovery/previewHandoff';
import { previewContent, previewHeader, showRoute, type PreviewContent } from '../../engine/discovery/previewModel';
import { directoryIdentityOf } from '../../engine/discovery/savedShowIdentities';
import type { IdentifiedDirectoryPodcast } from '../../engine/discovery/showIdentity';
import { isSubscribedShow } from '../../engine/library/hiddenShows';
import { fetchAndParseFeed } from '../../engine/parser/feedParser';
import { normalizeFeedUrl } from '../../engine/utils/formatters';
import { showPreviewDescription } from '../../engine/utils/uiLabels';
import type { DirectoryPodcast, Episode, Podcast } from '../../models/types';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';

function usePreviewFeed(feedUrl: string) {
  const offline = useDeviceOffline();
  const [attempt, setAttempt] = useState(0);
  const [live, setLive] = useState<PreviewContent>();
  const [failed, setFailed] = useState(false);
  useFocusEffect(useCallback(() => {
    if (live || (offline && !attempt)) return;
    const controller = new AbortController();
    const { signal } = controller;
    setFailed(false);
    fetchAndParseFeed(feedUrl, { signal }).then(({ parsed }) => {
      if (signal.aborted) return;
      if (parsed) setLive(parsed);
      else setFailed(true);
    }).catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt, feedUrl, live, offline]));
  const state = live ? 'loaded' : offline ? 'offline' : failed ? 'failed' : 'loading';
  return { live, state, retry: () => setAttempt(n => n + 1) };
}

function usePreviewContent(feedUrl: string, live?: PreviewContent, row?: DirectoryPodcast) {
  const podcasts = usePineStore(s => s.podcasts);
  const episodes = usePineStore(s => s.episodes);
  const stored = useMemo(() => {
    const url = normalizeFeedUrl(feedUrl);
    return podcasts.find(p => normalizeFeedUrl(p.feedUrl) === url);
  }, [feedUrl, podcasts]);
  const content = useMemo(
    () => previewContent(live, stored, episodes, row), [live, stored, episodes, row]
  );
  const subscribed = stored && isSubscribedShow(stored) ? stored : undefined;
  return { content, subscribed };
}

function useAddShow(feedUrl: string, row?: IdentifiedDirectoryPodcast, subscribed?: Podcast) {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    if (lock.current) return;
    if (subscribed) return router.push(showRoute(subscribed));
    lock.current = true;
    setBusy(true);
    try {
      await addDirectoryShow(feedUrl, row);
    } catch (err) {
      Alert.alert('Subscription Failed', err instanceof Error ? err.message : 'Could not fetch RSS feed.');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return { busy, add };
}

async function actOnEpisode(
  action: 'play' | 'download', episode: Episode, content: PreviewContent,
  row?: IdentifiedDirectoryPodcast
) {
  const store = usePineStore.getState();
  const saved = findEpisodeById(store.episodes, episode.id);
  try {
    const id = saved?.id ?? await store.saveHiddenEpisode(content, episode.id, row && directoryIdentityOf(row));
    if (!id) throw new Error('This episode is no longer available.');
    const current = usePineStore.getState();
    if (action === 'play') {
      if (id === current.playback.currentEpisodeId) await current.togglePlayPause({ warmVideoLookup: true });
      else await current.playEpisode(id, { warmVideoLookup: true });
    } else if (saved?.downloadStatus === 'downloading' || saved?.downloadStatus === 'queued') {
      current.cancelDownload(id);
    } else {
      requestDownloadNow(id);
    }
  } catch (err) {
    Alert.alert(action === 'play' ? 'Playback Error' : 'Download Error', err instanceof Error ? err.message : String(err));
  }
}

function PreviewEpisode({ item, content, row, onMenu }: {
  item: Episode;
  content: PreviewContent;
  row?: IdentifiedDirectoryPodcast;
  onMenu: (id: string) => void;
}) {
  const theme = usePineTheme();
  const [expanded, setExpanded] = useState(false);
  const current = usePineStore(s => s.playback.currentEpisodeId === item.id);
  const playing = usePineStore(s => current && s.playback.isPlaying);
  const details = () => setExpanded(value => !value);
  const menu = () => findEpisodeById(usePineStore.getState().episodes, item.id) ? onMenu(item.id) : details();
  return (
    <EpisodeRow
      episode={item}
      podcast={content.podcast}
      theme={theme}
      isCurrentEpisode={current}
      isPlaying={playing}
      previewExpanded={expanded}
      onPressDetails={details}
      onOpenMenu={menu}
      onPressPlay={() => actOnEpisode('play', item, content, row)}
      onPressDownloadAction={() => actOnEpisode('download', item, content, row)}
    />
  );
}

function PreviewStatus({ state, retry }: Pick<ReturnType<typeof usePreviewFeed>, 'state' | 'retry'>) {
  const theme = usePineTheme();
  if (state === 'loaded') return null;
  if (state === 'loading') return (
    <ActivityIndicator accessibilityLabel="Loading episodes" style={styles.status} color={theme.colors.accent} />
  );
  return (
    <View style={styles.status}>
      <Text style={{ color: theme.colors.textSecondary }}>
        {state === 'offline' ? 'You’re offline. Connect to load all episodes.' : 'Couldn’t load the full episode list.'}
      </Text>
      <TouchableOpacity accessibilityRole="button" onPress={retry} style={styles.retry}>
        <Text chrome style={{ color: theme.colors.accent }}>Retry</Text>
      </TouchableOpacity>
    </View>
  );
}

function PreviewHeading({ show, busy, subscribed, add, state, retry }: {
  show?: DirectoryPodcast;
  subscribed: boolean;
} & ReturnType<typeof useAddShow> & Pick<ReturnType<typeof usePreviewFeed>, 'state' | 'retry'>) {
  const theme = usePineTheme();
  return (
    <>
      {show && (
        <>
          <ShowPreviewHeader show={show} theme={theme} />
          <AddShowButton title={show.title} subscribed={subscribed} busy={busy} onPress={add} theme={theme} />
          <Text style={[styles.description, { color: theme.colors.text }]}>{showPreviewDescription(show.description)}</Text>
        </>
      )}
      <PreviewStatus state={state} retry={retry} />
    </>
  );
}

function ShowPreview({ feedUrl }: { feedUrl: string }) {
  const theme = usePineTheme();
  const { bottom } = useSafeAreaInsets();
  const column = useReadableContentStyle();
  const [row] = useState(() => takePreviewHandoff(feedUrl));
  const [menu, setMenu] = useState<string | null>(null);
  const { live, state, retry } = usePreviewFeed(feedUrl);
  const { content, subscribed } = usePreviewContent(feedUrl, live, row);
  const button = useAddShow(feedUrl, row, subscribed);
  const show = previewHeader(row, content, !!live);
  const navigation = useNavigation();
  const title = show?.title || 'Show Preview';
  useLayoutEffect(() => { navigation.setOptions({ title }); }, [navigation, title]);
  return (
    <>
      <FlatList
        style={{ backgroundColor: theme.colors.background }}
        contentContainerStyle={[column, { paddingBottom: bottom + 16 }]}
        ListHeaderComponent={
          <PreviewHeading show={show} subscribed={!!subscribed} {...button} state={state} retry={retry} />
        }
        data={content?.episodes ?? []}
        keyExtractor={item => item.id}
        renderItem={({ item }) => content
          ? <PreviewEpisode item={item} content={content} row={row} onMenu={setMenu} />
          : null}
      />
      <EpisodeActionSheet episodeId={menu} visible={!!menu} onClose={() => setMenu(null)} theme={theme} />
    </>
  );
}

export default function ShowPreviewScreen() {
  const { feedUrl } = useLocalSearchParams<{ feedUrl: string }>();
  const url = typeof feedUrl === 'string' ? normalizeFeedUrl(feedUrl) : '';
  return <ShowPreview key={url} feedUrl={url} />;
}

const styles = StyleSheet.create({
  description: { fontSize: 15, lineHeight: 21, paddingHorizontal: 18, paddingVertical: 14 },
  status: { padding: 18, alignItems: 'center' },
  retry: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 18 },
});

import React, { useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Platform,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../components/ScaledText';
import { router, useIsFocused } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { selectPodcastsById, usePineStore } from '../store/usePineStore';
import { useFocusGatedStore } from '../components/focusGatedStore';
import { PINE_TYPOGRAPHY, usePineTheme } from '../theme/theme';
import { Episode } from '../models/types';
import { resolveEffectivePlaybackRules } from '../engine/downloads/retentionRules';
import {
  resolveEpisodeArtwork,
  resolvePodcastArtwork,
} from '../engine/utils/artwork';
import { formatFileSize } from '../engine/utils/formatters';
import {
  DownloadProgressRing,
  GroupedSection,
  SettingsRow,
} from '../components/DowncastUI';
import { PodcastArtwork } from '../components/PodcastArtwork';
import { EpisodeRow } from '../components/EpisodeRow';
import { EpisodeActionSheet } from '../components/EpisodeActionSheet';
import { requestDownloadNow } from '../components/downloadNow';
import {
  closeAllOpenSwipeRows,
  SwipeToDeleteRow,
} from '../components/SwipeToDeleteRow';
import { useHorizontalSafeArea } from '../components/safeLayout';
import { useDeviceFreeSpace } from '../components/useDeviceFreeSpace';

const CLEANUP_FAILED_TITLE = 'Cleanup Failed';
const CLEANUP_FAILED_MESSAGE = 'Some downloads may not have been deleted. Try again.';

export default function OfflineStorageScreen() {
  const isFocused = useIsFocused();
  const episodes = useFocusGatedStore(isFocused, (s) => s.episodes);
  const podcasts = useFocusGatedStore(isFocused, (s) => s.podcasts);
  const settings = usePineStore((s) => s.settings);
  // Only what this screen needs: the status tick replaces the playback slice 4x per second.
  const currentEpisodeId = usePineStore((s) => s.playback.currentEpisodeId);
  const isPlaying = usePineStore((s) => s.playback.isPlaying);
  const playback = useMemo(
    () => ({ currentEpisodeId, isPlaying }),
    [currentEpisodeId, isPlaying]
  );
  const downloadProgressById = useFocusGatedStore(isFocused, (s) => s.downloadProgressById);
  const networkBlockKind = usePineStore((s) => s.networkBlockKind);

  const playEpisode = usePineStore((s) => s.playEpisode);
  const togglePlayPause = usePineStore((s) => s.togglePlayPause);
  const cancelDownload = usePineStore((s) => s.cancelDownload);
  const deleteDownload = usePineStore((s) => s.deleteDownload);
  const deleteImportedEpisode = usePineStore((s) => s.deleteImportedEpisode);
  const deleteAllPlayedDownloads = usePineStore((s) => s.deleteAllPlayedDownloads);
  const deleteAllDownloads = usePineStore((s) => s.deleteAllDownloads);
  const deleteDownloadsForPodcast = usePineStore((s) => s.deleteDownloadsForPodcast);

  const theme = usePineTheme(settings.theme);
  const sidePadding = useHorizontalSafeArea();
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string | null>(null);

  const podcastsById = useMemo(() => selectPodcastsById(podcasts), [podcasts]);

  const activeDownloads = useMemo(
    () => episodes.filter((e) => e.downloadStatus === 'downloading'),
    [episodes]
  );

  const queuedDownloads = useMemo(
    () => episodes.filter((e) => e.downloadStatus === 'queued'),
    [episodes]
  );

  const failedDownloads = useMemo(
    () => episodes.filter((e) => e.downloadStatus === 'failed'),
    [episodes]
  );

  const downloadedEpisodes = useMemo(
    () =>
      episodes
        .filter((e) => e.downloadStatus === 'downloaded')
        .sort((a, b) => (b.downloadedAt ?? b.pubDate) - (a.downloadedAt ?? a.pubDate)),
    [episodes]
  );

  const storageByPodcast = useMemo(() => {
    // `deletable` matches what Delete Downloads removes: starred and playing episodes stay.
    const map = new Map<
      string,
      { count: number; bytes: number; deletable: number; starredKept: number }
    >();
    let totalBytes = 0;
    for (const ep of downloadedEpisodes) {
      const sz = ep.fileSizeBytes || 0;
      totalBytes += sz;
      if (podcastsById[ep.podcastId]?.notSubscribed) continue;
      const cur = map.get(ep.podcastId) ?? { count: 0, bytes: 0, deletable: 0, starredKept: 0 };
      cur.count++;
      cur.bytes += sz;
      if (ep.isStarred) cur.starredKept++;
      else if (ep.id !== playback.currentEpisodeId) cur.deletable++;
      map.set(ep.podcastId, cur);
    }
    const breakdown = Array.from(map.entries())
      .map(([podcastId, info]) => ({
        podcastId,
        title: podcastsById[podcastId]?.title ?? 'Unknown Show',
        ...info,
      }))
      .sort((a, b) => b.bytes - a.bytes);
    return { totalBytes, breakdown };
  }, [downloadedEpisodes, podcastsById, playback.currentEpisodeId]);

  const availableDiskBytes = useDeviceFreeSpace({
    downloadedCount: downloadedEpisodes.length,
    downloadedBytes: storageByPodcast.totalBytes,
    unfinishedCount: activeDownloads.length + queuedDownloads.length + failedDownloads.length,
  });

  const deletableDownloadedCount = useMemo(
    () =>
      downloadedEpisodes.filter(
        (e) =>
          !e.isStarred &&
          e.id !== playback.currentEpisodeId &&
          !podcastsById[e.podcastId]?.isImportedMedia
      ).length,
    [downloadedEpisodes, playback.currentEpisodeId, podcastsById]
  );

  const playedDownloadCount = useMemo(
    () =>
      downloadedEpisodes.filter(
        (e) =>
          e.isPlayed &&
          !e.isStarred &&
          e.id !== playback.currentEpisodeId &&
          !podcastsById[e.podcastId]?.isImportedMedia
      ).length,
    [downloadedEpisodes, playback.currentEpisodeId, podcastsById]
  );

  const handleRowDeleteAction = (ep: Episode) => {
    const pod = podcastsById[ep.podcastId];
    if (pod?.isImportedMedia) {
      Alert.alert(
        'Delete Imported File',
        `Permanently remove imported file "${ep.title}" from Spruce?`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Delete',
            style: 'destructive',
            onPress: () => deleteImportedEpisode(ep.id).catch(() => {}),
          },
        ]
      );
      return;
    }
    Alert.alert(
      'Delete Download',
      `Remove local media for "${ep.title}"?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () =>
            deleteDownload(ep.id).catch((err) =>
              Alert.alert(
                'Delete Error',
                err instanceof Error ? err.message : String(err)
              )
            ),
        },
      ]
    );
  };

  const handleConfirmDeleteShowDownloads = (item: {
    podcastId: string;
    title: string;
    count: number;
    deletable: number;
    starredKept: number;
  }) => {
    const starredNote =
      item.starredKept > 0
        ? ` ${item.starredKept} starred episode${item.starredKept === 1 ? ' is' : 's are'} kept.`
        : '';
    if (item.deletable === 0) {
      Alert.alert(
        'Nothing to Delete',
        `The downloads of "${item.title}" are starred or playing now, so they are kept.`
      );
      return;
    }
    Alert.alert(
      'Delete Downloads',
      `Delete ${item.deletable} downloaded episode${item.deletable === 1 ? '' : 's'} for "${item.title}"?${starredNote} Your subscription and play progress are preserved.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete Downloads',
          style: 'destructive',
          onPress: async () => {
            try {
              const res = await deleteDownloadsForPodcast(item.podcastId);
              if (res.deletedCount === 0 && res.skippedCurrent) {
                Alert.alert(
                  'Currently Playing',
                  'Cannot delete the currently playing episode. Switch to another episode first.'
                );
              }
            } catch (err) {
              Alert.alert(
                'Delete Error',
                err instanceof Error ? err.message : String(err)
              );
            }
          },
        },
      ]
    );
  };

  const renderHeader = () => (
    <View>
      {/* Storage Overview Card */}
      <GroupedSection title="Storage Overview" theme={theme}>
        <SettingsRow
          icon="hardware-chip-outline"
          title="Downloaded Episodes"
          value={`${downloadedEpisodes.length} (${formatFileSize(storageByPodcast.totalBytes) || '0 MB'})`}
          theme={theme}
        />
        {availableDiskBytes > 0 ? (
          <SettingsRow
            icon="phone-portrait-outline"
            title="Available Device Space"
            value={formatFileSize(availableDiskBytes)}
            theme={theme}
          />
        ) : null}
        <SettingsRow
          icon="checkmark-done-outline"
          title="Delete All Played Downloads"
          subtitle="Keeps starred, imported, and currently playing episodes"
          value={playedDownloadCount > 0 ? `${playedDownloadCount}` : 'None'}
          destructive={playedDownloadCount > 0}
          showChevron={false}
          onPress={() => {
            if (playedDownloadCount === 0) return;
            Alert.alert(
              'Delete Played Downloads',
              `Delete ${playedDownloadCount} played download${playedDownloadCount === 1 ? '' : 's'}? Starred, imported, and currently playing episodes are kept.`,
              [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Delete Played',
                  style: 'destructive',
                  onPress: async () => {
                    try {
                      const removed = await deleteAllPlayedDownloads();
                      Alert.alert('Cleaned Up', `Deleted ${removed} played download(s).`);
                    } catch {
                      Alert.alert(CLEANUP_FAILED_TITLE, CLEANUP_FAILED_MESSAGE);
                    }
                  },
                },
              ]
            );
          }}
          theme={theme}
        />
        <SettingsRow
          icon="trash-outline"
          title="Delete All Downloaded Episodes"
          subtitle="Keeps starred, imported local files & currently playing episode"
          value={deletableDownloadedCount > 0 ? `${deletableDownloadedCount}` : 'None'}
          destructive={deletableDownloadedCount > 0}
          showChevron={false}
          isLast
          onPress={() => {
            if (deletableDownloadedCount === 0) return;
            Alert.alert(
              'Delete All Downloads',
              `Remove ${deletableDownloadedCount} locally downloaded podcast media file(s)? Your subscriptions, starred episodes, imported files, and play progress are preserved.`,
              [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Delete All',
                  style: 'destructive',
                  onPress: async () => {
                    try {
                      const count = await deleteAllDownloads();
                      Alert.alert('Done', `Deleted ${count} file(s).`);
                    } catch {
                      Alert.alert(CLEANUP_FAILED_TITLE, CLEANUP_FAILED_MESSAGE);
                    }
                  },
                },
              ]
            );
          }}
          theme={theme}
        />
      </GroupedSection>

      {/* Active Downloads Queue */}
      {activeDownloads.length > 0 ? (
        <GroupedSection title={`Active Transfers (${activeDownloads.length})`} theme={theme}>
          {activeDownloads.map((ep, idx) => {
            const pod = podcastsById[ep.podcastId];
            const artUri = resolveEpisodeArtwork(ep, pod);
            const pct = downloadProgressById[ep.id] ?? ep.downloadProgress ?? 0;
            return (
              <SwipeToDeleteRow
                key={ep.id}
                enabled
                actionLabel="Cancel"
                actionIcon="close-circle-outline"
                actionWidth={88}
                allowFullSwipe
                accessibilityLabel={`Cancel download for ${ep.title}`}
                onAction={() => cancelDownload(ep.id)}
              >
                <View
                  style={[
                    styles.transferRow,
                    { backgroundColor: theme.colors.surface },
                    idx < activeDownloads.length - 1 && {
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: theme.colors.separator,
                    },
                  ]}
                >
                <PodcastArtwork
                  uri={artUri}
                  title={pod?.title ?? ep.title}
                  size={44}
                  radius={6}
                  theme={theme}
                  isImportedMedia={pod?.isImportedMedia}
                  isVideo={ep.mediaType === 'video'}
                />
                <View style={{ flex: 1, marginHorizontal: 10 }}>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.text, fontWeight: '600', fontSize: 14 }}
                  >
                    {ep.title}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{
                      color: theme.colors.textSecondary,
                      fontSize: 12,
                      marginTop: 2,
                    }}
                  >
                    {pod?.title} • {Math.round(pct * 100)}%
                  </Text>
                </View>
                <DownloadProgressRing progress={pct} size={24} theme={theme} />
                <TouchableOpacity
                  onPress={() => cancelDownload(ep.id)}
                  hitSlop={8}
                  style={{ marginLeft: 8 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Cancel download of ${ep.title}`}
                >
                  <Ionicons name="close-circle" size={22} color={theme.colors.destructive} />
                </TouchableOpacity>
                </View>
              </SwipeToDeleteRow>
            );
          })}
        </GroupedSection>
      ) : null}

      {/* Queued Downloads (Waiting for slot, Wi-Fi, or resume) */}
      {queuedDownloads.length > 0 ? (
        <GroupedSection
          title={`Queued Downloads (${queuedDownloads.length})`}
          footer="Queued episodes download automatically up to your Concurrent Downloads limit, or tap Now to start immediately."
          theme={theme}
        >
          {queuedDownloads.map((ep, idx) => {
            const pod = podcastsById[ep.podcastId];
            const artUri = resolveEpisodeArtwork(ep, pod);
            const queueLabel = settings.downloadQueuePaused
              ? 'Paused'
              : networkBlockKind === 'offline'
                ? 'Offline'
                : networkBlockKind === 'wifi_only'
                  ? 'Waiting for Wi-Fi'
                  : 'Queued';
            return (
              <SwipeToDeleteRow
                key={ep.id}
                enabled
                actionLabel="Cancel"
                actionIcon="close-circle-outline"
                actionWidth={88}
                allowFullSwipe
                accessibilityLabel={`Cancel queued download for ${ep.title}`}
                onAction={() => cancelDownload(ep.id)}
              >
                <View
                  style={[
                    styles.transferRow,
                    { backgroundColor: theme.colors.surface },
                    idx < queuedDownloads.length - 1 && {
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: theme.colors.separator,
                    },
                  ]}
                >
                <PodcastArtwork
                  uri={artUri}
                  title={pod?.title ?? ep.title}
                  size={44}
                  radius={6}
                  theme={theme}
                  isImportedMedia={pod?.isImportedMedia}
                  isVideo={ep.mediaType === 'video'}
                />
                <View style={{ flex: 1, marginHorizontal: 10 }}>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.text, fontWeight: '600', fontSize: 14 }}
                  >
                    {ep.title}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{
                      color: theme.colors.textSecondary,
                      fontSize: 12,
                      marginTop: 2,
                    }}
                  >
                    {pod?.title} • {queueLabel}
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={() => requestDownloadNow(ep.id)}
                  accessibilityRole="button"
                  accessibilityLabel={`Download ${ep.title} now`}
                  hitSlop={6}
                  style={[styles.nowBtn, { backgroundColor: theme.colors.accentSubtle }]}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '700' }}>
                    Now
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => cancelDownload(ep.id)}
                  hitSlop={8}
                  style={{ marginLeft: 8 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Cancel queued download of ${ep.title}`}
                >
                  <Ionicons name="close-circle-outline" size={21} color={theme.colors.textTertiary} />
                </TouchableOpacity>
                </View>
              </SwipeToDeleteRow>
            );
          })}
        </GroupedSection>
      ) : null}

      {/* Failed Downloads */}
      {failedDownloads.length > 0 ? (
        <GroupedSection title={`Failed Downloads (${failedDownloads.length})`} theme={theme}>
          {failedDownloads.map((ep, idx) => {
            const pod = podcastsById[ep.podcastId];
            const artUri = resolveEpisodeArtwork(ep, pod);
            return (
              <SwipeToDeleteRow
                key={ep.id}
                enabled
                actionLabel="Remove"
                actionIcon="close-circle-outline"
                actionWidth={88}
                allowFullSwipe
                accessibilityLabel={`Remove failed download ${ep.title}`}
                onAction={() => cancelDownload(ep.id)}
              >
                <SettingsRow
                  leftElement={
                  <PodcastArtwork
                    uri={artUri}
                    title={pod?.title ?? ep.title}
                    size={42}
                    radius={6}
                    theme={theme}
                    isImportedMedia={pod?.isImportedMedia}
                    isVideo={ep.mediaType === 'video'}
                  />
                }
                title={ep.title}
                subtitle={`${pod?.title ? `${pod.title} · ` : ''}${ep.downloadError || 'Transfer failed — tap to retry'}`}
                rightElement={
                  <Ionicons
                    name="refresh-circle-outline"
                    size={22}
                    color={theme.colors.destructive}
                  />
                }
                onPress={() => requestDownloadNow(ep.id, 'Retry Failed')}
                isLast={idx === failedDownloads.length - 1}
                theme={theme}
              />
              </SwipeToDeleteRow>
            );
          })}
        </GroupedSection>
      ) : null}

      {/* Storage Breakdown by Show */}
      {storageByPodcast.breakdown.length > 0 ? (
        <GroupedSection title="Storage by Podcast" theme={theme}>
          {storageByPodcast.breakdown.map((item, idx) => {
            const pod = podcastsById[item.podcastId];
            const artUri = resolvePodcastArtwork(pod);
            return (
              <SwipeToDeleteRow
                key={item.podcastId}
                enabled={Boolean(!pod?.isImportedMedia && item.count > 0)}
                actionLabel={'Delete\nDownloads'}
                actionIcon="trash-outline"
                actionWidth={112}
                allowFullSwipe={false}
                accessibilityLabel={`Delete ${item.deletable} downloaded episodes for ${item.title}`}
                onAction={() => handleConfirmDeleteShowDownloads(item)}
              >
                <SettingsRow
                  leftElement={
                  <PodcastArtwork
                    uri={artUri}
                    title={item.title}
                    size={40}
                    radius={6}
                    theme={theme}
                    isImportedMedia={pod?.isImportedMedia}
                  />
                }
                title={item.title}
                subtitle={`${item.count} downloaded episode${item.count === 1 ? '' : 's'}`}
                value={formatFileSize(item.bytes) || '—'}
                onPress={() => router.push(`/podcast/${encodeURIComponent(item.podcastId)}`)}
                isLast={idx === storageByPodcast.breakdown.length - 1}
                theme={theme}
              />
              </SwipeToDeleteRow>
            );
          })}
        </GroupedSection>
      ) : null}

      <View style={{ marginTop: 18 }}>
        <Text style={[styles.sectionHeader, { color: theme.colors.textSecondary }]}>
          OFFLINE LIBRARY ({downloadedEpisodes.length})
        </Text>
      </View>
    </View>
  );

  return (
    <View style={[{ flex: 1, backgroundColor: theme.colors.groupedBackground }, sidePadding]}>
      <FlatList
        data={downloadedEpisodes}
        keyExtractor={(ep) => ep.id}
        contentContainerStyle={{ paddingBottom: 40 }}
        onScrollBeginDrag={closeAllOpenSwipeRows}
        windowSize={7}
        maxToRenderPerBatch={8}
        initialNumToRender={10}
        removeClippedSubviews={Platform.OS === 'android'}
        // An element, not a component: a new function each render would remount the header on
        // every progress update, dropping a touch in flight on its rows (ADR-044).
        ListHeaderComponent={renderHeader()}
        ListEmptyComponent={
          <View
            style={[
              styles.emptyCard,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.separator,
              },
            ]}
          >
            <Ionicons name="cloud-done-outline" size={28} color={theme.colors.textTertiary} />
            <Text style={{ color: theme.colors.textSecondary, marginTop: 8, fontSize: 13.5, textAlign: 'center' }}>
              No episodes downloaded yet. Tap the cloud icon on any episode for offline listening.
            </Text>
          </View>
        }
        renderItem={({ item }) => {
          const pod = podcastsById[item.podcastId];
          const effectiveSpeed = resolveEffectivePlaybackRules(
            pod,
            settings,
            item.mediaType
          ).playbackSpeed;
          return (
            <EpisodeRow
              episode={item}
              podcast={pod}
              isCurrentEpisode={playback.currentEpisodeId === item.id}
              isPlaying={playback.isPlaying}
              showPodcastInfo
              showDescription={false}
              showRemainingTime={settings.showRemainingTime}
              effectiveSpeed={effectiveSpeed}
              density={settings.rowDensity}
              theme={theme}
              swipeMode="download_only"
              onPressPlay={() => {
                if (playback.currentEpisodeId === item.id) {
                  togglePlayPause({ warmVideoLookup: true }).catch(() => {});
                } else {
                  playEpisode(item.id, { warmVideoLookup: true }).catch((err) =>
                    Alert.alert('Playback Error', err instanceof Error ? err.message : String(err))
                  );
                }
              }}
              onPressDetails={() => router.push(`/episode/${encodeURIComponent(item.id)}`)}
              onPressDownloadAction={() => handleRowDeleteAction(item)}
              onOpenMenu={() => setSelectedEpisodeId(item.id)}
            />
          );
        }}
      />

      <EpisodeActionSheet
        episodeId={selectedEpisodeId}
        visible={Boolean(selectedEpisodeId)}
        onClose={() => setSelectedEpisodeId(null)}
        theme={theme}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  transferRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 11,
  },
  nowBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
  },
  sectionHeader: {
    ...PINE_TYPOGRAPHY.sectionHeading,
    fontVariant: ['tabular-nums'],
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  emptyCard: {
    alignItems: 'center',
    padding: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
});

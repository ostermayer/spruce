import React, { useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { selectPodcastsById, usePineStore } from '../store/usePineStore';
import { usePineTheme } from '../theme/theme';
import { Episode } from '../models/types';
import { getDeviceDiskInfo } from '../engine/downloads/downloadManager';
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
import {
  closeAllOpenSwipeRows,
  SwipeToDeleteRow,
} from '../components/SwipeToDeleteRow';

export default function OfflineStorageScreen() {
  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  const settings = usePineStore((s) => s.settings);
  const playback = usePineStore((s) => s.playback);
  const downloadProgressById = usePineStore((s) => s.downloadProgressById);
  const networkBlockKind = usePineStore((s) => s.networkBlockKind);

  const playEpisode = usePineStore((s) => s.playEpisode);
  const togglePlayPause = usePineStore((s) => s.togglePlayPause);
  const downloadEpisode = usePineStore((s) => s.downloadEpisode);
  const cancelDownload = usePineStore((s) => s.cancelDownload);
  const deleteDownload = usePineStore((s) => s.deleteDownload);
  const deleteImportedEpisode = usePineStore((s) => s.deleteImportedEpisode);
  const deleteAllPlayedDownloads = usePineStore((s) => s.deleteAllPlayedDownloads);
  const deleteAllDownloads = usePineStore((s) => s.deleteAllDownloads);
  const deleteDownloadsForPodcast = usePineStore((s) => s.deleteDownloadsForPodcast);

  const theme = usePineTheme(settings.theme);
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
    const map = new Map<string, { count: number; bytes: number }>();
    let totalBytes = 0;
    for (const ep of downloadedEpisodes) {
      const sz = ep.fileSizeBytes || 0;
      totalBytes += sz;
      const cur = map.get(ep.podcastId) ?? { count: 0, bytes: 0 };
      cur.count++;
      cur.bytes += sz;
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
  }, [downloadedEpisodes, podcastsById]);

  const diskInfo = useMemo(
    () => getDeviceDiskInfo(),
    [downloadedEpisodes.length, storageByPodcast.totalBytes]
  );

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
  }) => {
    Alert.alert(
      'Delete Downloads',
      `Delete ${item.count} downloaded episode${item.count === 1 ? '' : 's'} for "${item.title}"? Your subscription and play progress are preserved.`,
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
        {diskInfo.availableDiskBytes > 0 ? (
          <SettingsRow
            icon="phone-portrait-outline"
            title="Available Device Space"
            value={formatFileSize(diskInfo.availableDiskBytes)}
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
                    const removed = await deleteAllPlayedDownloads();
                    Alert.alert('Cleaned Up', `Deleted ${removed} played download(s).`);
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
                    const count = await deleteAllDownloads();
                    Alert.alert('Done', `Deleted ${count} file(s).`);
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
                  onPress={() =>
                    downloadEpisode(ep.id, {
                      bypassWifiCheck: true,
                      automatic: false,
                    }).catch((err) =>
                      Alert.alert(
                        'Download Error',
                        err instanceof Error ? err.message : String(err)
                      )
                    )
                  }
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
                onPress={() =>
                  downloadEpisode(ep.id, {
                    bypassWifiCheck: true,
                    automatic: false,
                  }).catch((err) =>
                    Alert.alert('Retry Failed', err instanceof Error ? err.message : String(err))
                  )
                }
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
                accessibilityLabel={`Delete ${item.count} downloaded episodes for ${item.title}`}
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
    <View style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}>
      <FlatList
        data={downloadedEpisodes}
        keyExtractor={(ep) => ep.id}
        contentContainerStyle={{ paddingBottom: 40 }}
        onScrollBeginDrag={closeAllOpenSwipeRows}
        ListHeaderComponent={renderHeader}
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
                  togglePlayPause().catch(() => {});
                } else {
                  playEpisode(item.id).catch((err) =>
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
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.4,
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

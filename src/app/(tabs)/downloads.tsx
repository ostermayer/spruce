import { showRoute } from '../../engine/discovery/previewModel';
import { isSubscribedShow } from '../../engine/library/hiddenShows';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  ListRenderItemInfo,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../../components/ScaledText';
import { router, useIsFocused, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { selectPodcastsById, usePineStore } from '../../store/usePineStore';
import { useFocusGatedStore } from '../../components/focusGatedStore';
import { PineTheme, PINE_TYPOGRAPHY, usePineTheme } from '../../theme/theme';
import { GroupedSection, SettingsRow, useAppActive } from '../../components/DowncastUI';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { EpisodeRow } from '../../components/EpisodeRow';
import { EpisodeActionSheet } from '../../components/EpisodeActionSheet';
import {
  closeAllOpenSwipeRows,
  SwipeToDeleteRow,
} from '../../components/SwipeToDeleteRow';
import { clampSpeedForMediaType } from '../../engine/downloads/retentionRules';
import {
  resolveEpisodeArtwork,
  resolvePodcastArtwork,
} from '../../engine/utils/artwork';
import { formatFileSize } from '../../engine/utils/formatters';
import { requestDownloadNow } from '../../components/downloadNow';
import { Episode, Podcast, RowDensity } from '../../models/types';
import { useHorizontalSafeArea } from '../../components/safeLayout';

const ETA_CLOCK_INTERVAL_MS = 1000;
const MIN_ETA_SAMPLE_SEC = 1;

function formatEtaShort(remainingSeconds: number): string {
  if (!Number.isFinite(remainingSeconds) || remainingSeconds <= 0) return '';
  if (remainingSeconds < 60) return `${Math.max(1, Math.round(remainingSeconds))}s Left`;
  const mins = Math.floor(remainingSeconds / 60);
  const secs = Math.round(remainingSeconds % 60);
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s Left` : `${mins}m Left`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m Left`;
}

interface DownloadedEpisodeRowProps {
  episode: Episode;
  podcast: Podcast | undefined;
  defaultPlaybackSpeed: number;
  showRemainingTime: boolean;
  rowDensity: RowDensity;
  isCurrentEpisode: boolean;
  isPlaying: boolean;
  theme: PineTheme;
  onPlay: (episodeId: string) => void;
  onDetails: (episodeId: string) => void;
  onDelete: (episodeId: string, isImportedMedia: boolean) => void;
  onOpenMenu: (episodeId: string) => void;
}

/** One downloaded episode; id-based callbacks keep `EpisodeRow` memoized across ticks. */
const DownloadedEpisodeRow = React.memo(function DownloadedEpisodeRow({
  episode,
  podcast,
  defaultPlaybackSpeed,
  showRemainingTime,
  rowDensity,
  isCurrentEpisode,
  isPlaying,
  theme,
  onPlay,
  onDetails,
  onDelete,
  onOpenMenu,
}: DownloadedEpisodeRowProps) {
  const episodeId = episode.id;
  const isImportedMedia = Boolean(podcast?.isImportedMedia);
  const effectiveSpeed = clampSpeedForMediaType(
    podcast?.settings.playbackSpeed ?? defaultPlaybackSpeed,
    episode.mediaType
  );
  const handlePlay = useCallback(() => onPlay(episodeId), [onPlay, episodeId]);
  const handleDetails = useCallback(() => onDetails(episodeId), [onDetails, episodeId]);
  const handleDelete = useCallback(
    () => onDelete(episodeId, isImportedMedia),
    [onDelete, episodeId, isImportedMedia]
  );
  const handleMenu = useCallback(() => onOpenMenu(episodeId), [onOpenMenu, episodeId]);
  const row = (
    <EpisodeRow
      episode={episode}
      podcast={podcast}
      isCurrentEpisode={isCurrentEpisode}
      isPlaying={isPlaying}
      showPodcastInfo
      showDescription={false}
      showRemainingTime={showRemainingTime}
      effectiveSpeed={effectiveSpeed}
      density={rowDensity}
      theme={theme}
      swipeMode="download_only"
      onPressPlay={handlePlay}
      onPressDetails={handleDetails}
      onPressDownloadAction={handleDelete}
      onOpenMenu={handleMenu}
    />
  );
  if (!podcast || isSubscribedShow(podcast)) return row;
  return (
    <>
      <TouchableOpacity
        onPress={() => router.push(showRoute(podcast))}
        accessibilityRole="button"
        accessibilityHint="Opens the show preview"
        style={{ paddingHorizontal: 14, minHeight: 44, justifyContent: 'center', backgroundColor: theme.colors.surface }}
      >
        <Text chrome numberOfLines={2} style={{ color: theme.colors.accent }}>{podcast.title}</Text>
      </TouchableOpacity>
      {row}
    </>
  );
});

const keyForEpisode = (ep: Episode) => ep.id;

/**
 * Exact Downcast `Downloads` Tab (Screenshot 1 & Screenshot 6):
 *  - Header: Left "Edit" / "Done", Center "Downloads"
 *  - Top centered action: "Pause Download Queue" / "Resume Download Queue"
 *  - Active download card: 64px art, Podcast title, Episode title, horizontal progress bar + "74%",
 *    "68.7 MB of 91.7 MB · 2s Left"
 *  - Centered queue footer: "1 Download (23.0 MB Left)" or "The download queue is empty"
 */
export default function DownloadsTabScreen() {
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const appActive = useAppActive();
  const episodes = useFocusGatedStore(isFocused, (s) => s.episodes);
  const podcasts = useFocusGatedStore(isFocused, (s) => s.podcasts);
  const downloadQueuePaused = usePineStore((s) => s.settings.downloadQueuePaused);
  const wifiOnlyDownloads = usePineStore((s) => s.settings.wifiOnlyDownloads);
  const concurrentDownloads = usePineStore((s) => s.settings.concurrentDownloads);
  const defaultPlaybackSpeed = usePineStore((s) => s.settings.defaultPlaybackSpeed);
  const showRemainingTime = usePineStore((s) => s.settings.showRemainingTime);
  const rowDensity = usePineStore((s) => s.settings.rowDensity);
  // Only what the rows need: the status tick replaces the whole playback slice 4x per second.
  const currentEpisodeId = usePineStore((s) => s.playback.currentEpisodeId);
  const isPlaying = usePineStore((s) => s.playback.isPlaying);
  const downloadProgressById = useFocusGatedStore(isFocused, (s) => s.downloadProgressById);
  const downloadMetricsById = useFocusGatedStore(isFocused, (s) => s.downloadMetricsById);
  const silentStreamCacheById = useFocusGatedStore(isFocused, (s) => s.silentStreamCacheById);
  const networkBlockKind = usePineStore((s) => s.networkBlockKind);

  const playEpisode = usePineStore((s) => s.playEpisode);
  const togglePlayPause = usePineStore((s) => s.togglePlayPause);
  const drainQueuedDownloads = usePineStore((s) => s.drainQueuedDownloads);
  const cancelDownload = usePineStore((s) => s.cancelDownload);
  const deleteDownload = usePineStore((s) => s.deleteDownload);
  const deleteImportedEpisode = usePineStore((s) => s.deleteImportedEpisode);
  const toggleDownloadQueuePaused = usePineStore((s) => s.toggleDownloadQueuePaused);
  const theme = usePineTheme();
  const sidePadding = useHorizontalSafeArea();

  const [editModeRequested, setEditModeRequested] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string | null>(null);

  const podcastsById = useMemo(() => selectPodcastsById(podcasts), [podcasts]);

  const activeDownloads = useMemo(
    () =>
      episodes.filter(
        (e) => e.downloadStatus === 'downloading' && !silentStreamCacheById[e.id]
      ),
    [episodes, silentStreamCacheById]
  );

  const queuedDownloads = useMemo(
    () => episodes.filter((e) => e.downloadStatus === 'queued'),
    [episodes]
  );

  // Kickstart queued transfers if screen is opened with idle slots & queue active
  useEffect(() => {
    if (
      !downloadQueuePaused &&
      queuedDownloads.length > 0 &&
      activeDownloads.length < Math.max(1, concurrentDownloads)
    ) {
      drainQueuedDownloads().catch(() => {});
    }
  }, [
    downloadQueuePaused,
    wifiOnlyDownloads,
    concurrentDownloads,
    queuedDownloads.length,
    activeDownloads.length,
    drainQueuedDownloads,
  ]);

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

  const offlineStats = useMemo(() => {
    let bytes = 0;
    for (const ep of downloadedEpisodes) {
      bytes += ep.fileSizeBytes || 0;
    }
    return { count: downloadedEpisodes.length, bytes };
  }, [downloadedEpisodes]);

  const totalQueueCount = activeDownloads.length + queuedDownloads.length;
  const totalRemainingBytes = useMemo(() => {
    let rem = 0;
    for (const ep of activeDownloads) {
      const m = downloadMetricsById[ep.id];
      const total = m?.totalBytes || ep.fileSizeBytes || 0;
      const written = m?.bytesWritten ?? Math.round(total * (downloadProgressById[ep.id] ?? 0));
      if (total > written) rem += total - written;
    }
    for (const ep of queuedDownloads) {
      rem += ep.fileSizeBytes || 0;
    }
    return rem;
  }, [activeDownloads, queuedDownloads, downloadMetricsById, downloadProgressById]);

  const hasQueueItems =
    activeDownloads.length > 0 ||
    queuedDownloads.length > 0 ||
    failedDownloads.length > 0;

  // Edit mode ends by itself once the queue is empty.
  const editMode = editModeRequested && hasQueueItems;

  // Clock for the ETA labels; ticks only while focused, foregrounded, and actively downloading.
  const hasActiveDownloads = activeDownloads.length > 0;
  const shouldTickEta = isFocused && appActive && hasActiveDownloads;
  useEffect(() => {
    if (!shouldTickEta) return;
    const immediate = setTimeout(() => setNowMs(Date.now()), 0);
    const timer = setInterval(() => setNowMs(Date.now()), ETA_CLOCK_INTERVAL_MS);
    return () => {
      clearTimeout(immediate);
      clearInterval(timer);
    };
  }, [shouldTickEta]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: 'Downloads',
      headerLeft: () => (
        <TouchableOpacity
          disabled={!hasQueueItems}
          onPress={() => setEditModeRequested(!editMode)}
          accessibilityRole="button"
          style={styles.headerBtnLeft}
        >
          <Text
            chrome
            style={[
              styles.headerActionText,
              {
                color: hasQueueItems
                  ? editMode
                    ? theme.colors.text
                    : theme.colors.textSecondary
                  : theme.colors.textTertiary,
                fontWeight: editMode ? '600' : '400',
              },
            ]}
          >
            {editMode ? 'Done' : 'Edit'}
          </Text>
        </TouchableOpacity>
      ),
      headerRight: () => null,
    });
  }, [navigation, editMode, hasQueueItems, theme]);

  const handlePlay = useCallback(
    (episodeId: string) => {
      if (usePineStore.getState().playback.currentEpisodeId === episodeId) {
        togglePlayPause({ warmVideoLookup: true }).catch(() => {});
        return;
      }
      playEpisode(episodeId, { warmVideoLookup: true }).catch((err) =>
        Alert.alert('Playback Error', err instanceof Error ? err.message : String(err))
      );
    },
    [togglePlayPause, playEpisode]
  );
  const handleDetails = useCallback((episodeId: string) => {
    router.push(`/episode/${encodeURIComponent(episodeId)}`);
  }, []);
  const handleDeleteDownload = useCallback(
    (episodeId: string, isImportedMedia: boolean) => {
      if (isImportedMedia) {
        deleteImportedEpisode(episodeId).catch(() => {});
        return;
      }
      deleteDownload(episodeId).catch((err) =>
        Alert.alert('Cannot Delete Download', err instanceof Error ? err.message : String(err))
      );
    },
    [deleteDownload, deleteImportedEpisode]
  );
  const handleOpenMenu = useCallback((episodeId: string) => setSelectedEpisodeId(episodeId), []);

  const renderDownloadedItem = useCallback(
    ({ item }: ListRenderItemInfo<Episode>) => {
      const isCurrent = currentEpisodeId === item.id;
      return (
        <DownloadedEpisodeRow
          episode={item}
          podcast={podcastsById[item.podcastId]}
          defaultPlaybackSpeed={defaultPlaybackSpeed}
          showRemainingTime={showRemainingTime}
          rowDensity={rowDensity}
          isCurrentEpisode={isCurrent}
          isPlaying={isCurrent && isPlaying}
          theme={theme}
          onPlay={handlePlay}
          onDetails={handleDetails}
          onDelete={handleDeleteDownload}
          onOpenMenu={handleOpenMenu}
        />
      );
    },
    [
      currentEpisodeId,
      isPlaying,
      podcastsById,
      defaultPlaybackSpeed,
      showRemainingTime,
      rowDensity,
      theme,
      handlePlay,
      handleDetails,
      handleDeleteDownload,
      handleOpenMenu,
    ]
  );

  const listHeader = (
    <>
      {/* Pause / Resume shows only while there are transfers to pause or resume */}
      {totalQueueCount > 0 ? (
        <TouchableOpacity
          activeOpacity={0.65}
          onPress={() => toggleDownloadQueuePaused().catch(() => {})}
          style={styles.pauseTopBtn}
          accessibilityRole="button"
        >
          <Text style={[styles.pauseTopText, { color: theme.colors.accent }]}>
            {downloadQueuePaused
              ? 'Resume Download Queue'
              : 'Pause Download Queue'}
          </Text>
        </TouchableOpacity>
      ) : null}

      {!hasQueueItems ? (
        <View style={styles.emptyWrap}>
          <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
            The download queue is empty
          </Text>
        </View>
      ) : (
        <>
          {/* Exact Downcast Active & Queued Transfers List (Screenshot 1) */}
          {activeDownloads.length > 0 || queuedDownloads.length > 0 ? (
            <View
              style={[
                styles.queueCard,
                {
                  backgroundColor: theme.colors.surface,
                  borderTopColor: theme.colors.separator,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
            >
              {activeDownloads.map((ep, idx) => {
                const pod = podcastsById[ep.podcastId];
                const artUri = resolveEpisodeArtwork(ep, pod);
                const podcastArtUri = resolvePodcastArtwork(pod);
                const metrics = downloadMetricsById[ep.id];
                const pct = downloadProgressById[ep.id] ?? ep.downloadProgress ?? 0;
                const totalBytes = metrics?.totalBytes || ep.fileSizeBytes || 0;
                const bytesWritten =
                  metrics?.bytesWritten ?? Math.round(totalBytes * pct);
                const elapsedSec = metrics ? (nowMs - metrics.startedAtMs) / 1000 : 0;
                // No speed (and no ETA) until the clock has a full second of this transfer.
                const bytesPerSec =
                  elapsedSec >= MIN_ETA_SAMPLE_SEC ? bytesWritten / elapsedSec : 0;
                const etaSec =
                  bytesPerSec > 0 && totalBytes > bytesWritten
                    ? (totalBytes - bytesWritten) / bytesPerSec
                    : 0;
                const etaLabel = formatEtaShort(etaSec);
                const sizeProgress =
                  totalBytes > 0
                    ? `${formatFileSize(bytesWritten) || '0 MB'} of ${formatFileSize(totalBytes)}`
                    : bytesWritten > 0
                      ? formatFileSize(bytesWritten)
                      : 'Downloading…';

                const isLastRow =
                  idx === activeDownloads.length - 1 && queuedDownloads.length === 0;

                return (
                  <SwipeToDeleteRow
                    key={ep.id}
                    enabled={!editMode}
                    actionLabel="Cancel"
                    actionIcon="close-circle-outline"
                    actionWidth={88}
                    allowFullSwipe
                    accessibilityLabel={`Cancel download for ${ep.title}`}
                    onAction={() => cancelDownload(ep.id)}
                  >
                    <View
                      style={[
                        styles.activeRow,
                        { backgroundColor: theme.colors.surface },
                        !isLastRow && {
                          borderBottomWidth: StyleSheet.hairlineWidth,
                          borderBottomColor: theme.colors.separator,
                        },
                      ]}
                    >
                    {editMode ? (
                      <TouchableOpacity
                        onPress={() => cancelDownload(ep.id)}
                        style={{ marginRight: 10 }}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel={`Cancel download of ${ep.title}`}
                      >
                        <Ionicons
                          name="remove-circle"
                          size={22}
                          color={theme.colors.destructive}
                        />
                      </TouchableOpacity>
                    ) : null}

                    <PodcastArtwork
                      uri={artUri}
                      fallbackUri={podcastArtUri}
                      title={pod?.title ?? ep.title}
                      size={66}
                      radius={7}
                      theme={theme}
                      isImportedMedia={pod?.isImportedMedia}
                      isVideo={ep.mediaType === 'video'}
                    />

                    <View style={styles.activeRightCol}>
                      <Text
                        numberOfLines={1}
                        style={[styles.activeShowTitle, { color: theme.colors.textSecondary }]}
                      >
                        {pod?.title ?? 'Podcast'}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={[styles.activeEpTitle, { color: theme.colors.text }]}
                      >
                        {ep.title}
                      </Text>

                      <View style={styles.barRow}>
                        <View
                          style={[
                            styles.barTrack,
                            { backgroundColor: theme.colors.scrubberTrack },
                          ]}
                        >
                          <View
                            style={[
                              styles.barFill,
                              {
                                width: `${Math.min(100, Math.max(2, Math.round(pct * 100)))}%`,
                                backgroundColor: theme.colors.accent,
                              },
                            ]}
                          />
                        </View>
                        <Text style={[styles.pctText, { color: theme.colors.text }]}>
                          {Math.round(pct * 100)}%
                        </Text>
                      </View>

                      <Text
                        numberOfLines={1}
                        style={[styles.sizeMeta, { color: theme.colors.text }]}
                      >
                        {sizeProgress}
                        {etaLabel ? ` · ${etaLabel}` : ''}
                      </Text>
                    </View>
                    </View>
                  </SwipeToDeleteRow>
                );
              })}

              {queuedDownloads.map((ep, idx) => {
                const pod = podcastsById[ep.podcastId];
                const artUri = resolveEpisodeArtwork(ep, pod);
                const podcastArtUri = resolvePodcastArtwork(pod);
                const queueStatusLabel = downloadQueuePaused
                  ? 'Paused'
                  : networkBlockKind === 'offline'
                    ? 'Offline'
                    : networkBlockKind === 'wifi_only'
                      ? 'Waiting for Wi-Fi'
                      : 'Queued';
                return (
                  <SwipeToDeleteRow
                    key={ep.id}
                    enabled={!editMode}
                    actionLabel="Cancel"
                    actionIcon="close-circle-outline"
                    actionWidth={88}
                    allowFullSwipe
                    accessibilityLabel={`Cancel queued download for ${ep.title}`}
                    onAction={() => cancelDownload(ep.id)}
                  >
                    <View
                      style={[
                        styles.activeRow,
                        { backgroundColor: theme.colors.surface },
                        idx < queuedDownloads.length - 1 && {
                          borderBottomWidth: StyleSheet.hairlineWidth,
                          borderBottomColor: theme.colors.separator,
                        },
                      ]}
                    >
                    {editMode ? (
                      <TouchableOpacity
                        onPress={() => cancelDownload(ep.id)}
                        style={{ marginRight: 10 }}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel={`Cancel download of ${ep.title}`}
                      >
                        <Ionicons
                          name="remove-circle"
                          size={22}
                          color={theme.colors.destructive}
                        />
                      </TouchableOpacity>
                    ) : null}

                    <PodcastArtwork
                      uri={artUri}
                      fallbackUri={podcastArtUri}
                      title={pod?.title ?? ep.title}
                      size={56}
                      radius={7}
                      theme={theme}
                      isImportedMedia={pod?.isImportedMedia}
                      isVideo={ep.mediaType === 'video'}
                    />

                    <View style={styles.activeRightCol}>
                      <Text
                        numberOfLines={1}
                        style={[styles.activeShowTitle, { color: theme.colors.textSecondary }]}
                      >
                        {pod?.title ?? 'Podcast'}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={[styles.activeEpTitle, { color: theme.colors.text }]}
                      >
                        {ep.title}
                      </Text>
                      <View style={styles.queuedFooterRow}>
                        <Text
                          style={{ color: theme.colors.textSecondary, fontSize: 13, flexShrink: 1 }}
                        >
                          {queueStatusLabel}
                          {ep.fileSizeBytes > 0 ? ` · ${formatFileSize(ep.fileSizeBytes)}` : ''}
                        </Text>
                        {!editMode ? (
                          <TouchableOpacity
                            onPress={() => requestDownloadNow(ep.id)}
                            accessibilityRole="button"
                            accessibilityLabel={`Download ${ep.title} now`}
                            style={[
                              styles.nowBtn,
                              { backgroundColor: theme.colors.accentSubtle },
                            ]}
                          >
                            <Text
                              chrome
                              style={{
                                color: theme.colors.accent,
                                fontSize: 12,
                                fontWeight: '600',
                              }}
                            >
                              Download Now
                            </Text>
                          </TouchableOpacity>
                        ) : null}
                      </View>
                    </View>
                    </View>
                  </SwipeToDeleteRow>
                );
              })}
            </View>
          ) : null}

          {/* Exact Downcast Centered Footer: "1 Download (23.0 MB Left)" */}
          {totalQueueCount > 0 ? (
            <Text style={[styles.queueSummaryText, { color: theme.colors.textSecondary }]}>
              {totalQueueCount} Download{totalQueueCount === 1 ? '' : 's'}
              {totalRemainingBytes > 0
                ? ` (${formatFileSize(totalRemainingBytes)} Left)`
                : ''}
            </Text>
          ) : null}

          {failedDownloads.length > 0 ? (
            <GroupedSection title="Failed Downloads" theme={theme}>
              {failedDownloads.map((ep, idx) => {
                const pod = podcastsById[ep.podcastId];
                const artUri = resolveEpisodeArtwork(ep, pod);
                const podcastArtUri = resolvePodcastArtwork(pod);
                return (
                  <SwipeToDeleteRow
                    key={ep.id}
                    enabled={!editMode}
                    actionLabel="Remove"
                    actionIcon="close-circle-outline"
                    actionWidth={88}
                    allowFullSwipe
                    accessibilityLabel={`Remove failed download ${ep.title}`}
                    onAction={() => cancelDownload(ep.id)}
                  >
                    <SettingsRow
                      leftElement={
                      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                        {editMode ? (
                          <TouchableOpacity
                            onPress={() => cancelDownload(ep.id)}
                            hitSlop={6}
                            style={{ marginRight: 10 }}
                            accessibilityRole="button"
                            accessibilityLabel={`Remove failed download ${ep.title}`}
                          >
                            <Ionicons
                              name="remove-circle"
                              size={22}
                              color={theme.colors.destructive}
                            />
                          </TouchableOpacity>
                        ) : null}
                        <PodcastArtwork
                          uri={artUri}
                          fallbackUri={podcastArtUri}
                          title={pod?.title ?? ep.title}
                          size={46}
                          radius={6}
                          theme={theme}
                          isImportedMedia={pod?.isImportedMedia}
                          isVideo={ep.mediaType === 'video'}
                        />
                      </View>
                    }
                    title={ep.title}
                    subtitle={`${pod?.title ? `${pod.title} · ` : ''}${ep.downloadError || 'Tap to retry download'}`}
                    rightElement={
                      editMode ? null : (
                        <Ionicons
                          name="refresh-circle-outline"
                          size={22}
                          color={theme.colors.destructive}
                        />
                      )
                    }
                    onPress={
                      editMode
                        ? () => cancelDownload(ep.id)
                        : () => requestDownloadNow(ep.id, 'Download Failed')
                    }
                    isLast={idx === failedDownloads.length - 1}
                    theme={theme}
                  />
                  </SwipeToDeleteRow>
                );
              })}
            </GroupedSection>
          ) : null}
        </>
      )}

      {/* Downloaded Episodes — swipe left on any episode to delete immediately */}
      {downloadedEpisodes.length > 0 ? (
        <View style={{ marginTop: 22 }}>
          <View style={styles.downloadedHeaderRow}>
            <Text
              accessibilityRole="header"
              style={[styles.downloadedHeaderTitle, { color: theme.colors.textSecondary }]}
            >
              DOWNLOADED ({offlineStats.count} · {formatFileSize(offlineStats.bytes) || '0 MB'})
            </Text>
            <TouchableOpacity
              onPress={() => router.push('/storage')}
              hitSlop={8}
              accessibilityRole="button"
            >
              <Text chrome style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600' }}>
                Manage Storage
              </Text>
            </TouchableOpacity>
          </View>
          <View style={[styles.listTopEdge, { borderTopColor: theme.colors.separator }]} />
        </View>
      ) : null}
    </>
  );

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}>
    <FlatList
      data={downloadedEpisodes}
      keyExtractor={keyForEpisode}
      renderItem={renderDownloadedItem}
      ListHeaderComponent={listHeader}
      ListFooterComponent={
        downloadedEpisodes.length > 0 ? (
          <View style={[styles.listTopEdge, { borderTopColor: theme.colors.separator }]} />
        ) : undefined
      }
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 48 }, sidePadding]}
      onScrollBeginDrag={closeAllOpenSwipeRows}
      initialNumToRender={12}
      windowSize={7}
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
  headerBtnLeft: { paddingHorizontal: 14, paddingVertical: 6 },
  headerActionText: { fontSize: 16.5 },
  pauseTopBtn: {
    alignItems: 'center',
    paddingVertical: 18,
  },
  pauseTopText: {
    fontSize: 16.5,
    fontWeight: '400',
  },
  emptyWrap: {
    alignItems: 'center',
    paddingTop: 22,
    paddingHorizontal: 24,
  },
  emptyText: {
    fontSize: 16,
  },
  queueCard: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  listTopEdge: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  activeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  activeRightCol: {
    flex: 1,
    marginLeft: 12,
  },
  activeShowTitle: {
    fontSize: 14.5,
  },
  activeEpTitle: {
    fontSize: 15,
    fontWeight: '400',
    marginTop: 2,
  },
  barRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 7,
    gap: 10,
  },
  barTrack: {
    flex: 1,
    height: 3.5,
    borderRadius: 2,
    overflow: 'hidden',
  },
  barFill: {
    height: '100%',
    borderRadius: 2,
  },
  pctText: {
    fontSize: 14,
    fontVariant: ['tabular-nums'],
    minWidth: 34,
    textAlign: 'right',
  },
  sizeMeta: {
    fontSize: 14,
    marginTop: 4,
    fontVariant: ['tabular-nums'],
  },
  // Wraps: at large text Download Now moves under the status instead of past the edge.
  queuedFooterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 8,
    rowGap: 4,
    marginTop: 6,
  },
  nowBtn: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6,
  },
  queueSummaryText: {
    textAlign: 'center',
    fontSize: 15.5,
    marginTop: 22,
    fontVariant: ['tabular-nums'],
  },
  // Wraps: at large text Manage Storage moves under the heading instead of off the screen.
  downloadedHeaderRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 8,
    rowGap: 4,
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  downloadedHeaderTitle: {
    ...PINE_TYPOGRAPHY.sectionHeading,
    fontVariant: ['tabular-nums'],
    flexShrink: 1,
  },
});

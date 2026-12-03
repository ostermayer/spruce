import React, { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import {
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { selectPodcastsById, usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { GroupedSection, SettingsRow } from '../../components/DowncastUI';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { EpisodeRow } from '../../components/EpisodeRow';
import { EpisodeActionSheet } from '../../components/EpisodeActionSheet';
import {
  closeAllOpenSwipeRows,
  SwipeToDeleteRow,
} from '../../components/SwipeToDeleteRow';
import { resolveEffectivePlaybackRules } from '../../engine/downloads/retentionRules';
import {
  resolveEpisodeArtwork,
  resolvePodcastArtwork,
} from '../../engine/utils/artwork';
import { formatFileSize } from '../../engine/utils/formatters';

function formatEtaShort(remainingSeconds: number): string {
  if (!Number.isFinite(remainingSeconds) || remainingSeconds <= 0) return '';
  if (remainingSeconds < 60) return `${Math.max(1, Math.round(remainingSeconds))}s Left`;
  const mins = Math.floor(remainingSeconds / 60);
  const secs = Math.round(remainingSeconds % 60);
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s Left` : `${mins}m Left`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m Left`;
}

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
  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  const settings = usePineStore((s) => s.settings);
  const playback = usePineStore((s) => s.playback);
  const downloadProgressById = usePineStore((s) => s.downloadProgressById);
  const downloadMetricsById = usePineStore((s) => s.downloadMetricsById);
  const silentStreamCacheById = usePineStore((s) => s.silentStreamCacheById);
  const networkBlockKind = usePineStore((s) => s.networkBlockKind);

  const playEpisode = usePineStore((s) => s.playEpisode);
  const togglePlayPause = usePineStore((s) => s.togglePlayPause);
  const downloadEpisode = usePineStore((s) => s.downloadEpisode);
  const drainQueuedDownloads = usePineStore((s) => s.drainQueuedDownloads);
  const cancelDownload = usePineStore((s) => s.cancelDownload);
  const deleteDownload = usePineStore((s) => s.deleteDownload);
  const deleteImportedEpisode = usePineStore((s) => s.deleteImportedEpisode);
  const toggleDownloadQueuePaused = usePineStore((s) => s.toggleDownloadQueuePaused);
  const theme = usePineTheme(settings.theme);

  const [editMode, setEditMode] = useState(false);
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
      !settings.downloadQueuePaused &&
      queuedDownloads.length > 0 &&
      activeDownloads.length < Math.max(1, settings.concurrentDownloads)
    ) {
      drainQueuedDownloads().catch(() => {});
    }
  }, [
    settings.downloadQueuePaused,
    settings.wifiOnlyDownloads,
    settings.concurrentDownloads,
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

  useEffect(() => {
    if (!hasQueueItems && editMode) {
      setEditMode(false);
    }
  }, [hasQueueItems, editMode]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: 'Downloads',
      headerLeft: () => (
        <TouchableOpacity
          disabled={!hasQueueItems}
          onPress={() => setEditMode((v) => !v)}
          style={styles.headerBtnLeft}
        >
          <Text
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

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}>
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={{ paddingBottom: 48 }}
      onScrollBeginDrag={closeAllOpenSwipeRows}
    >
      {/* Top centered Downcast Pause / Resume Download Queue button */}
      <TouchableOpacity
        activeOpacity={0.65}
        onPress={() => toggleDownloadQueuePaused().catch(() => {})}
        style={styles.pauseTopBtn}
      >
        <Text style={[styles.pauseTopText, { color: theme.colors.accent }]}>
          {settings.downloadQueuePaused
            ? 'Resume Download Queue'
            : 'Pause Download Queue'}
        </Text>
      </TouchableOpacity>

      {!hasQueueItems ? (
        <View style={styles.emptyWrap}>
          <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
            The download queue is empty
          </Text>

          {offlineStats.count > 0 ? (
            <TouchableOpacity
              onPress={() => router.push('/storage')}
              style={[
                styles.offlinePill,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.separator,
                },
              ]}
            >
              <Ionicons
                name="folder-open-outline"
                size={16}
                color={theme.colors.accent}
              />
              <Text style={{ color: theme.colors.accent, fontSize: 14, fontWeight: '500' }}>
                Manage {offlineStats.count} Offline Episode
                {offlineStats.count === 1 ? '' : 's'} (
                {formatFileSize(offlineStats.bytes) || '0 MB'})
              </Text>
            </TouchableOpacity>
          ) : null}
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
                const elapsedSec = metrics
                  ? Math.max(0.5, (Date.now() - metrics.startedAtMs) / 1000)
                  : 0;
                const bytesPerSec = elapsedSec > 0 ? bytesWritten / elapsedSec : 0;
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
                const queueStatusLabel = settings.downloadQueuePaused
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
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                          {queueStatusLabel}
                          {ep.fileSizeBytes > 0 ? ` · ${formatFileSize(ep.fileSizeBytes)}` : ''}
                        </Text>
                        {!editMode ? (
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
                            style={[
                              styles.nowBtn,
                              { backgroundColor: theme.colors.accentSubtle },
                            ]}
                          >
                            <Text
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
                        : () =>
                            downloadEpisode(ep.id, {
                              bypassWifiCheck: true,
                              automatic: false,
                            }).catch((err) =>
                              Alert.alert(
                                'Download Failed',
                                err instanceof Error ? err.message : String(err)
                              )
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
        </>
      )}

      {/* Downloaded Episodes — swipe left on any episode to delete immediately */}
      {downloadedEpisodes.length > 0 ? (
        <View style={{ marginTop: 22 }}>
          <View style={styles.downloadedHeaderRow}>
            <Text style={[styles.downloadedHeaderTitle, { color: theme.colors.textSecondary }]}>
              DOWNLOADED ({offlineStats.count} · {formatFileSize(offlineStats.bytes) || '0 MB'})
            </Text>
            <TouchableOpacity onPress={() => router.push('/storage')} hitSlop={8}>
              <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600' }}>
                Manage Storage
              </Text>
            </TouchableOpacity>
          </View>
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
            {downloadedEpisodes.map((ep) => {
              const pod = podcastsById[ep.podcastId];
              const effectiveSpeed = resolveEffectivePlaybackRules(
                pod,
                settings,
                ep.mediaType
              ).playbackSpeed;
              return (
                <EpisodeRow
                  key={ep.id}
                  episode={ep}
                  podcast={pod}
                  isCurrentEpisode={playback.currentEpisodeId === ep.id}
                  isPlaying={playback.isPlaying}
                  showPodcastInfo
                  showDescription={false}
                  showRemainingTime={settings.showRemainingTime}
                  effectiveSpeed={effectiveSpeed}
                  density={settings.rowDensity}
                  theme={theme}
                  swipeMode="download_only"
                  onPressPlay={() => {
                    if (playback.currentEpisodeId === ep.id) {
                      togglePlayPause().catch(() => {});
                    } else {
                      playEpisode(ep.id).catch((err) =>
                        Alert.alert(
                          'Playback Error',
                          err instanceof Error ? err.message : String(err)
                        )
                      );
                    }
                  }}
                  onPressDetails={() =>
                    router.push(`/episode/${encodeURIComponent(ep.id)}`)
                  }
                  onPressDownloadAction={() => {
                    if (pod?.isImportedMedia) {
                      deleteImportedEpisode(ep.id).catch(() => {});
                    } else {
                      deleteDownload(ep.id).catch((err) =>
                        Alert.alert(
                          'Cannot Delete Download',
                          err instanceof Error ? err.message : String(err)
                        )
                      );
                    }
                  }}
                  onOpenMenu={() => setSelectedEpisodeId(ep.id)}
                />
              );
            })}
          </View>
        </View>
      ) : null}
    </ScrollView>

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
  offlinePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 28,
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  queueCard: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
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
  queuedFooterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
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
  downloadedHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  downloadedHeaderTitle: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.4,
  },
});

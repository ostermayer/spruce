import React, { useCallback, useMemo } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import {
  Episode,
  EpisodeListSize,
  getEpisodePlayStatus,
  Podcast,
  RowDensity,
} from '../models/types';
import { PineTheme } from '../theme/theme';
import { DownloadProgressRing, PlayStatusDot } from './DowncastUI';
import { PodcastArtwork } from './PodcastArtwork';
import { SwipeToDeleteRow } from './SwipeToDeleteRow';
import { EpisodeSwipeMode, getEpisodeSwipeActionConfig } from './swipeMath';
import { usePineStore } from '../store/usePineStore';
import {
  formatRelativeDate,
  formatRemainingCompact,
  formatTimeMs,
} from '../engine/utils/formatters';
import { resolveEpisodeArtwork, resolvePodcastArtwork } from '../engine/utils/artwork';

interface EpisodeRowProps {
  episode: Episode;
  podcast?: Podcast;
  isCurrentEpisode: boolean;
  isPlaying: boolean;
  effectiveSpeed?: number;
  showPodcastInfo?: boolean;
  showDescription?: boolean;
  showRemainingTime?: boolean;
  density?: RowDensity;
  listSize?: EpisodeListSize;
  theme: PineTheme;
  onPressPlay: () => void;
  onPressDetails: () => void;
  onPressDownloadAction: () => void;
  onOpenMenu: () => void;
  swipeMode?: EpisodeSwipeMode;
  onRemoveFromPlaylist?: () => void;
  reorderControls?: {
    canMoveUp: boolean;
    canMoveDown: boolean;
    onMoveUp: () => void;
    onMoveDown: () => void;
    onRemove: () => void;
  };
}

/**
 * Exact Downcast Episode Row Card (matching Screenshot 5):
 *  - Top line: Artwork + 2-line bold title + circular `(i)` info button
 *  - Middle: 2-line show-notes snippet ("No description available" if empty)
 *  - Bottom line: Left status glyphs (Play dot, Audio/Video speaker, Download/Downloaded box)
 *                 Right tabular timestamp: "1:40:47 · Today" or "1:14:59 · 14m left · 8/17/26"
 *  - Tap row = Play / Pause (Downcast behavior); tap `(i)` = Episode Details; long-press = Actions!
 */
export const EpisodeRow = React.memo(function EpisodeRow({
  episode,
  podcast,
  isCurrentEpisode,
  isPlaying,
  effectiveSpeed = 1.0,
  showPodcastInfo = false,
  showDescription = true,
  showRemainingTime = true,
  density = 'compact',
  listSize,
  theme,
  onPressPlay,
  onPressDetails,
  onPressDownloadAction,
  onOpenMenu,
  swipeMode = 'episode',
  onRemoveFromPlaylist,
  reorderControls,
}: EpisodeRowProps) {
  const liveProgress = usePineStore((s) => s.downloadProgressById[episode.id]);
  const isSilentStreamCache = usePineStore((s) =>
    Boolean(s.silentStreamCacheById[episode.id])
  );
  const storeListSize = usePineStore((s) => s.settings.episodeListSize ?? 2);
  const downloadEpisode = usePineStore((s) => s.downloadEpisode);
  const deleteDownload = usePineStore((s) => s.deleteDownload);
  const dismissEpisode = usePineStore((s) => s.dismissEpisode);
  const deleteImportedEpisode = usePineStore((s) => s.deleteImportedEpisode);
  const cancelDownload = usePineStore((s) => s.cancelDownload);
  const toggleEpisodeStarred = usePineStore((s) => s.toggleEpisodeStarred);
  const activeListSize = listSize !== undefined ? listSize : storeListSize;
  const downloadProgress =
    liveProgress !== undefined ? liveProgress : episode.downloadProgress;

  const swipeConfig = useMemo(
    () =>
      getEpisodeSwipeActionConfig(
        isSilentStreamCache
          ? { ...episode, downloadStatus: 'not_downloaded' }
          : episode,
        podcast,
        isCurrentEpisode,
        Boolean(reorderControls),
        swipeMode
      ),
    [episode, isSilentStreamCache, podcast, isCurrentEpisode, reorderControls, swipeMode]
  );

  const handleSwipeAction = useCallback(() => {
    if (swipeConfig.kind === 'cancel') {
      cancelDownload(episode.id);
      return;
    }
    if (swipeConfig.kind === 'remove_from_playlist') {
      onRemoveFromPlaylist?.();
      return;
    }
    if (swipeConfig.kind === 'unstar') {
      toggleEpisodeStarred(episode.id).catch(() => {});
      return;
    }
    if (swipeConfig.kind === 'delete_imported') {
      Alert.alert(
        'Delete Imported File',
        `Permanently remove imported file "${episode.title}" from Spruce?`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Delete',
            style: 'destructive',
            onPress: () => deleteImportedEpisode(episode.id).catch(() => {}),
          },
        ]
      );
      return;
    }
    if (swipeConfig.kind === 'delete_episode') {
      dismissEpisode(episode.id).catch((err) =>
        Alert.alert(
          'Cannot Delete Episode',
          err instanceof Error ? err.message : String(err)
        )
      );
      return;
    }
    if (swipeConfig.kind === 'delete') {
      deleteDownload(episode.id).catch((err) =>
        Alert.alert(
          'Cannot Delete Download',
          err instanceof Error ? err.message : String(err)
        )
      );
    }
  }, [
    swipeConfig.kind,
    episode.id,
    episode.title,
    cancelDownload,
    onRemoveFromPlaylist,
    toggleEpisodeStarred,
    deleteImportedEpisode,
    dismissEpisode,
    deleteDownload,
  ]);

  const playStatus = getEpisodePlayStatus(episode);
  const titleLines = activeListSize === 3 ? 3 : 2;
  const descLines =
    !showDescription || activeListSize === 0
      ? 0
      : activeListSize === 1
        ? 1
        : activeListSize === 2
          ? 3
          : 5;
  const isCompact = density === 'compact' || activeListSize <= 1;

  const totalDurStr = episode.durationMs > 0 ? formatTimeMs(episode.durationMs) : '';
  const remainingStr =
    showRemainingTime &&
    episode.positionMs > 0 &&
    !episode.isPlayed &&
    episode.durationMs > 0
      ? formatRemainingCompact(episode.durationMs, episode.positionMs, effectiveSpeed)
      : '';
  const dateStr = formatRelativeDate(episode.pubDate || episode.addedAt);

  const rightMetaParts: string[] = [];
  if (remainingStr) rightMetaParts.push(remainingStr);
  else if (totalDurStr) rightMetaParts.push(totalDurStr);
  if (dateStr) rightMetaParts.push(dateStr);

  const podcastArtworkUri = resolvePodcastArtwork(podcast);
  const artworkUri = resolveEpisodeArtwork(episode, podcast);

  return (
    <SwipeToDeleteRow
      enabled={swipeConfig.enabled}
      actionLabel={swipeConfig.label}
      actionIcon={swipeConfig.icon}
      actionWidth={swipeConfig.actionWidth}
      allowFullSwipe={swipeConfig.allowFullSwipe}
      accessibilityLabel={
        swipeConfig.kind === 'cancel'
          ? `Cancel download for ${episode.title}`
          : swipeConfig.kind === 'remove_from_playlist'
            ? `Remove ${episode.title} from playlist`
            : swipeConfig.kind === 'unstar'
              ? `Unstar ${episode.title}`
              : `Delete ${episode.title}`
      }
      onAction={handleSwipeAction}
    >
      <TouchableOpacity
        activeOpacity={0.7}
        onPress={onPressPlay}
        onLongPress={onOpenMenu}
        style={[
          styles.row,
          {
            paddingVertical: isCompact ? 10 : 13,
            backgroundColor: isCurrentEpisode
              ? theme.colors.accentSubtle
              : theme.colors.surface,
            borderBottomColor: theme.colors.separator,
          },
        ]}
      >
      {/* Top Row: Artwork + Title + Circular (i) Info Button */}
      <View style={styles.topRow}>
        {showPodcastInfo ? (
          <View style={styles.artWrap}>
            <PodcastArtwork
              uri={artworkUri}
              fallbackUri={podcastArtworkUri}
              title={podcast?.title ?? episode.title}
              size={44}
              radius={6}
              theme={theme}
              isImportedMedia={podcast?.isImportedMedia}
              isVideo={episode.mediaType === 'video'}
            />
          </View>
        ) : null}

        <View style={styles.titleCol}>
          <Text
            numberOfLines={titleLines}
            ellipsizeMode={activeListSize === 3 ? 'tail' : 'middle'}
            style={[
              styles.title,
              {
                color: episode.isPlayed
                  ? theme.colors.textMuted
                  : isCurrentEpisode
                    ? theme.colors.accent
                    : theme.colors.text,
                fontWeight: episode.isPlayed && !isCurrentEpisode ? '400' : '600',
              },
            ]}
          >
            {episode.title}
          </Text>
        </View>

        {reorderControls ? (
          <View style={styles.reorderActions}>
            <TouchableOpacity
              onPress={reorderControls.onMoveUp}
              disabled={!reorderControls.canMoveUp}
              style={styles.iconBtn}
            >
              <Ionicons
                name="chevron-up"
                size={18}
                color={
                  reorderControls.canMoveUp
                    ? theme.colors.text
                    : theme.colors.textTertiary
                }
              />
            </TouchableOpacity>
            <TouchableOpacity
              onPress={reorderControls.onMoveDown}
              disabled={!reorderControls.canMoveDown}
              style={styles.iconBtn}
            >
              <Ionicons
                name="chevron-down"
                size={18}
                color={
                  reorderControls.canMoveDown
                    ? theme.colors.text
                    : theme.colors.textTertiary
                }
              />
            </TouchableOpacity>
            <TouchableOpacity onPress={reorderControls.onRemove} style={styles.iconBtn}>
              <Ionicons name="trash-outline" size={17} color={theme.colors.destructive} />
            </TouchableOpacity>
          </View>
        ) : (
          <TouchableOpacity
            onPress={(e) => {
              e.stopPropagation();
              onPressDetails();
            }}
            hitSlop={8}
            style={styles.infoBtn}
            accessibilityLabel="Episode Information"
          >
            <Ionicons
              name="information-circle-outline"
              size={24}
              color={theme.colors.textSecondary}
            />
          </TouchableOpacity>
        )}
      </View>

      {/* Middle Row: Dynamic Description Snippet controlled by Downcast 4-dot List Size */}
      {descLines > 0 ? (
        <Text
          numberOfLines={descLines}
          style={[
            styles.desc,
            {
              color: episode.isPlayed
                ? theme.colors.textMuted
                : theme.colors.textSecondary,
            },
          ]}
        >
          {episode.description || 'No description available'}
        </Text>
      ) : null}

      {/* Bottom Status Strip: Left Glyphs | Right "1:40:47 · Today" */}
      <View style={styles.bottomRow}>
        <View style={styles.leftGlyphs}>
          {isCurrentEpisode && isPlaying ? (
            <Ionicons name="volume-high" size={15} color={theme.colors.accent} />
          ) : (
            <PlayStatusDot status={playStatus} theme={theme} size={12} />
          )}

          <Ionicons
            name={episode.mediaType === 'video' ? 'videocam' : 'volume-medium'}
            size={15}
            color={theme.colors.textSecondary}
          />

          <TouchableOpacity
            onPress={(e) => {
              e.stopPropagation();
              if (episode.downloadStatus === 'downloaded') {
                onOpenMenu();
              } else if (isSilentStreamCache) {
                downloadEpisode(episode.id, { automatic: false }).catch(() => {});
              } else {
                onPressDownloadAction();
              }
            }}
            hitSlop={8}
            style={styles.dlGlyphBtn}
          >
            {episode.downloadStatus === 'downloading' && !isSilentStreamCache ? (
              <DownloadProgressRing progress={downloadProgress} size={18} theme={theme} />
            ) : episode.downloadStatus === 'downloaded' ? (
              <Ionicons
                name="download-outline"
                size={16}
                color={theme.colors.downloadedBadge}
              />
            ) : episode.downloadStatus === 'queued' ? (
              <Ionicons name="time-outline" size={15} color={theme.colors.warning} />
            ) : episode.downloadStatus === 'failed' ? (
              <Ionicons
                name="alert-circle-outline"
                size={15}
                color={theme.colors.destructive}
              />
            ) : (
              <Ionicons
                name="cloud-download-outline"
                size={16}
                color={theme.colors.textTertiary}
              />
            )}
          </TouchableOpacity>

          {episode.isStarred ? (
            <Ionicons name="lock-closed" size={13} color={theme.colors.starred} />
          ) : null}
        </View>

        <Text
          numberOfLines={1}
          style={[styles.rightMeta, { color: theme.colors.textSecondary }]}
        >
          {rightMetaParts.join(' · ')}
        </Text>
      </View>
      </TouchableOpacity>
    </SwipeToDeleteRow>
  );
});

const styles = StyleSheet.create({
  row: {
    paddingHorizontal: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  artWrap: {
    marginRight: 11,
  },
  titleCol: {
    flex: 1,
    paddingRight: 8,
  },
  title: {
    fontSize: 17,
    lineHeight: 22,
  },
  infoBtn: {
    paddingLeft: 4,
    paddingTop: 2,
  },
  desc: {
    fontSize: 14,
    lineHeight: 19,
    marginTop: 6,
  },
  bottomRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 9,
  },
  leftGlyphs: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  dlGlyphBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  rightMeta: {
    fontSize: 13,
    fontVariant: ['tabular-nums'],
  },
  reorderActions: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  iconBtn: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

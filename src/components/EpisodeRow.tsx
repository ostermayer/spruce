import React, { useCallback, useMemo } from 'react';
import {
  AccessibilityActionEvent,
  AccessibilityActionInfo,
  Alert,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from './ScaledText';
import { Ionicons } from '@expo/vector-icons';
import {
  Episode,
  EpisodeListSize,
  getEpisodePlayStatus,
  Podcast,
  RowDensity,
} from '../models/types';
import { PineTheme } from '../theme/theme';
import { useContentAppFactor } from '../theme/textSizeContext';
import { DownloadProgressRing, PlayStatusDot } from './DowncastUI';
import { PlaybackLoadingIndicator, usePlaybackLoading } from './PlaybackLoading';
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
import { getBacklogIndex, isBacklogEpisode } from '../engine/library/backlog';
import { useIsArchivedCopy } from './useArchivePlayback';

const STATUS_DOT_SIZE = 12;
/** `PlayStatusDot` and its placeholder: the dot in a slightly larger box. */
const STATUS_BOX_SIZE = STATUS_DOT_SIZE + 4;
const SPEAKER_ICON_SIZE = 15;

/** VoiceOver reads the row as one button, so the row label carries the Archived badge. */
function describeRow(
  title: string,
  isLoading: boolean,
  isPlayingNow: boolean,
  isArchivedCopy: boolean
): string {
  const parts = [title];
  if (isLoading) parts.push('loading');
  else if (isPlayingNow) parts.push('playing');
  if (isArchivedCopy) parts.push('archived');
  return parts.join(', ');
}

function describeDownloadAction(episode: Episode, isSilentStreamCache: boolean): string {
  if (episode.downloadStatus === 'downloaded') return 'More actions';
  if (episode.downloadStatus === 'failed') return 'Retry download';
  if (isSilentStreamCache || episode.downloadStatus === 'not_downloaded') return 'Download';
  return 'Download options';
}

interface EpisodeRowProps {
  episode: Episode;
  podcast?: Podcast;
  isCurrentEpisode: boolean;
  isPlaying: boolean;
  effectiveSpeed?: number;
  showPodcastInfo?: boolean;
  /** On the preview, tapping the row toggles details and Play has its own button. */
  previewExpanded?: boolean;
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
  previewExpanded,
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
  const liveProgress = usePineStore((s) =>
    episode.downloadStatus === 'downloading'
      ? s.downloadProgressById[episode.id]
      : undefined
  );
  const isSilentStreamCache = usePineStore((s) =>
    Boolean(s.silentStreamCacheById[episode.id])
  );
  const activeListSize = usePineStore((s) =>
    listSize !== undefined ? listSize : (s.settings.episodeListSize ?? 2)
  );
  // Older than the subscription and untouched: shown without the unplayed dot.
  const isBacklog = usePineStore((s) =>
    isBacklogEpisode(episode, getBacklogIndex(s.podcasts, s.episodes))
  );
  const isArchivedCopy = useIsArchivedCopy(episode, podcast);
  const isLoading = usePlaybackLoading(isCurrentEpisode ? episode.id : undefined);
  const metaRaised = useContentAppFactor() > 1;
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
    const store = usePineStore.getState();
    if (swipeConfig.kind === 'cancel') {
      store.cancelDownload(episode.id);
      return;
    }
    if (swipeConfig.kind === 'remove_from_playlist') {
      onRemoveFromPlaylist?.();
      return;
    }
    if (swipeConfig.kind === 'unstar') {
      store.toggleEpisodeStarred(episode.id).catch(() => {});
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
            onPress: () =>
              usePineStore
                .getState()
                .deleteImportedEpisode(episode.id)
                .catch(() => {}),
          },
        ]
      );
      return;
    }
    if (swipeConfig.kind === 'delete_episode') {
      store.dismissEpisode(episode.id).catch((err) =>
        Alert.alert(
          'Cannot Delete Episode',
          err instanceof Error ? err.message : String(err)
        )
      );
      return;
    }
    if (swipeConfig.kind === 'delete') {
      store.deleteDownload(episode.id).catch((err) =>
        Alert.alert(
          'Cannot Delete Download',
          err instanceof Error ? err.message : String(err)
        )
      );
    }
  }, [swipeConfig.kind, episode.id, episode.title, onRemoveFromPlaylist]);

  const handleDownloadGlyphPress = useCallback(() => {
    if (episode.downloadStatus === 'downloaded') {
      onOpenMenu();
    } else if (isSilentStreamCache && previewExpanded === undefined) {
      usePineStore
        .getState()
        .downloadEpisode(episode.id, { automatic: false })
        .catch(() => {});
    } else {
      onPressDownloadAction();
    }
  }, [
    episode.downloadStatus,
    episode.id,
    isSilentStreamCache,
    previewExpanded,
    onOpenMenu,
    onPressDownloadAction,
  ]);

  const preview = previewExpanded !== undefined;
  const playLabel = isCurrentEpisode && isPlaying ? 'Pause' : 'Play';
  const downloadActionLabel = describeDownloadAction(episode, isSilentStreamCache);
  // VoiceOver and TalkBack treat the row as one button, so its inner buttons are row actions.
  const accessibilityActions = useMemo<AccessibilityActionInfo[]>(
    () =>
      reorderControls
        ? [
            ...(reorderControls.canMoveUp ? [{ name: 'moveUp', label: 'Move up' }] : []),
            ...(reorderControls.canMoveDown ? [{ name: 'moveDown', label: 'Move down' }] : []),
            { name: 'remove', label: 'Remove' },
          ]
        : [
            preview ? { name: 'play', label: playLabel } : { name: 'info', label: 'Episode information' },
            { name: 'download', label: downloadActionLabel },
            { name: 'longpress', label: 'More actions' },
          ],
    [reorderControls, downloadActionLabel, preview, playLabel]
  );

  const handleAccessibilityAction = useCallback(
    (event: AccessibilityActionEvent) => {
      switch (event.nativeEvent.actionName) {
        case 'moveUp':
          reorderControls?.onMoveUp();
          break;
        case 'moveDown':
          reorderControls?.onMoveDown();
          break;
        case 'remove':
          reorderControls?.onRemove();
          break;
        case 'play':
          onPressPlay();
          break;
        case 'info':
          onPressDetails();
          break;
        case 'download':
          handleDownloadGlyphPress();
          break;
        case 'longpress':
          onOpenMenu();
          break;
      }
    },
    [reorderControls, onPressDetails, handleDownloadGlyphPress, onOpenMenu, onPressPlay]
  );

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
      enabled={!preview && swipeConfig.enabled}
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
        onPress={preview ? onPressDetails : onPressPlay}
        onLongPress={onOpenMenu}
        accessibilityRole="button"
        accessibilityLabel={describeRow(
          previewExpanded ? [episode.title, episode.description].join('. ') : episode.title,
          isLoading,
          isCurrentEpisode && isPlaying,
          isArchivedCopy
        )}
        accessibilityState={preview ? { expanded: previewExpanded, busy: isLoading } : { busy: isLoading }}
        accessibilityHint={preview ? 'Toggles the episode description' :
          isCurrentEpisode && isPlaying ? 'Pauses the episode' : 'Plays the episode'}
        accessibilityActions={accessibilityActions}
        onAccessibilityAction={handleAccessibilityAction}
        style={[
          styles.row,
          {
            paddingVertical: isCompact ? 10 : 13,
            backgroundColor: isCurrentEpisode
              ? theme.colors.surfaceHighlight
              : theme.colors.surface,
            borderBottomColor: theme.colors.separator,
            borderLeftWidth: 3,
            borderLeftColor: isCurrentEpisode ? theme.colors.accent : 'transparent',
            paddingLeft: 9,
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
                color: isCurrentEpisode
                  ? theme.colors.text
                  : episode.isPlayed
                    ? theme.colors.textMuted
                    : theme.colors.text,
                fontWeight: isCurrentEpisode
                  ? '700'
                  : episode.isPlayed
                    ? '400'
                    : '600',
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
              accessibilityRole="button"
              accessibilityLabel="Move up"
              accessibilityState={{ disabled: !reorderControls.canMoveUp }}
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
              accessibilityRole="button"
              accessibilityLabel="Move down"
              accessibilityState={{ disabled: !reorderControls.canMoveDown }}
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
            <TouchableOpacity
              onPress={reorderControls.onRemove}
              style={styles.iconBtn}
              accessibilityRole="button"
              accessibilityLabel="Remove"
            >
              <Ionicons name="trash-outline" size={17} color={theme.colors.destructive} />
            </TouchableOpacity>
          </View>
        ) : preview ? (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel={isLoading ? `${playLabel}, loading` : playLabel}
            onPress={(e) => { e.stopPropagation(); onPressPlay(); }}
            style={[styles.previewPlay, { backgroundColor: theme.colors.accentSubtle }]}
          >
            <Text chrome style={{ color: theme.colors.accent, fontWeight: '600' }}>{playLabel}</Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            onPress={(e) => {
              e.stopPropagation();
              onPressDetails();
            }}
            hitSlop={8}
            style={styles.infoBtn}
            accessibilityRole="button"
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
      {previewExpanded || descLines > 0 ? (
        <Text
          numberOfLines={previewExpanded ? undefined : descLines}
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
          {isLoading ? (
            // As wide as the speaker or dot it replaces, so the glyphs after it stay put.
            <PlaybackLoadingIndicator
              size={isPlaying ? SPEAKER_ICON_SIZE : STATUS_BOX_SIZE}
              color={theme.colors.accent}
            />
          ) : isCurrentEpisode && isPlaying ? (
            <Ionicons name="volume-high" size={SPEAKER_ICON_SIZE} color={theme.colors.accent} />
          ) : isBacklog ? (
            <View style={styles.statusDotPlaceholder} />
          ) : (
            <PlayStatusDot status={playStatus} theme={theme} size={STATUS_DOT_SIZE} />
          )}

          <Ionicons
            name={episode.mediaType === 'video' ? 'videocam' : 'volume-medium'}
            size={15}
            color={theme.colors.textSecondary}
          />

          <TouchableOpacity
            onPress={(e) => {
              e.stopPropagation();
              handleDownloadGlyphPress();
            }}
            hitSlop={8}
            style={[styles.dlGlyphBtn, preview && styles.previewDownload]}
            accessibilityRole="button"
            accessibilityLabel={downloadActionLabel}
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
                size={preview ? 24 : 16}
                color={preview ? theme.colors.accent : theme.colors.textTertiary}
              />
            )}
          </TouchableOpacity>

          {episode.isStarred ? (
            <Ionicons name="lock-closed" size={13} color={theme.colors.starred} />
          ) : null}

          {isArchivedCopy ? (
            <Ionicons name="archive-outline" size={14} color={theme.colors.textSecondary} />
          ) : null}
        </View>

        <Text
          numberOfLines={1}
          style={[
            styles.rightMeta,
            preview && styles.rightMetaRaised,
            metaRaised && styles.rightMetaRaised,
            { color: theme.colors.textSecondary },
          ]}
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
  previewPlay: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: 12,
  },
  previewDownload: { minWidth: 32, minHeight: 32 },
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
  // Same box as PlayStatusDot, so the glyphs after it do not shift.
  statusDotPlaceholder: {
    width: STATUS_DOT_SIZE + 4,
    height: STATUS_DOT_SIZE + 4,
  },
  rightMeta: {
    fontSize: 13,
    fontVariant: ['tabular-nums'],
  },
  // Applied only while Text Size raises menus text so 100% stays identical to main.
  rightMetaRaised: {
    flexShrink: 1,
    minWidth: 0,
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

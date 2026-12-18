import React, { useCallback, useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from './ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { wantsPlayback } from '../engine/playback/playbackGuards';
import { usePineStore } from '../store/usePineStore';
import { PineTheme, usePineTheme } from '../theme/theme';
import { PodcastArtwork } from './PodcastArtwork';
import { findEpisodeById, findPodcastById } from './DowncastUI';
import { useArchivePlaybackShowTitle } from './useArchivePlayback';
import { resolveEpisodeArtwork, resolvePodcastArtwork } from '../engine/utils/artwork';
import { hapticSelection } from '../engine/utils/haptics';
import {
  formatRemainingCompact,
  formatSpeed,
  formatTimeMs,
} from '../engine/utils/formatters';
import { nowPlayingLabel } from '../engine/utils/uiLabels';
import { useHorizontalSafeArea } from './safeLayout';

/**
 * Quantize mini-player progress percentage to 0.5% steps (200 steps per episode)
 * so Yoga doesn't run continuous layout passes 4–6×/sec on 120Hz ProMotion displays.
 */
export function quantizeMiniPlayerProgressPct(
  positionMs: number,
  durationMs: number
): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  const raw = Math.min(100, Math.max(0, (Math.max(0, positionMs) / durationMs) * 100));
  return Math.round(raw * 2) / 2;
}

/**
 * Wraps a Zustand selector so it freezes on its last computed value while `active === false`,
 * preventing off-screen playback-tick re-renders without unmounting the MiniPlayerBar
 * (which would cause a layout jump during modal transitions or interactive swipe-back).
 */
export function createActiveGatedSelector<S, T>(
  selectLive: (state: S) => T
): (state: S, active: boolean) => T {
  let hasValue = false;
  let cached!: T;
  return (state: S, active: boolean): T => {
    if (active || !hasValue) {
      cached = selectLive(state);
      hasValue = true;
    }
    return cached;
  };
}

type PineStoreState = ReturnType<typeof usePineStore.getState>;

const MiniPlayerProgressBar = React.memo(function MiniPlayerProgressBar({
  theme,
  active = true,
}: {
  theme: PineTheme;
  active?: boolean;
}) {
  const [selectProgress] = useState(() =>
    createActiveGatedSelector((s: PineStoreState) =>
      quantizeMiniPlayerProgressPct(s.playback.positionMs, s.playback.durationMs)
    )
  );
  const progressPct = usePineStore((s) => selectProgress(s, active));

  return (
    <View
      style={[
        styles.progressTrack,
        { backgroundColor: theme.colors.scrubberTrack },
      ]}
    >
      <View
        style={[
          styles.progressFill,
          {
            width: `${progressPct}%`,
            backgroundColor: theme.colors.accent,
          },
        ]}
      />
    </View>
  );
});

const MiniPlayerSubtitle = React.memo(function MiniPlayerSubtitle({
  showTitle,
  color,
  active = true,
}: {
  showTitle?: string;
  color: string;
  active?: boolean;
}) {
  const [selectSubtitle] = useState(() => {
    let hasValue = false;
    let lastShowTitle: string | undefined;
    let cached = '';
    return (s: PineStoreState, isActive: boolean, title: string | undefined): string => {
      if (!isActive && hasValue && title === lastShowTitle) {
        return cached;
      }
      const pb = s.playback;
      const posWholeSecMs = Math.floor(Math.max(0, pb.positionMs) / 1000) * 1000;
      const durWholeSecMs = Math.floor(Math.max(0, pb.durationMs) / 1000) * 1000;
      const remainingPosMs = pb.positionMs > 0 ? Math.max(1, posWholeSecMs) : 0;

      const timeMeta = s.settings.showRemainingTime
        ? formatRemainingCompact(durWholeSecMs, remainingPosMs, pb.playbackSpeed)
        : durWholeSecMs > 0
          ? `${formatTimeMs(posWholeSecMs)} / ${formatTimeMs(durWholeSecMs)}`
          : '';

      const sleepWholeSecMs =
        pb.sleepRemainingMs && pb.sleepRemainingMs > 0
          ? Math.floor(pb.sleepRemainingMs / 1000) * 1000
          : 0;
      const sleepLabel =
        pb.sleepTimer.type === 'duration' && pb.sleepRemainingMs && pb.sleepRemainingMs > 0
          ? ` • ☾ ${formatTimeMs(sleepWholeSecMs)}`
          : pb.sleepTimer.type === 'end_of_episode'
            ? ' • ☾ End of ep'
            : pb.sleepTimer.type === 'end_of_chapter'
              ? ' • ☾ End of ch'
              : '';

      const speedLabel =
        pb.playbackSpeed !== 1 ? ` • ${formatSpeed(pb.playbackSpeed)}` : '';
      const trimLabel =
        s.settings.smartSpeed && pb.smartSpeedTrimming ? ' • ⚡' : '';

      cached = `${title ?? 'Spruce'}${timeMeta ? ` • ${timeMeta}` : ''}${speedLabel}${trimLabel}${sleepLabel}`;
      lastShowTitle = title;
      hasValue = true;
      return cached;
    };
  });

  const subtitleText = usePineStore((s) => selectSubtitle(s, active, showTitle));

  return (
    <Text chrome numberOfLines={1} style={[styles.epSub, { color }]}>
      {subtitleText}
    </Text>
  );
});

/**
 * Persistent Mini-Player docked directly above the tab bar, or inside a pushed detail screen
 * (see `DetailMiniPlayer`): on its bottom edge, or directly above its own bottom toolbar.
 * Pass `active={false}` when occluded (e.g. TabsLayout behind a pushed screen or `/player`)
 * to freeze tick selectors while keeping geometry stable with zero layout jump.
 */
export const MiniPlayerBar = React.memo(function MiniPlayerBar({
  active = true,
}: {
  active?: boolean;
}) {
  const episode = usePineStore((s) =>
    findEpisodeById(s.episodes, s.playback.currentEpisodeId)
  );
  const podcast = usePineStore((s) => {
    const ep = findEpisodeById(s.episodes, s.playback.currentEpisodeId);
    return ep ? findPodcastById(s.podcasts, ep.podcastId) : undefined;
  });
  const isPlaying = usePineStore((s) => wantsPlayback(s.playback));
  const activeMediaType = usePineStore((s) => s.playback.activeMediaType);
  const theme = usePineTheme();
  const sidePadding = useHorizontalSafeArea();
  const archiveShowTitle = useArchivePlaybackShowTitle(episode);

  const handleOpenPlayer = useCallback(() => {
    router.push('/player');
  }, []);

  const handleTogglePlayPause = useCallback(() => {
    hapticSelection();
    usePineStore.getState().togglePlayPause({ warmVideoLookup: true }).catch(() => {});
  }, []);

  if (!episode) return null;

  const showTitle = podcast?.title ?? archiveShowTitle;
  const podcastArtworkUri = resolvePodcastArtwork(podcast);
  const artworkUri = resolveEpisodeArtwork(episode, podcast);

  return (
    <View
      // A covered bar stays mounted but hidden from VoiceOver and TalkBack, so assistive tech
      // never finds two now-playing bars (the tabs' bar under a pushed screen's own bar).
      accessibilityElementsHidden={!active}
      importantForAccessibility={active ? 'auto' : 'no-hide-descendants'}
      style={[
        styles.wrapper,
        {
          backgroundColor: theme.colors.surfaceElevated,
          borderTopColor: theme.colors.border,
          borderBottomColor: theme.colors.separator,
        },
      ]}
    >
      {/* Progress bar across top of mini-player (quantized to 0.5% steps, frozen when inactive) */}
      <MiniPlayerProgressBar theme={theme} active={active} />

      {/* The open-player button and Play/Pause button are siblings, so VoiceOver reaches each. */}
      <View style={[styles.content, sidePadding]}>
        <TouchableOpacity
          activeOpacity={0.85}
          onPress={handleOpenPlayer}
          accessibilityRole="button"
          accessibilityLabel={nowPlayingLabel(episode.title, showTitle)}
          accessibilityHint="Opens the player"
          style={styles.openPlayerArea}
        >
          <PodcastArtwork
            uri={artworkUri}
            fallbackUri={podcastArtworkUri}
            title={podcast?.title ?? episode.title}
            size={52}
            radius={8}
            theme={theme}
            isImportedMedia={podcast?.isImportedMedia}
            isVideo={activeMediaType === 'video'}
          />

          <View style={styles.textCol}>
            <Text
              chrome
              numberOfLines={1}
              style={[styles.epTitle, { color: theme.colors.text }]}
            >
              {episode.title}
            </Text>
            <MiniPlayerSubtitle
              showTitle={showTitle}
              color={theme.colors.textSecondary}
              active={active}
            />
          </View>
        </TouchableOpacity>

        <View style={styles.controls}>
          <TouchableOpacity
            onPress={handleTogglePlayPause}
            hitSlop={8}
            style={styles.ctrlBtn}
            accessibilityRole="button"
            accessibilityLabel={isPlaying ? 'Pause' : 'Play'}
          >
            <Ionicons
              name={isPlaying ? 'pause' : 'play'}
              size={28}
              color={theme.colors.text}
              style={!isPlaying ? styles.playIconOpticalOffset : undefined}
            />
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  wrapper: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  progressTrack: {
    height: 3,
    width: '100%',
  },
  progressFill: {
    height: '100%',
  },
  // Side padding comes from the safe area, so the background and progress line span the window.
  content: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  // Carries the row's padding so the whole left side, edges included, opens the player.
  openPlayerArea: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 14,
    paddingVertical: 12,
    minHeight: 76,
  },
  textCol: {
    flex: 1,
    marginHorizontal: 12,
  },
  epTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  epSub: {
    fontSize: 12.5,
    marginTop: 3,
    fontVariant: ['tabular-nums'],
  },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    marginRight: 10,
  },
  ctrlBtn: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playIconOpticalOffset: {
    marginLeft: 2,
  },
});

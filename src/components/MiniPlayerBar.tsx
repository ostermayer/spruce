import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { usePineStore } from '../store/usePineStore';
import { usePineTheme } from '../theme/theme';
import { PodcastArtwork } from './PodcastArtwork';
import { useArchivePlaybackShowTitle } from './useArchivePlayback';
import { resolveEpisodeArtwork, resolvePodcastArtwork } from '../engine/utils/artwork';
import { hapticSelection } from '../engine/utils/haptics';
import {
  formatRemainingCompact,
  formatSpeed,
  formatTimeMs,
} from '../engine/utils/formatters';
import { resolveEffectivePlaybackRules } from '../engine/downloads/retentionRules';
import { nowPlayingLabel } from '../engine/utils/uiLabels';
import { useHorizontalSafeArea } from './safeLayout';

/**
 * Downcast's persistent Mini-Player docked directly above the bottom tab bar.
 */
export function MiniPlayerBar() {
  const playback = usePineStore((s) => s.playback);
  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  const settings = usePineStore((s) => s.settings);
  const togglePlayPause = usePineStore((s) => s.togglePlayPause);
  const skipForward = usePineStore((s) => s.skipForward);
  const theme = usePineTheme(settings.theme);
  const sidePadding = useHorizontalSafeArea();

  const episode = playback.currentEpisodeId
    ? episodes.find((e) => e.id === playback.currentEpisodeId)
    : undefined;
  const archiveShowTitle = useArchivePlaybackShowTitle(episode);

  if (!episode) return null;

  const podcast = podcasts.find((p) => p.id === episode.podcastId);
  const showTitle = podcast?.title ?? archiveShowTitle;
  const podcastArtworkUri = resolvePodcastArtwork(podcast);
  const artworkUri = resolveEpisodeArtwork(episode, podcast);
  const rules = resolveEffectivePlaybackRules(
    podcast,
    settings,
    playback.activeMediaType
  );

  const progressPct =
    playback.durationMs > 0
      ? Math.min(100, Math.max(0, (playback.positionMs / playback.durationMs) * 100))
      : 0;

  const timeMeta = settings.showRemainingTime
    ? formatRemainingCompact(
        playback.durationMs,
        playback.positionMs,
        playback.playbackSpeed
      )
    : playback.durationMs > 0
      ? `${formatTimeMs(playback.positionMs)} / ${formatTimeMs(playback.durationMs)}`
      : '';
  const sleepLabel =
    playback.sleepTimer.type === 'duration' && playback.sleepRemainingMs
      ? ` • ☾ ${formatTimeMs(playback.sleepRemainingMs)}`
      : playback.sleepTimer.type === 'end_of_episode'
        ? ' • ☾ End of ep'
        : playback.sleepTimer.type === 'end_of_chapter'
          ? ' • ☾ End of ch'
          : '';

  const triggerHaptic = () => {
    hapticSelection();
  };

  return (
    <View
      style={[
        styles.wrapper,
        {
          backgroundColor: theme.colors.surfaceElevated,
          borderTopColor: theme.colors.border,
          borderBottomColor: theme.colors.separator,
        },
      ]}
    >
      {/* Hairline progress bar across top of mini-player */}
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

      {/* The open-player button and the transport buttons are siblings, so VoiceOver reaches each. */}
      <View style={[styles.content, sidePadding]}>
        <TouchableOpacity
          activeOpacity={0.85}
          onPress={() => router.push('/player')}
          accessibilityRole="button"
          accessibilityLabel={nowPlayingLabel(episode.title, showTitle)}
          accessibilityHint="Opens the player"
          style={styles.openPlayerArea}
        >
          <PodcastArtwork
            uri={artworkUri}
            fallbackUri={podcastArtworkUri}
            title={podcast?.title ?? episode.title}
            size={42}
            radius={6}
            theme={theme}
            isImportedMedia={podcast?.isImportedMedia}
            isVideo={playback.activeMediaType === 'video'}
          />

          <View style={styles.textCol}>
            <Text
              numberOfLines={1}
              style={[styles.epTitle, { color: theme.colors.text }]}
            >
              {episode.title}
            </Text>
            <Text
              numberOfLines={1}
              style={[styles.epSub, { color: theme.colors.textSecondary }]}
            >
              {showTitle ?? 'Spruce'}
              {timeMeta ? ` • ${timeMeta}` : ''}
              {playback.playbackSpeed !== 1 ? ` • ${formatSpeed(playback.playbackSpeed)}` : ''}
              {settings.smartSpeed && playback.smartSpeedTrimming ? ' • ⚡' : ''}
              {sleepLabel}
            </Text>
          </View>
        </TouchableOpacity>

        <View style={styles.controls}>
          <TouchableOpacity
            onPress={() => {
              triggerHaptic();
              togglePlayPause().catch(() => {});
            }}
            hitSlop={8}
            style={styles.ctrlBtn}
            accessibilityRole="button"
            accessibilityLabel={playback.isPlaying ? 'Pause' : 'Play'}
          >
            <Ionicons
              name={playback.isPlaying ? 'pause' : 'play'}
              size={24}
              color={theme.colors.text}
            />
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => {
              triggerHaptic();
              skipForward().catch(() => {});
            }}
            hitSlop={8}
            style={styles.ctrlBtn}
            accessibilityRole="button"
            accessibilityLabel={`Skip forward ${rules.skipForwardSeconds} seconds`}
          >
            <View style={styles.skipBox}>
              <Ionicons
                name="play-forward"
                size={19}
                color={theme.colors.textSecondary}
              />
              <Text style={[styles.skipLabel, { color: theme.colors.textSecondary }]}>
                {rules.skipForwardSeconds}
              </Text>
            </View>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  progressTrack: {
    height: 2,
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
    paddingLeft: 12,
    paddingVertical: 8,
  },
  textCol: {
    flex: 1,
    marginHorizontal: 10,
  },
  epTitle: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  epSub: {
    fontSize: 11.5,
    marginTop: 2,
    fontVariant: ['tabular-nums'],
  },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginRight: 12,
  },
  ctrlBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  skipBox: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  skipLabel: {
    fontSize: 9,
    fontWeight: '700',
    marginTop: -2,
    fontVariant: ['tabular-nums'],
  },
});

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  Linking,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Episode, Podcast } from '../models/types';
import { usePineStore } from '../store/usePineStore';
import { PineDatabase } from '../engine/storage/database';
import { PINE_TYPOGRAPHY } from '../theme/theme';
import { hapticImpact } from '../engine/utils/haptics';
import {
  buildExternalVideoUrl,
  EpisodeVideoSource,
  pickPrimaryVideoSource,
} from '../engine/playback/videoSources';
import {
  applyVideoNudgeOffset,
  formatVideoOffsetLabel,
  mapAudioToVideoSec,
  matchLocalChaptersToYoutube,
  VideoChapterOffset,
  VideoNudgeDirection,
} from '../engine/playback/videoTimeMap';
import {
  canRequestVideoAlignment,
  fetchVideoAlignment,
  pruneVideoAlignCache,
  ShowVideoOffsetsMap,
  VideoAlignCacheMap,
  videoAlignCacheKey,
} from '../engine/playback/videoAlignClient';

interface PendingExternalLaunch {
  episodeId: string;
  podcastId: string;
  source: EpisodeVideoSource;
}

export interface WatchVideoActionState {
  primarySource: EpisodeVideoSource | null;
  menuSubtitle: string | undefined;
  nudgeVisible: boolean;
  showOffsetSec: number;
  launchWatchVideo: () => Promise<void>;
  nudgeOffset: (direction: VideoNudgeDirection) => void;
  reopenWithOffset: () => Promise<void>;
  dismissNudge: () => void;
}

function subtitleForSource(source: EpisodeVideoSource | null): string | undefined {
  if (!source) return undefined;
  if (source.kind === 'rss_video') return 'Switch to video stream in Spruce';
  if (source.kind === 'youtube') return 'Open on YouTube at current time';
  return 'Open on Spotify at current time';
}

async function resolveYoutubeChapterOffsets(
  episode: Episode,
  podcast: Podcast | undefined,
  videoId: string,
  cacheRef: React.MutableRefObject<VideoAlignCacheMap | null>
): Promise<VideoChapterOffset[]> {
  const eligibility = canRequestVideoAlignment({ episode, podcast, videoId });
  if (!eligibility.allowed) return [];

  if (!cacheRef.current) {
    cacheRef.current = await PineDatabase.loadVideoAlignCache().catch(() => ({}));
  }
  const key = videoAlignCacheKey(eligibility.episodeKey, videoId);
  let entry = cacheRef.current[key];
  if (!entry) {
    const res = await fetchVideoAlignment({
      episodeKey: eligibility.episodeKey,
      videoId,
    });
    entry = {
      available: res.available,
      offsets: res.offsets,
      youtubeChapters: res.youtubeChapters,
      cachedAt: Date.now(),
    };
    if (!res.transientFailure) {
      cacheRef.current = pruneVideoAlignCache({ ...cacheRef.current, [key]: entry });
      PineDatabase.saveVideoAlignCache(cacheRef.current).catch(() => {});
    }
  }
  if (entry.available && entry.offsets.length >= 2) return entry.offsets;
  if (entry.youtubeChapters.length >= 3 && episode.chapters.length >= 2) {
    return matchLocalChaptersToYoutube(episode.chapters, entry.youtubeChapters);
  }
  return [];
}

/**
 * Thin player hook coordinating "Watch Video" across RSS alternate enclosures,
 * YouTube/Spotify external handoff, public chapter alignment, and per-show sync nudges.
 */
export function useWatchVideoAction(params: {
  episode: Episode | undefined;
  podcast: Podcast | undefined;
  isVideo: boolean;
  onSwitchRssVideo: () => Promise<void>;
  showHud: (msg: string) => void;
}): WatchVideoActionState {
  const { episode, podcast, isVideo, onSwitchRssVideo, showHud } = params;
  const primarySource = useMemo(
    () => (episode ? pickPrimaryVideoSource(episode, isVideo) : null),
    [episode, isVideo]
  );

  const offsetsRef = useRef<ShowVideoOffsetsMap | null>(null);
  const alignCacheRef = useRef<VideoAlignCacheMap | null>(null);
  const awaitingReturnRef = useRef<PendingExternalLaunch | null>(null);
  const [nudgeLaunch, setNudgeLaunch] = useState<PendingExternalLaunch | null>(null);
  const [showOffsets, setShowOffsets] = useState<ShowVideoOffsetsMap>({});

  const episodeId = episode?.id ?? null;
  const podcastId = podcast?.id ?? episode?.podcastId ?? '';
  const showOffsetSec = podcastId ? (showOffsets[podcastId] ?? 0) : 0;

  useEffect(() => {
    awaitingReturnRef.current = null;
  }, [episodeId]);

  useEffect(() => {
    if (!podcastId || offsetsRef.current) return;
    let active = true;
    PineDatabase.loadShowVideoOffsets()
      .catch((): ShowVideoOffsetsMap => ({}))
      .then((map) => {
        offsetsRef.current = map;
        if (active) setShowOffsets(map);
      });
    return () => {
      active = false;
    };
  }, [podcastId]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active' && awaitingReturnRef.current) {
        setNudgeLaunch(awaitingReturnRef.current);
        awaitingReturnRef.current = null;
      }
    });
    return () => sub.remove();
  }, []);

  const openExternalSource = useCallback(
    async (
      source: EpisodeVideoSource,
      chapterOffsets: VideoChapterOffset[],
      offsetSec: number
    ) => {
      if (!episode) return;
      const posSec = Math.floor(usePineStore.getState().playback.positionMs / 1000);
      const targetSec = mapAudioToVideoSec({
        audioPositionSec: posSec,
        chapterOffsets,
        showOffsetSec: offsetSec,
      });
      const url = buildExternalVideoUrl(source, targetSec);
      if (!url) return;
      usePineStore.getState().pausePlayback();
      const pending: PendingExternalLaunch = {
        episodeId: episode.id,
        podcastId: podcast?.id ?? episode.podcastId,
        source,
      };
      awaitingReturnRef.current = pending;
      try {
        await Linking.openURL(url);
      } catch {
        awaitingReturnRef.current = null;
        Alert.alert('Could Not Open Video', 'No app was available to open this video link.');
      }
    },
    [episode, podcast]
  );

  const launchWatchVideo = useCallback(async () => {
    if (!episode || !primarySource) return;
    hapticImpact();
    if (primarySource.kind === 'rss_video') {
      await onSwitchRssVideo();
      return;
    }
    const map: ShowVideoOffsetsMap =
      offsetsRef.current ??
      (await PineDatabase.loadShowVideoOffsets().catch((): ShowVideoOffsetsMap => ({})));
    offsetsRef.current = map;
    setShowOffsets(map);
    const currentOffset = map[podcastId] ?? 0;

    const chapterOffsets =
      primarySource.kind === 'youtube' && primarySource.youtubeVideoId
        ? await resolveYoutubeChapterOffsets(
            episode,
            podcast,
            primarySource.youtubeVideoId,
            alignCacheRef
          )
        : [];
    await openExternalSource(primarySource, chapterOffsets, currentOffset);
  }, [episode, podcast, podcastId, primarySource, onSwitchRssVideo, openExternalSource]);

  const nudgeOffset = useCallback(
    (direction: VideoNudgeDirection) => {
      if (!podcastId) return;
      hapticImpact();
      const next = applyVideoNudgeOffset(showOffsetSec, direction);
      const nextMap: ShowVideoOffsetsMap = { ...(offsetsRef.current ?? {}), [podcastId]: next };
      if (next === 0) delete nextMap[podcastId];
      offsetsRef.current = nextMap;
      setShowOffsets(nextMap);
      PineDatabase.saveShowVideoOffsets(nextMap).catch(() => {});
      showHud(`Video sync ${formatVideoOffsetLabel(next)}`);
    },
    [podcastId, showOffsetSec, showHud]
  );

  const reopenWithOffset = useCallback(async () => {
    if (!nudgeLaunch) return;
    hapticImpact();
    await openExternalSource(nudgeLaunch.source, [], showOffsetSec);
  }, [nudgeLaunch, openExternalSource, showOffsetSec]);

  const dismissNudge = useCallback(() => setNudgeLaunch(null), []);

  return {
    primarySource,
    menuSubtitle: subtitleForSource(primarySource),
    nudgeVisible: Boolean(nudgeLaunch && nudgeLaunch.episodeId === episodeId),
    showOffsetSec,
    launchWatchVideo,
    nudgeOffset,
    reopenWithOffset,
    dismissNudge,
  };
}

/** Compact inline player bar shown after returning from YouTube/Spotify to nudge per-show sync. */
export const VideoSyncNudgeBar = React.memo(function VideoSyncNudgeBar({
  visible,
  offsetSec,
  accentColor,
  onNudge,
  onReopen,
  onDismiss,
}: {
  visible: boolean;
  offsetSec: number;
  accentColor: string;
  onNudge: (direction: VideoNudgeDirection) => void;
  onReopen: () => void;
  onDismiss: () => void;
}) {
  if (!visible) return null;
  return (
    <View style={styles.bar} accessibilityRole="toolbar" accessibilityLabel="Adjust video sync">
      <View style={styles.topRow}>
        <Text style={styles.title}>
          Video sync{' '}
          <Text style={[PINE_TYPOGRAPHY.tabular, { color: accentColor }]}>
            ({formatVideoOffsetLabel(offsetSec)})
          </Text>
        </Text>
        <TouchableOpacity
          onPress={onDismiss}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Dismiss video sync bar"
        >
          <Ionicons name="close" size={16} color="#AEAEB2" />
        </TouchableOpacity>
      </View>
      <View style={styles.btnRow}>
        <TouchableOpacity
          onPress={() => onNudge('video_ahead')}
          style={styles.pill}
          accessibilityRole="button"
          accessibilityLabel="Video was ahead, shift back 10 seconds"
        >
          <Text style={styles.pillText}>Video ahead (-10s)</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => onNudge('video_behind')}
          style={styles.pill}
          accessibilityRole="button"
          accessibilityLabel="Video was behind, shift forward 10 seconds"
        >
          <Text style={styles.pillText}>Video behind (+10s)</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={onReopen}
          style={[styles.pill, { borderColor: accentColor }]}
          accessibilityRole="button"
          accessibilityLabel="Reopen video at adjusted time"
        >
          <Text style={[styles.pillText, { color: accentColor }]}>Reopen</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  bar: {
    backgroundColor: '#1B1B1E',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#2C2C30',
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 6,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  title: {
    color: '#F5F5F7',
    fontSize: 12,
    fontWeight: '600',
  },
  btnRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  pill: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    backgroundColor: '#2A2A2E',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#3A3A3F',
  },
  pillText: {
    color: '#F5F5F7',
    fontSize: 12,
    fontWeight: '600',
  },
});

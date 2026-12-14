import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AppState, Linking } from 'react-native';
import { Episode, Podcast } from '../models/types';
import { usePineStore } from '../store/usePineStore';
import { PineDatabase } from '../engine/storage/database';
import { hapticImpact } from '../engine/utils/haptics';
import {
  buildExternalVideoUrl,
  EpisodeVideoSource,
  findEpisodeVideoSources,
  pickPrimaryFromSources,
  youtubeVideoSource,
} from '../engine/playback/videoSources';
import {
  formatVideoOffsetLabel,
  mapAudioToVideoSec,
  nudgeVideoLaunchTiming,
  startVideoLaunchTiming,
  VideoChapterOffset,
  VideoLaunchTiming,
  VideoNudgeDirection,
} from '../engine/playback/videoTimeMap';
import {
  canRequestVideoAlignment,
  fetchVideoAlignment,
  ShowVideoOffsetsMap,
  VideoAlignRequest,
} from '../engine/playback/videoAlignClient';
import {
  chapterOffsetsFor,
  createVideoLookup,
  planWatchVideo,
  VideoLookupAnswer,
  WatchVideoPlan,
} from '../engine/playback/videoLookup';

/** Shared by every player mount, so the device cache is read from storage once. */
const videoLookup = createVideoLookup({
  loadCache: () => PineDatabase.loadVideoAlignCache(),
  saveCache: (cache) => PineDatabase.saveVideoAlignCache(cache),
  fetchAlignment: (request) => fetchVideoAlignment(request),
  now: () => Date.now(),
});

// A quick (cached) answer shows no notice; a slow one says what Spruce is doing.
const FINDING_VIDEO_HUD_DELAY_MS = 400;

interface PendingExternalLaunch {
  episodeId: string;
  podcastId: string;
  source: EpisodeVideoSource;
  timing: VideoLaunchTiming;
}

/** One tap's claim: it may still open only while no newer tap or episode replaced it. */
interface LaunchTicket {
  seq: number;
  episodeId: string;
}

type LaunchTarget =
  | { source: EpisodeVideoSource; chapterOffsets: VideoChapterOffset[] }
  | { notice: 'none' | 'retry' };

export interface WatchVideoActionState {
  menuVisible: boolean;
  menuSubtitle: string | undefined;
  nudgeVisible: boolean;
  syncOffsetSec: number;
  launchWatchVideo: () => Promise<void>;
  nudgeOffset: (direction: VideoNudgeDirection) => void;
  reopenWithOffset: () => Promise<void>;
  dismissNudge: () => void;
}

function subtitleForPlan(plan: WatchVideoPlan): string | undefined {
  if (plan.kind === 'rss_video') return 'Switch to video stream in Spruce';
  if (plan.kind === 'youtube') return 'Open on YouTube at current time';
  if (plan.kind === 'open') return 'Open on Spotify at current time';
  if (plan.kind === 'discover') return plan.fallback ? 'Open the video at current time' : 'Find a video of this episode';
  return undefined;
}

function alertNoVideo(notice: 'none' | 'retry'): void {
  if (notice === 'retry') {
    Alert.alert('Still Looking', 'Spruce is still looking for a video of this episode. Try again in a minute.');
  } else {
    Alert.alert('No Video Found', 'Spruce could not find a video of this episode.');
  }
}

async function lookupWithNotice(request: VideoAlignRequest, showHud: (msg: string) => void): Promise<VideoLookupAnswer> {
  const notice = setTimeout(() => showHud('Finding video…'), FINDING_VIDEO_HUD_DELAY_MS);
  try {
    return await videoLookup.lookup(request);
  } finally {
    clearTimeout(notice);
  }
}

/** Where a tap opens: the plan's source with chapter offsets, or why nothing opens. */
async function resolveLaunchTarget(
  plan: Exclude<WatchVideoPlan, { kind: 'none' } | { kind: 'rss_video' }>,
  request: VideoAlignRequest | null,
  episode: Episode,
  showHud: (msg: string) => void
): Promise<LaunchTarget> {
  if (plan.kind === 'open') return { source: plan.source, chapterOffsets: [] };
  if (plan.kind === 'youtube') {
    if (!request) return { source: plan.source, chapterOffsets: [] };
    const answer = await lookupWithNotice({ ...request, videoId: plan.source.youtubeVideoId }, showHud);
    return { source: plan.source, chapterOffsets: chapterOffsetsFor(answer, episode.chapters) };
  }
  const answer = request ? await lookupWithNotice(request, showHud) : null;
  const found = answer?.videoId ? youtubeVideoSource(answer.videoId) : null;
  if (found && answer) return { source: found, chapterOffsets: chapterOffsetsFor(answer, episode.chapters) };
  if (plan.fallback) return { source: plan.fallback, chapterOffsets: [] };
  return { notice: answer?.retryLater ? 'retry' : 'none' };
}

/**
 * Thin player hook for "Watch Video": the RSS video stream, YouTube/Spotify handoff at the
 * aligned time (the server finds the video when no local link names one), and sync nudges.
 */
export function useWatchVideoAction(params: {
  episode: Episode | undefined;
  podcast: Podcast | undefined;
  isVideo: boolean;
  onSwitchRssVideo: () => Promise<void>;
  showHud: (msg: string) => void;
}): WatchVideoActionState {
  const { episode, podcast, isVideo, onSwitchRssVideo, showHud } = params;
  const sources = useMemo(() => (episode ? findEpisodeVideoSources(episode) : []), [episode]);
  const eligibility = useMemo(() => canRequestVideoAlignment({ episode, podcast }), [episode, podcast]);
  const request = useMemo((): VideoAlignRequest | null => {
    if (!eligibility.allowed) return null;
    return { episodeKey: eligibility.episodeKey, feedUrl: eligibility.feedUrl, guid: eligibility.guid };
  }, [eligibility]);
  const plan = useMemo(
    () =>
      planWatchVideo({
        sources,
        primary: pickPrimaryFromSources(sources, isVideo),
        canAskServer: eligibility.allowed,
      }),
    [sources, isVideo, eligibility.allowed]
  );

  const offsetsRef = useRef<ShowVideoOffsetsMap | null>(null);
  const awaitingReturnRef = useRef<PendingExternalLaunch | null>(null);
  const launchSeqRef = useRef(0);
  const [nudgeLaunch, setNudgeLaunch] = useState<PendingExternalLaunch | null>(null);
  // Re-renders after the lookup cache changed, so a known miss hides the menu item.
  const [, setLookupVersion] = useState(0);
  const episodeId = episode?.id ?? null;

  useEffect(() => {
    let active = true;
    videoLookup.load().then(() => active && setLookupVersion((v) => v + 1));
    return () => {
      active = false;
    };
  }, []);

  // A new episode, or leaving the player, drops any launch still waiting on the server.
  useEffect(() => {
    awaitingReturnRef.current = null;
    launchSeqRef.current += 1;
    const launches = launchSeqRef;
    return () => {
      launches.current += 1;
    };
  }, [episodeId]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active' && awaitingReturnRef.current) {
        setNudgeLaunch(awaitingReturnRef.current);
        awaitingReturnRef.current = null;
      }
    });
    return () => sub.remove();
  }, []);

  const beginLaunch = useCallback((forEpisodeId: string): LaunchTicket => {
    launchSeqRef.current += 1;
    return { seq: launchSeqRef.current, episodeId: forEpisodeId };
  }, []);

  const isLaunchCurrent = useCallback(
    (launch: LaunchTicket) =>
      launchSeqRef.current === launch.seq &&
      usePineStore.getState().playback.currentEpisodeId === launch.episodeId,
    []
  );

  const openExternalSource = useCallback(
    async (launch: LaunchTicket, source: EpisodeVideoSource, timing: VideoLaunchTiming) => {
      // Checked right before pausing: the episode this tap was for must still be playing.
      if (!isLaunchCurrent(launch)) return;
      const posSec = Math.floor(usePineStore.getState().playback.positionMs / 1000);
      const url = buildExternalVideoUrl(source, mapAudioToVideoSec({ audioPositionSec: posSec, ...timing }));
      if (!url) return;
      usePineStore.getState().pausePlayback();
      const podcastId = podcast?.id ?? episode?.podcastId ?? '';
      awaitingReturnRef.current = { episodeId: launch.episodeId, podcastId, source, timing };
      try {
        await Linking.openURL(url);
      } catch {
        awaitingReturnRef.current = null;
        Alert.alert('Could Not Open Video', 'No app was available to open this video link.');
      }
    },
    [episode?.podcastId, isLaunchCurrent, podcast?.id]
  );

  const loadShowOffset = useCallback(async (podcastId: string): Promise<number> => {
    offsetsRef.current ??= await PineDatabase.loadShowVideoOffsets().catch((): ShowVideoOffsetsMap => ({}));
    return offsetsRef.current[podcastId] ?? 0;
  }, []);

  const launchWatchVideo = useCallback(async () => {
    if (!episode || plan.kind === 'none') return;
    const launch = beginLaunch(episode.id);
    hapticImpact();
    if (plan.kind === 'rss_video') {
      await onSwitchRssVideo();
      return;
    }
    const target = await resolveLaunchTarget(plan, request, episode, showHud);
    if (plan.kind === 'discover') setLookupVersion((v) => v + 1);
    if (!isLaunchCurrent(launch)) return;
    if ('notice' in target) {
      alertNoVideo(target.notice);
      return;
    }
    const showOffset = await loadShowOffset(podcast?.id ?? episode.podcastId);
    const timing = startVideoLaunchTiming(target.chapterOffsets, showOffset);
    await openExternalSource(launch, target.source, timing);
  }, [
    episode,
    podcast?.id,
    plan,
    request,
    onSwitchRssVideo,
    showHud,
    beginLaunch,
    isLaunchCurrent,
    loadShowOffset,
    openExternalSource,
  ]);

  const nudgeOffset = useCallback(
    (direction: VideoNudgeDirection) => {
      if (!nudgeLaunch) return;
      hapticImpact();
      const timing = nudgeVideoLaunchTiming(nudgeLaunch.timing, direction);
      setNudgeLaunch({ ...nudgeLaunch, timing });
      if (timing.savesShowOffset && nudgeLaunch.podcastId) {
        const nextMap: ShowVideoOffsetsMap = { ...(offsetsRef.current ?? {}), [nudgeLaunch.podcastId]: timing.nudgeSec };
        if (timing.nudgeSec === 0) delete nextMap[nudgeLaunch.podcastId];
        offsetsRef.current = nextMap;
        PineDatabase.saveShowVideoOffsets(nextMap).catch(() => {});
      }
      showHud(`Video sync ${formatVideoOffsetLabel(timing.nudgeSec)}`);
    },
    [nudgeLaunch, showHud]
  );

  const reopenWithOffset = useCallback(async () => {
    if (!nudgeLaunch) return;
    hapticImpact();
    await openExternalSource(beginLaunch(nudgeLaunch.episodeId), nudgeLaunch.source, nudgeLaunch.timing);
  }, [nudgeLaunch, beginLaunch, openExternalSource]);

  const dismissNudge = useCallback(() => setNudgeLaunch(null), []);

  // The server found no video lately: no menu item that would only say so again.
  const knownMiss = eligibility.allowed && videoLookup.hasFreshMiss(eligibility.episodeKey);
  const hidesDiscover = plan.kind === 'discover' && !plan.fallback && knownMiss;

  return {
    menuVisible: plan.kind !== 'none' && !hidesDiscover,
    menuSubtitle: subtitleForPlan(plan),
    nudgeVisible: Boolean(nudgeLaunch && nudgeLaunch.episodeId === episodeId),
    syncOffsetSec: nudgeLaunch?.timing.nudgeSec ?? 0,
    launchWatchVideo,
    nudgeOffset,
    reopenWithOffset,
    dismissNudge,
  };
}

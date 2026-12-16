import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AppState, Linking } from 'react-native';
import { Episode, Podcast } from '../models/types';
import { getPlayIntentMark, isPlayLoading, usePineStore } from '../store/usePineStore';
import { PineDatabase } from '../engine/storage/database';
import { hapticImpact } from '../engine/utils/haptics';
import {
  formatVideoOffsetLabel,
  nudgeVideoLaunchTiming,
  VideoNudgeDirection,
} from '../engine/playback/videoTimeMap';
import {
  canRequestVideoAlignment,
  fetchVideoAlignment,
  ShowVideoOffsetsMap,
  VideoAlignRequest,
} from '../engine/playback/videoAlignClient';
import { createVideoLookup, planEpisodeWatchVideo, WatchVideoPlan } from '../engine/playback/videoLookup';
import {
  createLaunchClaims,
  LaunchProbe,
  LaunchTicket,
  openExternalVideo,
  PendingExternalLaunch,
  runWatchVideoTap,
  WatchVideoLaunchDeps,
  WatchVideoNotice,
} from '../engine/playback/watchVideoLaunch';

/** Shared by every player mount, so the device cache is read from storage once. */
const videoLookup = createVideoLookup({
  loadCache: () => PineDatabase.loadVideoAlignCache(),
  saveCache: (cache) => PineDatabase.saveVideoAlignCache(cache),
  fetchAlignment: (request) => fetchVideoAlignment(request),
  now: () => Date.now(),
});

/** What a tap's claim reads from the store. */
const STORE_PROBE: LaunchProbe = {
  currentEpisodeId: () => usePineStore.getState().playback.currentEpisodeId,
  listenerPlays: () => getPlayIntentMark().listenerPlay,
  isPlayLoading,
};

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
  if (plan.kind === 'open') {
    return plan.source.kind === 'youtube' ? 'Open on YouTube at current time' : 'Open on Spotify at current time';
  }
  if (plan.kind === 'discover') return plan.fallback ? 'Open the video at current time' : 'Find a video of this episode';
  return undefined;
}

function alertNotice(notice: WatchVideoNotice): void {
  if (notice === 'retry') {
    Alert.alert('Still Looking', 'Spruce is still looking for a video of this episode. Try again in a minute.');
  } else if (notice === 'open_failed') {
    Alert.alert('Could Not Open Video', 'No app was available to open this video link.');
  } else {
    Alert.alert('No Video Found', 'Spruce could not find a video of this episode.');
  }
}

function scheduleNotice(show: () => void, delayMs: number): () => void {
  const timer = setTimeout(show, delayMs);
  return () => clearTimeout(timer);
}

/**
 * Thin player hook for "Watch Video": the RSS video stream, YouTube/Spotify handoff at the
 * aligned time (the server finds the video when no local link names one), and sync nudges.
 * The tap itself, and every guard after its waits, is `watchVideoLaunch.ts`.
 */
export function useWatchVideoAction(params: {
  episode: Episode | undefined;
  podcast: Podcast | undefined;
  isVideo: boolean;
  /** Switches the named episode to its video stream; nothing when another episode plays. */
  onSwitchRssVideo: (episodeId: string) => Promise<void>;
  showHud: (msg: string) => void;
}): WatchVideoActionState {
  const { episode, podcast, isVideo, onSwitchRssVideo, showHud } = params;
  // A listing answer can make the show public (ADR-047): eligibility is read again when it does.
  const listedFeedsEpoch = usePineStore((s) => s.listedFeedsEpoch);
  const eligibility = useMemo(() => {
    // Read for its change alone: the listed set it stands for is read inside the rule.
    void listedFeedsEpoch;
    return canRequestVideoAlignment({ episode, podcast });
  }, [episode, podcast, listedFeedsEpoch]);
  const request = useMemo((): VideoAlignRequest | null => {
    if (!eligibility.allowed) return null;
    return { episodeKey: eligibility.episodeKey, feedUrl: eligibility.feedUrl, guid: eligibility.guid };
  }, [eligibility]);
  const plan = useMemo(
    () => planEpisodeWatchVideo({ episode, isVideo, canAskServer: eligibility.allowed }),
    [episode, isVideo, eligibility.allowed]
  );

  const offsetsRef = useRef<ShowVideoOffsetsMap | null>(null);
  const awaitingReturnRef = useRef<PendingExternalLaunch | null>(null);
  const claims = useMemo(() => createLaunchClaims(STORE_PROBE), []);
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
    claims.invalidate();
    return () => claims.invalidate();
  }, [episodeId, claims]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active' && awaitingReturnRef.current) {
        setNudgeLaunch(awaitingReturnRef.current);
        awaitingReturnRef.current = null;
      }
    });
    return () => sub.remove();
  }, []);

  const loadShowOffset = useCallback(async (podcastId: string): Promise<number> => {
    offsetsRef.current ??= await PineDatabase.loadShowVideoOffsets().catch((): ShowVideoOffsetsMap => ({}));
    return offsetsRef.current[podcastId] ?? 0;
  }, []);

  const depsFor = useCallback(
    (ticket: LaunchTicket): WatchVideoLaunchDeps => ({
      holds: () => claims.holds(ticket),
      switchRssVideo: onSwitchRssVideo,
      lookup: (lookupRequest) => videoLookup.lookup(lookupRequest),
      loadShowOffset,
      audioPositionSec: () => Math.floor(usePineStore.getState().playback.positionMs / 1000),
      pausePlayback: () => usePineStore.getState().pausePlayback(),
      openUrl: async (url) => {
        await Linking.openURL(url);
      },
      showHud,
      notify: alertNotice,
      remember: (launch) => {
        awaitingReturnRef.current = launch;
      },
      scheduleNotice,
      onLookupSettled: () => setLookupVersion((v) => v + 1),
    }),
    [claims, onSwitchRssVideo, loadShowOffset, showHud]
  );

  const launchWatchVideo = useCallback(async () => {
    if (!episode || plan.kind === 'none') return;
    const deps = depsFor(claims.begin(episode.id));
    hapticImpact();
    await runWatchVideoTap(
      {
        plan,
        request,
        episodeId: episode.id,
        podcastId: podcast?.id ?? episode.podcastId,
        chapters: episode.chapters,
      },
      deps
    );
  }, [episode, podcast?.id, plan, request, claims, depsFor]);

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

  // Reopen moves the launch the listener came back from, at that launch's audio second.
  const reopenWithOffset = useCallback(async () => {
    if (!nudgeLaunch) return;
    hapticImpact();
    await openExternalVideo(nudgeLaunch, depsFor(claims.begin(nudgeLaunch.episodeId)));
  }, [nudgeLaunch, claims, depsFor]);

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

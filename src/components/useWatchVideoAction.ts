import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, Linking } from 'react-native';
import { Episode, Podcast } from '../models/types';
import { getPlayIntentMark, isPlayLoading, noListenerActionSince, usePineStore } from '../store/usePineStore';
import { PineDatabase } from '../engine/storage/database';
import { hapticImpact } from '../engine/utils/haptics';
import {
  formatVideoOffsetLabel,
  nudgeVideoLaunchTiming,
  VideoNudgeDirection,
} from '../engine/playback/videoTimeMap';
import {
  backgroundAlignRequest,
  canRequestVideoAlignment,
  ShowVideoOffsetsMap,
  VideoAlignRequest,
} from '../engine/playback/videoAlignClient';
import {
  planEpisodeWatchVideo,
  shouldAskInBackground,
  WatchVideoPlan,
} from '../engine/playback/videoLookup';
import {
  EpisodeVideoSourceInput,
  extractVideoLinksFromShowNotes,
} from '../engine/playback/videoSources';
import { sharedVideoLookup as videoLookup } from '../engine/playback/videoLookupService';
import {
  createInlineVideoSession,
  currentInlineTransport,
  InlineVideoSession,
  InlineVideoSnapshot,
  leaveInlineVideo,
} from '../engine/playback/inlineYoutube';
import { alertOverPlayer } from './useInlineCover';
import { youtubeNoticeRead } from '../engine/playback/youtubeTerms';
import { KnownVideoKind, knownVideoKind } from '../engine/playback/playerTabs';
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

/** What the inline session asks of the player screen showing it, bound while one is mounted. */
const inlineBinding: {
  onChange: (snapshot: InlineVideoSnapshot) => void;
  showHud: (message: string) => void;
  openExternally: (launch: PendingExternalLaunch) => Promise<void>;
} = { onChange: () => {}, showHud: () => {}, openExternally: async () => {} };

/**
 * The one inline video of the app's one player screen (module level, as the device cache
 * above): the podcast is the store's, the screen's parts come through `inlineBinding`.
 */
const inlineSession = createInlineVideoSession({
  pauseAudio: () => usePineStore.getState().pausePlayback(),
  returnToAudio: async (sessionEpisodeId, audioSec, play) => {
    const store = usePineStore.getState();
    if (store.playback.currentEpisodeId !== sessionEpisodeId) return;
    const seeking = store.seekToMs(audioSec * 1000);
    // Taken after the seek counted itself: a Pause (or any play) the listener makes while the
    // seek waits wins, and the handback then plays nothing.
    const mark = getPlayIntentMark();
    await seeking;
    const after = usePineStore.getState();
    const stillOurs = after.playback.currentEpisodeId === sessionEpisodeId && !currentInlineTransport();
    if (!play || !stillOurs || !noListenerActionSince(mark)) return;
    // A refused resume (Stream on Wi-Fi Only on cellular) says why instead of doing nothing.
    await after.resumeAtPosition().catch((err: unknown) => {
      inlineBinding.showHud(err instanceof Error && err.message ? err.message : 'Could not play the episode.');
    });
  },
  showAudioPosition: (sessionEpisodeId, audioSec) =>
    usePineStore.getState().showInlineVideoPosition(sessionEpisodeId, Math.round(audioSec * 1000)),
  openExternally: (target) => inlineBinding.openExternally(target),
  showHud: (message) => inlineBinding.showHud(message),
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  onChange: (snapshot) => inlineBinding.onChange(snapshot),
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
  /** The episode's known video, for the Video tab: the feed's own, or YouTube; null without one. */
  knownVideo: KnownVideoKind | null;
  /** The device's answers are loaded: a video it already knows is in `knownVideo`. */
  answersLoaded: boolean;
  /** YouTube playing inline in the Video tab (idle when none). */
  inline: InlineVideoSnapshot;
  inlineSession: InlineVideoSession;
  nudgeVisible: boolean;
  syncOffsetSec: number;
  launchWatchVideo: () => Promise<void>;
  /** The same tap, but the video opens in YouTube's app or site: nothing loads in Spruce. */
  launchWatchVideoOutside: () => Promise<void>;
  nudgeOffset: (direction: VideoNudgeDirection) => void;
  reopenWithOffset: () => Promise<void>;
  dismissNudge: () => void;
}

function subtitleForPlan(plan: WatchVideoPlan): string | undefined {
  if (plan.kind === 'rss_video') return 'Switch to video stream in Spruce';
  if (plan.kind === 'youtube') return 'Watch the video at current time';
  if (plan.kind === 'open') {
    return plan.source.kind === 'youtube' ? 'Open on YouTube at current time' : 'Open on Spotify at current time';
  }
  if (plan.kind === 'discover') {
    return plan.fallback.kind === 'youtube' ? 'Watch the video at current time' : 'Open the video at current time';
  }
  return undefined;
}

function alertNotice(notice: WatchVideoNotice): void {
  if (notice === 'open_failed') alertOverPlayer('Could Not Open Video', 'No app was available to open this video link.');
}

function scheduleNotice(show: () => void, delayMs: number): () => void {
  const timer = setTimeout(show, delayMs);
  return () => clearTimeout(timer);
}

const EMPTY_SIBLINGS: readonly Episode[] = [];

/**
 * Thin player hook for "Watch Video": the RSS video stream, YouTube/Spotify handoff at the
 * aligned time, and sync nudges. The item shows only for a known video: one the feed declares,
 * or one the server named (asked once in the background when the player shows a public episode
 * with none). The tap itself, and every guard after its waits, is `watchVideoLaunch.ts`.
 */
export function useWatchVideoAction(params: {
  episode: Episode | undefined;
  podcast: Podcast | undefined;
  isVideo: boolean;
  /** Switches the named episode to its video stream; nothing when another episode plays. */
  onSwitchRssVideo: (episodeId: string) => Promise<void>;
  /** The feed's stream can be switched to (a video variant). */
  hasFeedVideo: boolean;
  /** A YouTube video starts inline: the player shows its Video tab. */
  onInlineStart: () => void;
  showHud: (msg: string) => void;
  /** The player is on screen (not under another screen, not in the background): a tap holds. */
  screenShown: boolean;
  /** The player is on screen and in front: the background question may ask. */
  screenActive: boolean;
  /** YouTube's player fits the Video tab's stage; else a video opens in YouTube. */
  fitsInline: boolean;
  /** A YouTube video would play inline before the notice was read (`youtubeNoticeRead`): the player shows it. */
  onYoutubeNoticeNeeded: () => void;
}): WatchVideoActionState {
  const { episode, podcast, isVideo, onSwitchRssVideo, hasFeedVideo, onInlineStart, showHud } = params;
  const { screenShown, screenActive, fitsInline, onYoutubeNoticeNeeded } = params;
  // Read by taps and background asks right before dispatch: live screen state, not stale closure state.
  const screenRef = useRef({ shown: screenShown, active: screenActive, fits: fitsInline });
  useEffect(() => {
    screenRef.current = { shown: screenShown, active: screenActive, fits: fitsInline };
  }, [screenShown, screenActive, fitsInline]);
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
  // The feed's other stored episodes: a show-notes video their notes name too is no episode's.
  // Keyed on episode/show identity + show-notes fields + feed refresh timestamp (NOT the full
  // `episode` object) so position/star/bookmark/download updates never rescan 40k episodes or
  // invalidate `siblingCounts`, and short-circuited when the episode's notes carry no video links.
  const epIdForVideo = episode?.id;
  const epPodcastId = episode?.podcastId;
  const epMediaType = episode?.mediaType;
  const epMediaUrl = episode?.mediaUrl;
  const epAlternateMediaUrl = episode?.alternateMediaUrl;
  const epAlternateMediaType = episode?.alternateMediaType;
  const epAlternateMimeType = episode?.alternateMimeType;
  const epContentLinks = episode?.contentLinks;
  const epLink = episode?.link;
  const epDescriptionHtml = episode?.descriptionHtml;
  const epDescription = episode?.description;
  const podcastRefreshedAt = podcast?.lastRefreshedAt;

  const videoEpisodeInput = useMemo<EpisodeVideoSourceInput | undefined>(() => {
    if (!epIdForVideo) return undefined;
    return {
      mediaType: epMediaType!,
      mediaUrl: epMediaUrl!,
      alternateMediaUrl: epAlternateMediaUrl,
      alternateMediaType: epAlternateMediaType,
      alternateMimeType: epAlternateMimeType,
      contentLinks: epContentLinks,
      link: epLink,
      descriptionHtml: epDescriptionHtml,
      description: epDescription,
    };
  }, [
    epIdForVideo,
    epMediaType,
    epMediaUrl,
    epAlternateMediaUrl,
    epAlternateMediaType,
    epAlternateMimeType,
    epContentLinks,
    epLink,
    epDescriptionHtml,
    epDescription,
  ]);

  const siblings = useMemo(() => {
    // Re-read siblings when the show refreshes (new episodes or updated show notes).
    void podcastRefreshedAt;
    if (!epIdForVideo || !epPodcastId) return EMPTY_SIBLINGS;
    if (extractVideoLinksFromShowNotes(epDescriptionHtml, epDescription).length === 0) {
      return EMPTY_SIBLINGS;
    }
    return usePineStore
      .getState()
      .episodes.filter((e) => e.podcastId === epPodcastId && e.id !== epIdForVideo);
  }, [epIdForVideo, epPodcastId, epDescriptionHtml, epDescription, podcastRefreshedAt]);
  // Subscribed to the shared lookup store so answers fetched on Play are read synchronously on
  // open, and any in-flight lookup settling after open updates the tabs without switching them.
  const lookupVersion = useSyncExternalStore(videoLookup.subscribe, videoLookup.getVersion);
  void lookupVersion;
  // `lookupLoaded` stays strictly false after a failed disk read (preserving write protection and
  // blocking uncached background asks), while `loadSettled` lets the player freeze its default tab
  // once the mount load settles (Neon F1, Carbon F2). In-memory answers still surface on render 1.
  const lookupLoaded = videoLookup.isLoaded();
  const [loadSettled, setLoadSettled] = useState(() => videoLookup.isLoaded());
  const loadSettledRef = useRef(loadSettled);
  const serverVideoId = eligibility.allowed ? videoLookup.knownVideoId(eligibility.episodeKey) : null;
  // A string, so the plan is worked out again only when the refusals change.
  const refused = eligibility.allowed ? videoLookup.refusedVideoIds(eligibility.episodeKey).join(',') : '';
  const plan = useMemo(
    () =>
      planEpisodeWatchVideo({
        episode: videoEpisodeInput,
        siblings,
        isVideo,
        canAskServer: eligibility.allowed,
        serverVideoId,
        refusedVideoIds: refused ? refused.split(',') : [],
      }),
    [videoEpisodeInput, siblings, isVideo, eligibility.allowed, serverVideoId, refused]
  );

  const offsetsRef = useRef<ShowVideoOffsetsMap | null>(null);
  const awaitingReturnRef = useRef<PendingExternalLaunch | null>(null);
  const claims = useMemo(() => createLaunchClaims(STORE_PROBE), []);
  const [inline, setInline] = useState<InlineVideoSnapshot>(() => inlineSession.snapshot());
  const [nudgeLaunch, setNudgeLaunch] = useState<PendingExternalLaunch | null>(null);
  const episodeId = episode?.id ?? null;

  // Settle initial mount load to freeze the default tab, and retry disk reads on later episode
  // changes or foreground return if a transient failure left the cache unread (Neon F1, F2).
  useEffect(() => {
    if (videoLookup.isLoaded()) {
      loadSettledRef.current = true;
      return;
    }
    if (loadSettledRef.current && !screenActive) return;
    let active = true;
    videoLookup
      .load()
      .catch(() => {})
      .finally(() => {
        if (active) {
          loadSettledRef.current = true;
          setLoadSettled(true);
        }
      });
    return () => {
      active = false;
    };
  }, [episodeId, screenActive]);

  /** Live foreground & privacy check immediately before any server call (Astra F1, Neon F1). */
  const canDispatchToServer = useCallback(
    (expectedEpisodeKey: string, opts: { background: boolean; videoId?: string }): boolean => {
      if (opts.background) {
        if (!screenRef.current.active || AppState.currentState !== 'active') return false;
      } else if (!screenRef.current.shown || AppState.currentState === 'background') {
        return false;
      }
      const live = usePineStore.getState();
      const liveEpId = live.playback.currentEpisodeId;
      if (!liveEpId || liveEpId !== episodeId) return false;
      if (opts.background && live.playback.activeMediaType === 'video') return false;
      const liveEp = live.episodes.find((e) => e.id === liveEpId);
      if (!liveEp) return false;
      const livePod = live.podcasts.find((p) => p.id === liveEp.podcastId);
      const gate = canRequestVideoAlignment({ episode: liveEp, podcast: livePod, videoId: opts.videoId });
      if (!gate.allowed || gate.episodeKey !== expectedEpisodeKey) return false;
      if (opts.background && !backgroundAlignRequest(liveEp, gate)) return false;
      return true;
    },
    [episodeId]
  );

  // Once each time the player shows a public episode with no known video, with the app on
  // screen: an unanswered question waits a while before it is asked again, never in a loop.
  useEffect(() => {
    const background = episode && request ? backgroundAlignRequest(episode, request) : null;
    if (!lookupLoaded || !screenActive) return;
    if (!shouldAskInBackground({ plan, request: background, playingVideo: isVideo }, videoLookup) || !background) return;
    videoLookup
      .lookup(background, {
        beforeFetch: () => canDispatchToServer(background.episodeKey, { background: true }),
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episodeId, request?.episodeKey, lookupLoaded, screenActive]);

  // A new episode, or leaving the player, drops any launch still waiting on the server.
  useEffect(() => {
    awaitingReturnRef.current = null;
    claims.invalidate();
    return () => claims.invalidate();
  }, [episodeId, claims]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      // YouTube's audio never plays without its player on screen: the podcast takes over.
      if (next === 'background') inlineSession.backToAudio('background').catch(() => {});
      if (next === 'active' && awaitingReturnRef.current) {
        setNudgeLaunch(awaitingReturnRef.current);
        awaitingReturnRef.current = null;
      }
    });
    return () => sub.remove();
  }, []);

  // While YouTube plays inline: the podcast resumed from elsewhere (the lock screen, CarPlay)
  // takes over at the video's time; another episode in the player stops the video.
  useEffect(() => {
    if (!inline.episodeId) return undefined;
    const sessionEpisodeId = inline.episodeId;
    return usePineStore.subscribe((state, prev) => {
      if (state.playback.currentEpisodeId !== sessionEpisodeId) inlineSession.abandon();
      else if (state.playback.isPlaying && !prev.playback.isPlaying) {
        inlineSession.backToAudio('audio_resumed').catch(() => {});
      }
    });
  }, [inline.episodeId]);

  // Leaving the player hands back to the podcast.
  useEffect(() => () => void inlineSession.backToAudio('leave').catch(() => {}), []);

  const loadShowOffset = useCallback(async (podcastId: string): Promise<number> => {
    offsetsRef.current ??= await PineDatabase.loadShowVideoOffsets().catch((): ShowVideoOffsetsMap => ({}));
    return offsetsRef.current[podcastId] ?? 0;
  }, []);

  const depsFor = useCallback(
    (ticket: LaunchTicket): WatchVideoLaunchDeps => ({
      // Another screen over the player, or the background, ends a tap still waiting: nothing
      // starts or opens unseen (check AppState directly too before passive effects flush; Carbon F1).
      holds: () => claims.holds(ticket) && screenRef.current.shown && AppState.currentState !== 'background',
      switchRssVideo: onSwitchRssVideo,
      lookup: (lookupRequest) =>
        videoLookup.lookup(lookupRequest, {
          beforeFetch: () =>
            claims.holds(ticket) &&
            canDispatchToServer(lookupRequest.episodeKey, {
              background: false,
              videoId: lookupRequest.videoId,
            }),
        }),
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
      openInline: async (launch) => {
        // Abort unseen launches if backgrounded before passive visibility effects flush (Carbon F1).
        if (!claims.holds(ticket) || !screenRef.current.shown || AppState.currentState === 'background') {
          return true;
        }
        // A stage too small for YouTube's player opens the video in YouTube.
        if (!screenRef.current.fits) return false;
        // The first video waits for the notice that videos play through YouTube.
        if (!youtubeNoticeRead()) {
          onYoutubeNoticeNeeded();
          return true;
        }
        const started = inlineSession.start(launch);
        if (started) {
          // A sync bar left from a video opened in YouTube before is over.
          awaitingReturnRef.current = null;
          setNudgeLaunch(null);
          onInlineStart();
        }
        return started;
      },
    }),
    [claims, canDispatchToServer, onSwitchRssVideo, loadShowOffset, showHud, onInlineStart, onYoutubeNoticeNeeded]
  );
  // The inline session reaches this screen while it is mounted: its state, its HUD, and the
  // YouTube launch a video that cannot play inline falls back to.
  useEffect(() => {
    inlineBinding.onChange = setInline;
    inlineBinding.showHud = showHud;
    inlineBinding.openExternally = (launch) => openExternalVideo(launch, depsFor(claims.begin(launch.episodeId)));
    return () => {
      inlineBinding.onChange = () => {};
      inlineBinding.showHud = () => {};
      inlineBinding.openExternally = async () => {};
    };
  }, [showHud, depsFor, claims]);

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

  const launchWatchVideoOutside = useCallback(async () => {
    if (!episode || plan.kind === 'none') return;
    const deps: WatchVideoLaunchDeps = { ...depsFor(claims.begin(episode.id)), openInline: undefined };
    hapticImpact();
    await runWatchVideoTap(
      { plan, request, episodeId: episode.id, podcastId: podcast?.id ?? episode.podcastId, chapters: episode.chapters },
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
    // A video playing here hands back first: it never plays on while YouTube opens.
    await leaveInlineVideo();
    await openExternalVideo(nudgeLaunch, depsFor(claims.begin(nudgeLaunch.episodeId)));
  }, [nudgeLaunch, claims, depsFor]);

  const dismissNudge = useCallback(() => setNudgeLaunch(null), []);
  const inlineHere = inline.episodeId !== null && inline.episodeId === episodeId;

  return {
    // The video already plays inline: the menu offers no second start of it.
    menuVisible: plan.kind !== 'none' && !inlineHere,
    menuSubtitle: subtitleForPlan(plan),
    knownVideo: knownVideoKind({ isVideo, hasFeedVideo, plan, inlineActive: inlineHere }),
    answersLoaded: lookupLoaded || loadSettled,
    inline,
    inlineSession,
    // The sync bar belongs to a video opened in YouTube, never to one playing here.
    nudgeVisible: Boolean(nudgeLaunch && nudgeLaunch.episodeId === episodeId && !inlineHere),
    syncOffsetSec: nudgeLaunch?.timing.nudgeSec ?? 0,
    launchWatchVideo,
    launchWatchVideoOutside,
    nudgeOffset,
    reopenWithOffset,
    dismissNudge,
  };
}

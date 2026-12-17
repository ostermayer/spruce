/**
 * One Watch Video tap, apart from React: it switches to the feed's video stream, or finds the
 * video and then pauses Spruce and opens the video at the aligned time. A tap waits (the server,
 * the stored offsets, a 60 ms menu delay), so after every wait it checks that its claim still
 * holds (`createLaunchClaims`): no newer tap, the same episode, and no play the listener started
 * or that is loading. A tap that lost its claim does nothing, so it never pauses, switches or
 * opens another episode. Zero React Native / Expo imports so every guard is unit-testable in Node.
 */

import { VideoAlignRequest } from './videoAlignClient';
import { chapterOffsetsFor, VideoLookupAnswer, WatchVideoPlan } from './videoLookup';
import { buildExternalVideoUrl, EpisodeVideoSource, youtubeVideoSource } from './videoSources';
import { mapAudioToVideoSec, RssChapterLike, startVideoLaunchTiming, VideoLaunchTiming } from './videoTimeMap';

/** A slow lookup says what Spruce is doing after this long; a quick (cached) one says nothing. */
export const FINDING_VIDEO_NOTICE_DELAY_MS = 400;
export const FINDING_VIDEO_NOTICE = 'Finding video…';
/** The video the menu offered turned out to be none of this episode's. */
export const NO_VIDEO_NOTICE = 'No Video for This Episode';
/** The server is still checking the video the notes name: try again shortly. */
export const VIDEO_NOT_READY_NOTICE = 'Video Not Ready Yet';

/** A video opened outside Spruce: where the nudge bar and Reopen start from. */
export interface PendingExternalLaunch {
  episodeId: string;
  podcastId: string;
  source: EpisodeVideoSource;
  timing: VideoLaunchTiming;
  /** The audio second the video opened at: a nudge moves this launch, not today's playhead. */
  audioPositionSec: number;
}

/** What the store says about playback now; the claim compares it with the moment of the tap. */
export interface LaunchProbe {
  currentEpisodeId: () => string | null;
  /** Counts the plays the listener started (not automatic advances). */
  listenerPlays: () => number;
  /** A play is loading, or a listener tap holds the slot for one. */
  isPlayLoading: () => boolean;
}

export interface LaunchTicket {
  seq: number;
  episodeId: string;
  listenerPlays: number;
}

/** The claims of one player screen: each tap takes one, and a new one ends the older ones. */
export function createLaunchClaims(probe: LaunchProbe) {
  let seq = 0;
  return {
    begin(episodeId: string): LaunchTicket {
      seq += 1;
      return { seq, episodeId, listenerPlays: probe.listenerPlays() };
    },
    /** Ends every claim: the episode changed or the screen went away. */
    invalidate(): void {
      seq += 1;
    },
    holds(ticket: LaunchTicket): boolean {
      return (
        ticket.seq === seq &&
        probe.currentEpisodeId() === ticket.episodeId &&
        probe.listenerPlays() === ticket.listenerPlays &&
        !probe.isPlayLoading()
      );
    },
  };
}

export type LaunchClaims = ReturnType<typeof createLaunchClaims>;

export type WatchVideoNotice = 'open_failed';

/** Everything a tap touches; `holds` is this tap's claim. */
export interface WatchVideoLaunchDeps {
  holds: () => boolean;
  /** Switches the named episode to its feed video; the store refuses any other episode. */
  switchRssVideo: (episodeId: string) => Promise<void>;
  lookup: (request: VideoAlignRequest) => Promise<VideoLookupAnswer>;
  loadShowOffset: (podcastId: string) => Promise<number>;
  audioPositionSec: () => number;
  pausePlayback: () => void;
  openUrl: (url: string) => Promise<void>;
  showHud: (message: string) => void;
  notify: (notice: WatchVideoNotice) => void;
  /** Where the next return to Spruce shows the nudge bar; null when nothing opened. */
  remember: (launch: PendingExternalLaunch | null) => void;
  /** Runs `show` after `delayMs`; returns its cancel. */
  scheduleNotice: (show: () => void, delayMs: number) => () => void;
  onLookupSettled?: () => void;
  /**
   * Plays a YouTube video inline in the player from `launch.audioPositionSec`; false when it
   * cannot, and the video opens in YouTube instead. The inline session pauses the podcast.
   */
  openInline?: (launch: PendingExternalLaunch) => Promise<boolean>;
}

export interface WatchVideoTap {
  plan: WatchVideoPlan;
  request: VideoAlignRequest | null;
  episodeId: string;
  podcastId: string;
  chapters: readonly RssChapterLike[];
}

interface LaunchTarget {
  source: EpisodeVideoSource;
  chapterOffsets: ReturnType<typeof chapterOffsetsFor>;
}

async function lookupWithNotice(request: VideoAlignRequest, deps: WatchVideoLaunchDeps): Promise<VideoLookupAnswer> {
  const cancel = deps.scheduleNotice(() => {
    if (deps.holds()) deps.showHud(FINDING_VIDEO_NOTICE);
  }, FINDING_VIDEO_NOTICE_DELAY_MS);
  try {
    return await deps.lookup(request);
  } finally {
    cancel();
  }
}

/**
 * Where a tap opens: the plan's source with chapter offsets; a found video, else the known one.
 * Null when the server's answer shows the offered video is none of the episode's: it refused the
 * proposal as the show's, or definitely found none where only it had named one before.
 */
async function resolveLaunchTarget(
  plan: Exclude<WatchVideoPlan, { kind: 'none' } | { kind: 'rss_video' }>,
  tap: WatchVideoTap,
  deps: WatchVideoLaunchDeps
): Promise<LaunchTarget | null | 'pending'> {
  if (plan.kind === 'open') return { source: plan.source, chapterOffsets: [] };
  const chapters = [...tap.chapters];
  if (plan.kind === 'youtube') {
    if (!tap.request) return { source: plan.source, chapterOffsets: [] };
    const answer = await lookupWithNotice({ ...tap.request, videoId: plan.source.youtubeVideoId }, deps);
    if (answer.shared) return null;
    // Only the notes name it, and the server, still working, has not confirmed it yet: it may be
    // the show's promo (review F14). A failed request opens it as before.
    if (plan.fromNotes && answer.pending && answer.videoId !== plan.source.youtubeVideoId) return 'pending';
    return { source: plan.source, chapterOffsets: chapterOffsetsFor(answer, chapters) };
  }
  const answer = tap.request ? await lookupWithNotice(tap.request, deps) : null;
  const id = answer?.videoId;
  const named = id && !plan.excludedVideoIds?.includes(id) ? id : null;
  const found = named ? youtubeVideoSource(named) : null;
  if (found && answer) return { source: found, chapterOffsets: chapterOffsetsFor(answer, chapters) };
  if (plan.fallbackFromServer && answer && !answer.retryLater) return null;
  return { source: plan.fallback, chapterOffsets: [] };
}

/**
 * Pauses Spruce and opens the video at the mapped second. Checked right before the pause: the
 * claim must still hold. A first launch maps the playhead; Reopen passes its launch's position.
 */
export async function openExternalVideo(
  launch: Omit<PendingExternalLaunch, 'audioPositionSec'> & { audioPositionSec?: number },
  deps: WatchVideoLaunchDeps
): Promise<void> {
  if (!deps.holds()) return;
  const audioPositionSec = launch.audioPositionSec ?? deps.audioPositionSec();
  const url = buildExternalVideoUrl(launch.source, mapAudioToVideoSec({ audioPositionSec, ...launch.timing }));
  if (!url) return;
  deps.pausePlayback();
  deps.remember({ ...launch, audioPositionSec });
  try {
    await deps.openUrl(url);
  } catch {
    deps.remember(null);
    deps.notify('open_failed');
  }
}

/** Runs one Watch Video tap for the episode it was made on. */
export async function runWatchVideoTap(tap: WatchVideoTap, deps: WatchVideoLaunchDeps): Promise<void> {
  const { plan } = tap;
  if (plan.kind === 'none' || !deps.holds()) return;
  if (plan.kind === 'rss_video') {
    await deps.switchRssVideo(tap.episodeId);
    return;
  }
  const target = await resolveLaunchTarget(plan, tap, deps);
  if (plan.kind !== 'open') deps.onLookupSettled?.();
  if (!deps.holds()) return;
  if (!target || target === 'pending') {
    deps.showHud(target === 'pending' ? VIDEO_NOT_READY_NOTICE : NO_VIDEO_NOTICE);
    return;
  }
  const showOffset = await deps.loadShowOffset(tap.podcastId);
  const timing = startVideoLaunchTiming(target.chapterOffsets, showOffset);
  const launch = { episodeId: tap.episodeId, podcastId: tap.podcastId, source: target.source, timing };
  // An 'open' YouTube link belongs to an episode whose feed video already owns the stage.
  if (plan.kind !== 'open' && target.source.kind === 'youtube' && deps.openInline) {
    if (!deps.holds()) return;
    if (await deps.openInline({ ...launch, audioPositionSec: deps.audioPositionSec() })) return;
  }
  await openExternalVideo(launch, deps);
}

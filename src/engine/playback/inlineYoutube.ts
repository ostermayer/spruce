/**
 * YouTube played inline in Spruce's player, apart from React: the session that pauses the
 * podcast, plays the video at the mapped time and hands back to the podcast at the video's mapped
 * time, and the rules for when the player screen covers or hides it. The embed page and its
 * messages are `inlineYoutubePage.ts`. A video YouTube does not let other apps embed opens in
 * YouTube at its time, as Watch Video did before.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { InlinePlayerEvent, YT_STATE } from './inlineYoutubePage';
import { InlineTransport, releaseInlineTransport, takeInlineTransport } from './inlineYoutubeTransport';
import { EpisodeVideoSource, isValidYoutubeVideoId } from './videoSources';
import { mapAudioToVideoSec, mapVideoToAudioSec, VideoLaunchTiming } from './videoTimeMap';

export {
  buildYoutubeEmbedHtml,
  INLINE_PLAYER_ORIGIN,
  INLINE_TIME_REPORT_MS,
  inlineNavigation,
  inlinePlayerCommand,
  parseInlinePlayerMessage,
  YOUTUBE_EMBED_HOST,
  YT_STATE,
} from './inlineYoutubePage';
export type { InlineNavigation, InlinePlayerEvent } from './inlineYoutubePage';
export {
  currentInlineTransport,
  handBackInlineVideo,
  leaveInlineVideo,
  stopInlineVideo,
} from './inlineYoutubeTransport';
export type { InlineTransport } from './inlineYoutubeTransport';

/** An embed that never reports in this long failed to load: the video opens in YouTube instead. */
export const INLINE_LOAD_TIMEOUT_MS = 15_000;
/** A sheet that closes and another that opens at once (More, then its item) never play the video between. */
export const UNCOVER_SETTLE_MS = 400;

/** What one inline launch plays: the episode, its YouTube video and how time maps. */
export interface InlineVideoTarget {
  episodeId: string;
  podcastId: string;
  source: EpisodeVideoSource;
  timing: VideoLaunchTiming;
  /** The podcast second the video starts from. */
  audioPositionSec: number;
}

export type InlinePhase = 'idle' | 'loading' | 'playing' | 'paused';

/**
 * Why the session hands back to the podcast: the listener (Audio Only), the app going to the
 * background, leaving the Video tab or the player, the podcast resumed from elsewhere, the video's
 * end, or the listener following one of YouTube's own links out to YouTube (`handoff`).
 */
export type InlineReturnReason = 'user' | 'background' | 'leave' | 'audio_resumed' | 'ended' | 'handoff';

/**
 * What the player screen lets the inline video do (YouTube's terms: it never plays unseen, and
 * nothing covers it): play while the player is on screen with nothing over it, or in YouTube's
 * own fullscreen (`visible`); pause under a sheet, a dialog, iOS over the app or on a stage too
 * small for it (`covered`); hand back to the podcast when the player is not on screen at all
 * (`hidden`: another screen pushed over it, or the background).
 */
export type InlineVisibility = 'visible' | 'covered' | 'hidden';

export interface InlineVideoSnapshot {
  phase: InlinePhase;
  episodeId: string | null;
  videoId: string | null;
  startVideoSec: number;
  playing: boolean;
  /** YouTube's own fullscreen is on: the video is seen, whatever the player's stage. */
  fullscreen: boolean;
}

export interface InlinePlayerBridge {
  play(): void;
  pause(): void;
  seekTo(videoSec: number): void;
}

export interface InlineVideoDeps {
  pauseAudio(): void;
  /** Seeks the episode's podcast to `audioSec`, and plays it when `play`. */
  returnToAudio(episodeId: string, audioSec: number, play: boolean): Promise<void>;
  /** The player's timer shows this podcast second of the episode while the video plays. */
  showAudioPosition(episodeId: string, audioSec: number): void;
  /** The embed failed: open the video in YouTube at its time, as Watch Video does without inline. */
  openExternally(target: InlineVideoTarget): Promise<void>;
  showHud(message: string): void;
  now(): number;
  /** Runs `fn` after `ms`; returns its cancel. */
  schedule(fn: () => void, ms: number): () => void;
  onChange(snapshot: InlineVideoSnapshot): void;
}

const IDLE: InlineVideoSnapshot = {
  phase: 'idle',
  episodeId: null,
  videoId: null,
  startVideoSec: 0,
  playing: false,
  fullscreen: false,
};

/**
 * One player screen's inline video. `start` pauses the podcast and loads the video at the mapped
 * second; Spruce plays it once the player is ready and on screen. Only the main video's reports
 * (its own video id) move the podcast's place: a loading player and an ad, named or not, never
 * do. The player's own controls drive the video while it plays (`currentInlineTransport`). Back
 * to audio (the listener, leaving the player, the app going to the background, the podcast
 * resumed from elsewhere, the video's end) pauses the video and returns the podcast to the
 * video's mapped time; it plays on when the listener asked, or the video was playing. An embed
 * error, a page that fails or a player that never plays opens the video in YouTube instead.
 */
export function createInlineVideoSession(deps: InlineVideoDeps) {
  let target: InlineVideoTarget | null = null;
  let bridge: InlinePlayerBridge | null = null;
  let phase: InlinePhase = 'idle';
  let startVideoSec = 0;
  /** The main video's last known second, and when it was known; it runs on only while `mainPlaying`. */
  let lastVideoSec = 0;
  let lastAt = 0;
  /** The iframe plays something (an ad too): the player's Play/Pause and a handback read this. */
  let playing = false;
  /** The main video itself plays: only then does its clock run between reports. */
  let mainPlaying = false;
  /** The target main video is visibly playing (not an ad, not covered). */
  let visibleMainPlaying = false;
  /** Synthetic seek position update in flight: must not count as confirmed playback. */
  let seekingAudioPosition = false;
  /** The main video has reported: its second is the episode's place from now on. */
  let started = false;
  /** A seek the listener made before the main video started: the place to hand back to. */
  let seekedBeforeStart = false;
  let ready = false;
  let fullscreen = false;
  let startedAtMs = 0;
  let visibility: InlineVisibility = 'visible';
  /** The video should play once it may (the listener's intent): before it started, or under a cover. */
  let wantsPlay = false;
  let cancelLoadTimeout: (() => void) | null = null;
  let cancelUncover: (() => void) | null = null;

  const snapshot = (): InlineVideoSnapshot =>
    target
      ? {
          phase,
          episodeId: target.episodeId,
          videoId: target.source.youtubeVideoId ?? null,
          startVideoSec,
          playing,
          fullscreen,
        }
      : IDLE;
  const emit = () => deps.onChange(snapshot());
  const videoNowSec = () => lastVideoSec + (mainPlaying ? Math.max(0, deps.now() - lastAt) / 1000 : 0);
  const audioSecAt = (videoSec: number) => mapVideoToAudioSec({ videoPositionSec: videoSec, ...target!.timing });
  /** The podcast's place now: the video's, once the main video reported or the listener moved it. */
  const audioNowSec = (current: InlineVideoTarget) =>
    started || seekedBeforeStart ? audioSecAt(videoNowSec()) : current.audioPositionSec;

  /** Plays the video only while the player shows it; otherwise it plays once it may. */
  function playIfVisible(): void {
    wantsPlay = true;
    if (ready && visibility === 'visible') bridge?.play();
  }

  function seekToAudioMs(positionMs: number): void {
    if (!target) return;
    const videoSec = mapAudioToVideoSec({ audioPositionSec: positionMs / 1000, ...target.timing, leadSec: 0 });
    bridge?.seekTo(videoSec);
    if (!started) seekedBeforeStart = true;
    lastVideoSec = videoSec;
    lastAt = deps.now();
    seekingAudioPosition = true;
    try {
      deps.showAudioPosition(target.episodeId, audioSecAt(videoSec));
    } finally {
      seekingAudioPosition = false;
    }
  }

  const transport: InlineTransport = {
    isPlaying: () => playing,
    isMainPlaying: () => visibleMainPlaying && !seekingAudioPosition,
    togglePlay: () => {
      if (playing || wantsPlay) {
        wantsPlay = false;
        bridge?.pause();
      } else {
        playIfVisible();
      }
    },
    pause: () => {
      wantsPlay = false;
      bridge?.pause();
    },
    seekToAudioMs,
    handBack: (reason) => backToAudio(reason),
    stop: () => abandon(),
    startedAt: () => startedAtMs,
  };

  function end(): InlineVideoTarget | null {
    const ended = target;
    cancelLoadTimeout?.();
    cancelLoadTimeout = null;
    cancelUncover?.();
    cancelUncover = null;
    releaseInlineTransport(transport);
    target = null;
    phase = 'idle';
    playing = false;
    mainPlaying = false;
    visibleMainPlaying = false;
    started = false;
    seekedBeforeStart = false;
    ready = false;
    fullscreen = false;
    wantsPlay = false;
    emit();
    return ended;
  }

  /**
   * The embed failed: the podcast moves to the video's place, paused, and YouTube opens there
   * (where it left, if the video never played).
   */
  async function fail(): Promise<void> {
    if (!target) return;
    const audioPositionSec = audioNowSec(target);
    const failed = end();
    if (!failed) return;
    await deps.returnToAudio(failed.episodeId, audioPositionSec, false);
    await deps.openExternally({ ...failed, audioPositionSec });
  }

  /** Until the main video plays, the load timeout stands; it never fires while the player is covered. */
  function armLoadTimeout(current: InlineVideoTarget): void {
    cancelLoadTimeout?.();
    cancelLoadTimeout = deps.schedule(() => {
      cancelLoadTimeout = null;
      if (target !== current || started) return;
      if (visibility !== 'visible') armLoadTimeout(current);
      else fail().catch(() => {});
    }, INLINE_LOAD_TIMEOUT_MS);
  }

  const isSameVideo = (next: InlineVideoTarget) =>
    target?.episodeId === next.episodeId && target.source.youtubeVideoId === next.source.youtubeVideoId;

  /** Starts the video; false when it cannot (no YouTube video, or the player is not on screen). */
  function start(next: InlineVideoTarget): boolean {
    if (!next.source.youtubeVideoId || !isValidYoutubeVideoId(next.source.youtubeVideoId)) return false;
    if (visibility === 'hidden') return false;
    // The same video again (a second tap): it plays on where it is.
    if (isSameVideo(next)) return true;
    if (target) end();
    deps.pauseAudio();
    startedAtMs = deps.now();
    target = next;
    phase = 'loading';
    startVideoSec = mapAudioToVideoSec({ audioPositionSec: next.audioPositionSec, ...next.timing });
    lastVideoSec = startVideoSec;
    lastAt = deps.now();
    wantsPlay = true;
    takeInlineTransport(transport);
    armLoadTimeout(next);
    deps.showHud('Switched to Video');
    emit();
    return true;
  }

  /**
   * A report of the player's time and state. Only the main video counts (its own id: an ad,
   * named or not, never moves or ends anything). Anything playing while the player is covered
   * pauses at once.
   */
  function onPlayerReport(
    event: { type: 'state' | 'time'; time: number; state: number; vid?: string },
    current: InlineVideoTarget
  ): void {
    const isMain = event.vid === current.source.youtubeVideoId;
    const wasPlaying = playing;
    if (event.state === YT_STATE.PLAYING && visibility !== 'visible') {
      wantsPlay = true;
      bridge?.pause();
    }
    playing = event.state === YT_STATE.PLAYING;
    // Seen and settled: playing needs no more wanting. The listener pausing with YouTube's own
    // control (a change to paused, seen, with no uncover pending) wants nothing; a paused
    // heartbeat while a cover's pause waits to lift keeps the wish (final check, Neon F1).
    const listenerPaused =
      isMain && event.type === 'state' && event.state === YT_STATE.PAUSED && wasPlaying && !cancelUncover;
    if (visibility === 'visible' && (playing || listenerPaused)) wantsPlay = false;
    const nextVisibleMainPlaying =
      isMain && event.state === YT_STATE.PLAYING && visibility === 'visible';
    if (isMain && (playing || event.state === YT_STATE.PAUSED)) {
      if (!started) {
        started = true;
        cancelLoadTimeout?.();
        cancelLoadTimeout = null;
      }
      lastVideoSec = event.time;
      lastAt = deps.now();
      visibleMainPlaying = nextVisibleMainPlaying;
      deps.showAudioPosition(current.episodeId, audioSecAt(event.time));
    } else {
      visibleMainPlaying = nextVisibleMainPlaying;
      if (mainPlaying) {
        // The main video stopped (an ad, buffering): its clock holds where it was.
        lastVideoSec = videoNowSec();
        lastAt = deps.now();
      }
    }
    mainPlaying = isMain && playing;
    // A pre-roll ad playing means the player is up: the load wait starts again after it.
    if (!started && playing && !isMain) armLoadTimeout(current);
    if (playing || event.state === YT_STATE.PAUSED) phase = playing ? 'playing' : 'paused';
    emit();
  }

  /** A message from the embed page (`parseInlinePlayerMessage`). */
  function handle(event: InlinePlayerEvent | null): void {
    const current = target;
    if (!current || !event) return;
    if (event.type === 'error') {
      fail().catch(() => {});
      return;
    }
    if (event.type === 'ready') {
      ready = true;
      if (wantsPlay) playIfVisible();
      return;
    }
    if (event.type === 'fullscreen') {
      fullscreen = event.on;
      emit();
      return;
    }
    if (event.state === YT_STATE.ENDED) {
      // The main video's end hands back, and the podcast plays on from there; an ad's ends nothing.
      if (event.vid !== current.source.youtubeVideoId) return;
      started = true;
      lastVideoSec = event.time;
      mainPlaying = false;
      visibleMainPlaying = false;
      backToAudio('ended').catch(() => {});
      return;
    }
    onPlayerReport(event, current);
  }

  /**
   * The player screen's state (`inlineVisibility`): hidden hands back; covered pauses at once;
   * visible plays on after `UNCOVER_SETTLE_MS`, so a sheet that follows another never lets the
   * video play between them. Kept while no video plays, so a later start honours it.
   */
  function setVisibility(next: InlineVisibility): void {
    visibility = next;
    cancelUncover?.();
    cancelUncover = null;
    if (!target) return;
    if (next === 'hidden') {
      backToAudio('leave').catch(() => {});
      return;
    }
    if (next === 'covered') {
      visibleMainPlaying = false;
      if (playing) {
        wantsPlay = true;
        bridge?.pause();
      }
      return;
    }
    if (wantsPlay && ready) {
      cancelUncover = deps.schedule(() => {
        cancelUncover = null;
        if (target && visibility === 'visible' && wantsPlay) bridge?.play();
      }, UNCOVER_SETTLE_MS);
    }
  }

  /** Pauses the video and returns the podcast to the video's mapped time. */
  async function backToAudio(reason: InlineReturnReason): Promise<void> {
    if (!target) return;
    const { episodeId } = target;
    const wasPlaying = playing || wantsPlay;
    const audioSec = audioNowSec(target);
    bridge?.pause();
    end();
    const play =
      reason === 'user' ||
      reason === 'audio_resumed' ||
      reason === 'ended' ||
      ((reason === 'background' || reason === 'leave') && wasPlaying);
    if (reason === 'user') deps.showHud('Switched to Audio Only');
    await deps.returnToAudio(episodeId, audioSec, play);
  }

  /** Another episode took the player: the video stops and the podcast is left alone. */
  function abandon(): void {
    if (!target) return;
    bridge?.pause();
    end();
  }

  return {
    start,
    handle,
    backToAudio,
    abandon,
    setVisibility,
    /** What the player screen last said (`inlineVisibility`). */
    visibility: () => visibility,
    /** The page could not load (a web view error or a crashed web content process). */
    pageFailed: () => fail(),
    attach: (next: InlinePlayerBridge | null) => {
      bridge = next;
    },
    snapshot,
    /** The podcast second the video is at now. */
    audioPositionSec: () => (target ? audioNowSec(target) : null),
  };
}

export type InlineVideoSession = ReturnType<typeof createInlineVideoSession>;

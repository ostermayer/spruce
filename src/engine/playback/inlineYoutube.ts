/**
 * YouTube played inline in Spruce's player, apart from React: the session that pauses the
 * podcast, plays the video at the mapped time and hands back to the podcast at the video's mapped
 * time, and the rules for when the player screen covers or hides it. The embed page and its
 * messages are `inlineYoutubePage.ts`. A video YouTube does not let other apps embed opens in
 * YouTube at its time, as Watch Video did before.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { InlinePlayerEvent, YT_STATE } from './inlineYoutubePage';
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

/** An embed that never reports in this long failed to load: the video opens in YouTube instead. */
export const INLINE_LOAD_TIMEOUT_MS = 15_000;
/**
 * The main video has started when it first plays this close to the second it was asked to start
 * at; until then the time a loading player or a pre-roll ad reports is no place in the episode.
 */
export const START_MATCH_SEC = 10;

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

export interface InlineVideoSnapshot {
  phase: InlinePhase;
  episodeId: string | null;
  videoId: string | null;
  startVideoSec: number;
  playing: boolean;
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

/** The transport the store hands play, pause and seek to while a video plays inline. */
export interface InlineTransport {
  isPlaying(): boolean;
  togglePlay(): void;
  pause(): void;
  seekToAudioMs(positionMs: number): void;
  /** Back to the podcast, playing, at the video's time. */
  handBack(): void;
}

let activeTransport: InlineTransport | null = null;

/** The inline video's transport while one plays in Spruce's player, else null. */
export function currentInlineTransport(): InlineTransport | null {
  return activeTransport;
}

/**
 * CarPlay's and Siri's Play mean the podcast: a video playing inline hands back to it, playing,
 * at the video's time. False when no video plays inline.
 */
export function handBackInlineVideo(): boolean {
  if (!activeTransport) return false;
  activeTransport.handBack();
  return true;
}

const IDLE: InlineVideoSnapshot = { phase: 'idle', episodeId: null, videoId: null, startVideoSec: 0, playing: false };

/**
 * One player screen's inline video. `start` pauses the podcast and plays the video from the
 * mapped second; the page's reports keep the podcast's timer on the video's mapped time; the
 * player's own controls drive the video while it plays (`currentInlineTransport`). Back to audio
 * (the listener, leaving the player, the app going to the background, the podcast resumed from
 * elsewhere, the video's end) pauses the video and returns the podcast to the video's mapped
 * time; it plays on when the listener asked, or the video was playing as it left the screen.
 * An embed error, a page that fails or never reports opens the video in YouTube instead.
 */
export function createInlineVideoSession(deps: InlineVideoDeps) {
  let target: InlineVideoTarget | null = null;
  let bridge: InlinePlayerBridge | null = null;
  let phase: InlinePhase = 'idle';
  let startVideoSec = 0;
  let lastVideoSec = 0;
  let lastAt = 0;
  let playing = false;
  /** The main video played at its start second: its reports are the episode's place now. */
  let started = false;
  let covered = false;
  /** A cover paused the video: uncovering plays it on, and a handback counts it as playing. */
  let pausedByCover = false;
  let cancelLoadTimeout: (() => void) | null = null;

  const snapshot = (): InlineVideoSnapshot =>
    target
      ? { phase, episodeId: target.episodeId, videoId: target.source.youtubeVideoId ?? null, startVideoSec, playing }
      : IDLE;
  const emit = () => deps.onChange(snapshot());
  const videoNowSec = () => lastVideoSec + (playing ? Math.max(0, deps.now() - lastAt) / 1000 : 0);
  const audioSecAt = (videoSec: number) => mapVideoToAudioSec({ videoPositionSec: videoSec, ...target!.timing });
  /** The podcast's place now: the video's, once the main video started; else where it left. */
  const audioNowSec = (current: InlineVideoTarget) => (started ? audioSecAt(videoNowSec()) : current.audioPositionSec);

  /** The player asked the video to move: it shows there at once, so a second skip counts from it. */
  function seekToAudioMs(positionMs: number): void {
    if (!target) return;
    const videoSec = mapAudioToVideoSec({ audioPositionSec: positionMs / 1000, ...target.timing, leadSec: 0 });
    bridge?.seekTo(videoSec);
    if (!started) startVideoSec = videoSec;
    lastVideoSec = videoSec;
    lastAt = deps.now();
    deps.showAudioPosition(target.episodeId, audioSecAt(videoSec));
  }

  const transport: InlineTransport = {
    isPlaying: () => playing,
    togglePlay: () => (playing ? bridge?.pause() : bridge?.play()),
    pause: () => bridge?.pause(),
    seekToAudioMs,
    handBack: () => void backToAudio('audio_resumed').catch(() => {}),
  };

  function end(): InlineVideoTarget | null {
    const ended = target;
    cancelLoadTimeout?.();
    cancelLoadTimeout = null;
    if (activeTransport === transport) activeTransport = null;
    target = null;
    phase = 'idle';
    playing = false;
    started = false;
    covered = false;
    pausedByCover = false;
    emit();
    return ended;
  }

  /** The embed failed: YouTube opens where the video was (where it left, if it never started). */
  async function fail(): Promise<void> {
    if (!target) return;
    const audioPositionSec = audioNowSec(target);
    const failed = end();
    if (failed) await deps.openExternally({ ...failed, audioPositionSec });
  }

  const isSameVideo = (next: InlineVideoTarget) =>
    target?.episodeId === next.episodeId && target.source.youtubeVideoId === next.source.youtubeVideoId;

  function start(next: InlineVideoTarget): boolean {
    if (!next.source.youtubeVideoId || !isValidYoutubeVideoId(next.source.youtubeVideoId)) return false;
    // The same video again (a second tap): it plays on where it is.
    if (isSameVideo(next)) return true;
    if (target) end();
    deps.pauseAudio();
    target = next;
    phase = 'loading';
    playing = false;
    startVideoSec = mapAudioToVideoSec({ audioPositionSec: next.audioPositionSec, ...next.timing });
    lastVideoSec = startVideoSec;
    lastAt = deps.now();
    activeTransport = transport;
    cancelLoadTimeout = deps.schedule(() => {
      if (target === next && phase === 'loading') fail().catch(() => {});
    }, INLINE_LOAD_TIMEOUT_MS);
    deps.showHud('Switched to Video');
    emit();
    return true;
  }

  /**
   * A report of the player's time and state. Any report means the player is up (a pre-roll ad
   * too), so the load timeout ends. Only the main video's time counts (an ad names another video,
   * or plays far from the start second), and only once it played at its start (`started`).
   */
  function onPlayerReport(event: { time: number; state: number; vid?: string }, current: InlineVideoTarget): void {
    cancelLoadTimeout?.();
    cancelLoadTimeout = null;
    const isMain = !event.vid || event.vid === current.source.youtubeVideoId;
    const playable = event.state === YT_STATE.PLAYING || event.state === YT_STATE.PAUSED;
    if (isMain && playable && !started) started = Math.abs(event.time - startVideoSec) <= START_MATCH_SEC;
    playing = event.state === YT_STATE.PLAYING;
    // A report that still says playing right after the cover's pause is stale: the cover holds.
    if (playing && !covered) pausedByCover = false;
    if (playable) phase = playing ? 'playing' : 'paused';
    if (isMain && playable && started) {
      lastVideoSec = event.time;
      lastAt = deps.now();
      deps.showAudioPosition(current.episodeId, audioSecAt(event.time));
    }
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
    if (event.type === 'ready') return;
    if (event.state === YT_STATE.ENDED) {
      // Only the main video's end, once it played, ends the session: never an ad's.
      if (!started || (event.vid && event.vid !== current.source.youtubeVideoId)) return;
      lastVideoSec = event.time;
      playing = false;
      backToAudio('ended').catch(() => {});
      return;
    }
    onPlayerReport(event, current);
  }

  /** A sheet over the player, or iOS over the app: the video pauses, and plays on after. */
  function setCovered(next: boolean): void {
    if (!target || next === covered) {
      covered = next && Boolean(target);
      return;
    }
    covered = next;
    if (next && playing) {
      pausedByCover = true;
      bridge?.pause();
    } else if (!next && pausedByCover) {
      pausedByCover = false;
      bridge?.play();
    }
  }

  /** Pauses the video and returns the podcast to the video's mapped time. */
  async function backToAudio(reason: InlineReturnReason): Promise<void> {
    if (!target) return;
    const { episodeId } = target;
    const wasPlaying = playing || pausedByCover;
    const audioSec = audioNowSec(target);
    bridge?.pause();
    end();
    const play =
      reason === 'user' || reason === 'audio_resumed' || ((reason === 'background' || reason === 'leave') && wasPlaying);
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
    setCovered,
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

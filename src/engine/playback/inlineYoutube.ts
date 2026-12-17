/**
 * YouTube played inline in Spruce's player, apart from React: the embed page (YouTube's own
 * IFrame Player API on youtube-nocookie.com, its branding, controls and ads untouched), the
 * messages that page sends, and the session that pauses the podcast, plays the video at the
 * mapped time and hands back to the podcast at the video's mapped time. A video YouTube does not
 * let other apps embed opens in YouTube at its time, as Watch Video did before.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { EpisodeVideoSource, isValidYoutubeVideoId } from './videoSources';
import { mapAudioToVideoSec, mapVideoToAudioSec, VideoLaunchTiming } from './videoTimeMap';

/**
 * The page's origin: YouTube's embed terms require the embedding app to identify itself in the
 * HTTP Referer, which a page loaded with this base URL sends (and the `origin` player setting
 * names). Nothing is loaded from it.
 */
export const INLINE_PLAYER_ORIGIN = 'https://spruceapp.fm';
export const YOUTUBE_EMBED_HOST = 'https://www.youtube-nocookie.com';
const YOUTUBE_IFRAME_API = 'https://www.youtube.com/iframe_api';
/** How often the page reports the video's time while it plays. */
export const INLINE_TIME_REPORT_MS = 500;
/** An embed that never reports in this long failed to load: the video opens in YouTube instead. */
export const INLINE_LOAD_TIMEOUT_MS = 15_000;

/** YouTube's player states (`YT.PlayerState`). */
export const YT_STATE = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } as const;

/**
 * Builds the embed page for `videoId` starting at `startSec`. Only YouTube's player is on it:
 * no overlay, no hidden controls, no autoplay muting. `playsinline` keeps it in Spruce's video
 * area; fullscreen and rotation stay YouTube's own controls.
 */
export function buildYoutubeEmbedHtml(input: { videoId: string; startSec: number }): string {
  if (!isValidYoutubeVideoId(input.videoId)) throw new Error('Invalid YouTube video id.');
  const startSec = Number.isFinite(input.startSec) ? Math.max(0, Math.floor(input.startSec)) : 0;
  const config = JSON.stringify({
    videoId: input.videoId,
    host: YOUTUBE_EMBED_HOST,
    playerVars: { playsinline: 1, autoplay: 1, start: startSec, rel: 0, origin: INLINE_PLAYER_ORIGIN },
  });
  return `<!DOCTYPE html>
<html><head>
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<style>html,body{margin:0;padding:0;height:100%;background:#000;overflow:hidden}#player{position:absolute;inset:0;width:100%;height:100%}</style>
</head><body>
<div id="player"></div>
<script>
(function () {
  var config = ${config};
  var player = null;
  function send(message) {
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(message));
  }
  function report(type) {
    if (!player || !player.getCurrentTime) return;
    send({ type: type, time: player.getCurrentTime(), state: player.getPlayerState() });
  }
  window.spruceCommand = function (name, arg) {
    if (!player) return;
    if (name === 'play') player.playVideo();
    if (name === 'pause') { player.pauseVideo(); report('state'); }
    if (name === 'seek') player.seekTo(arg, true);
  };
  window.onYouTubeIframeAPIReady = function () {
    player = new YT.Player('player', {
      width: '100%', height: '100%', videoId: config.videoId, host: config.host, playerVars: config.playerVars,
      events: {
        onReady: function () { send({ type: 'ready' }); player.playVideo(); },
        onStateChange: function () { report('state'); },
        onError: function (event) { send({ type: 'error', code: event.data }); }
      }
    });
  };
  setInterval(function () { report('time'); }, ${INLINE_TIME_REPORT_MS});
  var api = document.createElement('script');
  api.src = '${YOUTUBE_IFRAME_API}';
  api.onerror = function () { send({ type: 'error', code: 0 }); };
  document.head.appendChild(api);
})();
</script>
</body></html>`;
}

/** The script that runs one player command on the embed page. */
export function inlinePlayerCommand(name: 'play' | 'pause' | 'seek', arg?: number): string {
  const value = name === 'seek' && Number.isFinite(arg) ? Math.max(0, arg as number) : 0;
  return `window.spruceCommand && window.spruceCommand(${JSON.stringify(name)}, ${value}); true;`;
}

export type InlinePlayerEvent =
  | { type: 'ready' }
  | { type: 'state' | 'time'; time: number; state: number }
  | { type: 'error'; code: number };

/** One message from the embed page, checked; anything else is null. */
export function parseInlinePlayerMessage(raw: unknown): InlinePlayerEvent | null {
  if (typeof raw !== 'string' || raw.length > 512) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const msg = data as Record<string, unknown>;
  if (msg.type === 'ready') return { type: 'ready' };
  if (msg.type === 'error') return { type: 'error', code: Number.isFinite(msg.code) ? Number(msg.code) : 0 };
  if ((msg.type === 'state' || msg.type === 'time') && Number.isFinite(msg.time) && Number.isFinite(msg.state)) {
    return { type: msg.type, time: Math.max(0, Number(msg.time)), state: Number(msg.state) };
  }
  return null;
}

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
}

let activeTransport: InlineTransport | null = null;

/** The inline video's transport while one plays in Spruce's player, else null. */
export function currentInlineTransport(): InlineTransport | null {
  return activeTransport;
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
  let cancelLoadTimeout: (() => void) | null = null;

  const snapshot = (): InlineVideoSnapshot =>
    target
      ? { phase, episodeId: target.episodeId, videoId: target.source.youtubeVideoId ?? null, startVideoSec, playing }
      : IDLE;
  const emit = () => deps.onChange(snapshot());
  const videoNowSec = () => lastVideoSec + (playing ? Math.max(0, deps.now() - lastAt) / 1000 : 0);
  const audioSecAt = (videoSec: number) => mapVideoToAudioSec({ videoPositionSec: videoSec, ...target!.timing });

  const transport: InlineTransport = {
    isPlaying: () => playing,
    togglePlay: () => (playing ? bridge?.pause() : bridge?.play()),
    pause: () => bridge?.pause(),
    seekToAudioMs: (positionMs) => {
      if (!target) return;
      const videoSec = mapAudioToVideoSec({ audioPositionSec: positionMs / 1000, ...target.timing, leadSec: 0 });
      bridge?.seekTo(videoSec);
    },
  };

  function end(): InlineVideoTarget | null {
    const ended = target;
    cancelLoadTimeout?.();
    cancelLoadTimeout = null;
    if (activeTransport === transport) activeTransport = null;
    target = null;
    phase = 'idle';
    playing = false;
    emit();
    return ended;
  }

  async function fail(): Promise<void> {
    const failed = end();
    if (failed) await deps.openExternally(failed);
  }

  function start(next: InlineVideoTarget): boolean {
    if (!next.source.youtubeVideoId || !isValidYoutubeVideoId(next.source.youtubeVideoId)) return false;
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

  function onPlayerReport(time: number, state: number): void {
    lastVideoSec = time;
    lastAt = deps.now();
    playing = state === YT_STATE.PLAYING;
    if (playing || state === YT_STATE.PAUSED) {
      cancelLoadTimeout?.();
      cancelLoadTimeout = null;
      phase = playing ? 'playing' : 'paused';
      deps.showAudioPosition(target!.episodeId, audioSecAt(time));
    }
    emit();
  }

  /** A message from the embed page (`parseInlinePlayerMessage`). */
  function handle(event: InlinePlayerEvent | null): void {
    if (!target || !event) return;
    if (event.type === 'error') {
      fail().catch(() => {});
      return;
    }
    if (event.type === 'ready') return;
    if (event.state === YT_STATE.ENDED) {
      lastVideoSec = event.time;
      backToAudio('ended').catch(() => {});
      return;
    }
    onPlayerReport(event.time, event.state);
  }

  /** Pauses the video and returns the podcast to the video's mapped time. */
  async function backToAudio(reason: InlineReturnReason): Promise<void> {
    if (!target) return;
    const { episodeId } = target;
    const wasPlaying = playing;
    const audioSec = audioSecAt(videoNowSec());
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
    /** The page could not load (a web view error or a crashed web content process). */
    pageFailed: () => fail(),
    attach: (next: InlinePlayerBridge | null) => {
      bridge = next;
    },
    snapshot,
    /** The podcast second the video is at now. */
    audioPositionSec: () => (target ? audioSecAt(videoNowSec()) : null),
  };
}

export type InlineVideoSession = ReturnType<typeof createInlineVideoSession>;

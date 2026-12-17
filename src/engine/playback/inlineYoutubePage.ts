/**
 * The page that plays YouTube inline in Spruce's player: YouTube's own IFrame Player API on
 * youtube-nocookie.com, its branding, controls and ads untouched; the messages the page sends;
 * the commands Spruce sends it; and what the web view does with each address it is asked to load.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { isValidYoutubeVideoId } from './videoSources';

/**
 * The page's origin: YouTube's Required Minimum Functionality asks an app's web view to send an
 * HTTP Referer whose host is the app ID registered with the stores, over HTTPS; a page loaded
 * with this base URL sends it (and the `origin` player setting names it). Nothing is loaded from
 * it. Both stores register Spruce as `com.spruceapp.player` (app.json).
 */
export const INLINE_PLAYER_ORIGIN = 'https://com.spruceapp.player';
export const YOUTUBE_EMBED_HOST = 'https://www.youtube-nocookie.com';
const YOUTUBE_IFRAME_API = 'https://www.youtube.com/iframe_api';
/** How often the page reports the video's time while it plays. */
export const INLINE_TIME_REPORT_MS = 500;
const MAX_MESSAGE_CHARS = 512;
const NONCE_RE = /^[a-z0-9]{16,40}$/;
const ABOUT_BLANK = 'about:blank';

/** YouTube's player states (`YT.PlayerState`). */
export const YT_STATE = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } as const;

/** A per-page secret every message carries: a frame YouTube loads (an ad) cannot read it. */
export function makeInlineNonce(random: () => number = Math.random): string {
  const part = () => Math.floor(random() * 2 ** 52).toString(36).padStart(10, '0');
  return `${part()}${part()}`.slice(0, 20);
}

/**
 * Builds the embed page for `videoId` starting at `startSec`. Only YouTube's player is on it:
 * no overlay, no hidden controls, no muting. It never starts itself: Spruce sends Play once the
 * player is ready and on screen (`ready`). A seek sent before then waits for the player.
 * `playsinline` keeps it in Spruce's video area; fullscreen stays YouTube's own control. Each
 * report names the video playing (`vid`), so an ad's time never reads as the episode video's,
 * and carries the page's `nonce`, so a message from any other frame is ignored.
 */
export function buildYoutubeEmbedHtml(input: { videoId: string; startSec: number; nonce: string }): string {
  if (!isValidYoutubeVideoId(input.videoId)) throw new Error('Invalid YouTube video id.');
  if (!NONCE_RE.test(input.nonce)) throw new Error('Invalid page nonce.');
  const startSec = Number.isFinite(input.startSec) ? Math.max(0, Math.floor(input.startSec)) : 0;
  const config = JSON.stringify({
    videoId: input.videoId,
    host: YOUTUBE_EMBED_HOST,
    nonce: input.nonce,
    playerVars: { playsinline: 1, start: startSec, rel: 0, origin: INLINE_PLAYER_ORIGIN },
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
  var ready = false;
  var pendingSeek = null;
  function send(message) {
    message.n = config.nonce;
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(message));
  }
  function report(type) {
    if (!ready || !player.getCurrentTime) return;
    var data = player.getVideoData ? player.getVideoData() : null;
    send({ type: type, time: player.getCurrentTime(), state: player.getPlayerState(), vid: (data && data.video_id) || '' });
  }
  window.spruceCommand = function (name, arg) {
    if (name === 'seek' && !ready) { pendingSeek = arg; return; }
    if (!ready) return;
    if (name === 'play') player.playVideo();
    if (name === 'pause') { player.pauseVideo(); report('state'); }
    if (name === 'seek') player.seekTo(arg, true);
  };
  function onFullscreen() {
    send({ type: 'fullscreen', on: Boolean(document.fullscreenElement || document.webkitFullscreenElement) });
  }
  document.addEventListener('fullscreenchange', onFullscreen);
  document.addEventListener('webkitfullscreenchange', onFullscreen);
  window.onYouTubeIframeAPIReady = function () {
    player = new YT.Player('player', {
      width: '100%', height: '100%', videoId: config.videoId, host: config.host, playerVars: config.playerVars,
      events: {
        onReady: function () {
          ready = true;
          if (pendingSeek !== null) { player.seekTo(pendingSeek, true); pendingSeek = null; }
          send({ type: 'ready' });
        },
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
  /** `vid`: the video the player plays now (an ad's id during an ad); '' when the page cannot tell. */
  | { type: 'state' | 'time'; time: number; state: number; vid?: string }
  | { type: 'error'; code: number }
  /** YouTube's own fullscreen began or ended (Android's web view reports it to the page). */
  | { type: 'fullscreen'; on: boolean };

/** One message from this page (its `nonce`), checked; anything else is null. */
export function parseInlinePlayerMessage(raw: unknown, nonce: string): InlinePlayerEvent | null {
  if (typeof raw !== 'string' || raw.length > MAX_MESSAGE_CHARS) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const msg = data as Record<string, unknown>;
  if (!nonce || msg.n !== nonce) return null;
  if (msg.type === 'ready') return { type: 'ready' };
  if (msg.type === 'error') return { type: 'error', code: Number.isFinite(msg.code) ? Number(msg.code) : 0 };
  if (msg.type === 'fullscreen') return { type: 'fullscreen', on: msg.on === true };
  if ((msg.type === 'state' || msg.type === 'time') && Number.isFinite(msg.time) && Number.isFinite(msg.state)) {
    const vid = typeof msg.vid === 'string' && isValidYoutubeVideoId(msg.vid) ? msg.vid : '';
    return { type: msg.type, time: Math.max(0, Number(msg.time)), state: Number(msg.state), vid };
  }
  return null;
}

/**
 * Frames YouTube's player loads from Google's hosts (the player, its ads, consent). Android's
 * web view never says whether a load is a frame, so there these load in place, and any other
 * address it is asked to load (a frame's redirect, most likely) loads nowhere: only a window
 * the listener opens (`onOpenWindow`: YouTube's logo, "Watch on YouTube") opens outside.
 */
const EMBED_FRAME_DOMAINS = [
  '2mdn.net',
  'doubleclick.net',
  'googleapis.com',
  'googlesyndication.com',
  'googlevideo.com',
  'gstatic.com',
  'ytimg.com',
];
const EMBED_FRAME_HOSTS = new Set(['consent.youtube.com', 'consent.google.com', 'www.google.com']);
const YOUTUBE_PLAYER_HOSTS = new Set(['www.youtube-nocookie.com', 'youtube-nocookie.com', 'www.youtube.com', 'youtube.com', 'm.youtube.com']);

const onDomain = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

function isEmbedFrame(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  if (YOUTUBE_PLAYER_HOSTS.has(host)) return parsed.pathname.startsWith('/embed/');
  return EMBED_FRAME_HOSTS.has(host) || EMBED_FRAME_DOMAINS.some((domain) => onDomain(host, domain));
}

/** The embed page itself: its base URL, exactly (never `spruceapp.fm.example`). */
function isEmbedPage(url: string): boolean {
  return url === ABOUT_BLANK || url === INLINE_PLAYER_ORIGIN || url.startsWith(`${INLINE_PLAYER_ORIGIN}/`);
}

export type InlineNavigation = 'load' | 'open_outside' | 'block';

/**
 * What the web view does with an address: the embed page and YouTube's frames load in place; a
 * web page the listener opens (YouTube's logo, "Watch on YouTube", an ad; `newWindow`, or a
 * top-frame load on iOS) opens outside Spruce, with the podcast at the video's time; any other
 * scheme (an app link, `intent:`, Spruce's own) opens nowhere. `isTopFrame` is iOS's; Android
 * leaves it undefined, and there an unknown address loads nowhere rather than leave the app.
 */
export function inlineNavigation(request: { url: string; isTopFrame?: boolean; newWindow?: boolean }): InlineNavigation {
  if (!request.newWindow && isEmbedPage(request.url)) return 'load';
  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    return 'block';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return 'block';
  if (request.newWindow) return 'open_outside';
  if (request.isTopFrame === false) return 'load';
  if (request.isTopFrame === undefined) return isEmbedFrame(parsed) ? 'load' : 'block';
  return 'open_outside';
}

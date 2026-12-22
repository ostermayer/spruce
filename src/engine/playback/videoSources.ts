/**
 * Pure episode video source discovery and URL validation for Watch Video.
 * Supports RSS `podcast:alternateEnclosure` video streams, `podcast:contentLink`,
 * and memoized extraction of YouTube & Spotify episode links from show notes.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { Episode, EpisodeContentLink } from '../../models/types';
import { stableId } from '../utils/formatters';

export type VideoSourceKind = 'rss_video' | 'youtube' | 'spotify';

export interface EpisodeVideoSource {
  kind: VideoSourceKind;
  url: string;
  youtubeVideoId?: string;
  spotifyEpisodeId?: string;
  mimeType?: string;
  label?: string;
}

export type EpisodeVideoSourceInput = Pick<Episode, 'mediaType'> &
  Partial<
    Pick<
      Episode,
      | 'mediaUrl'
      | 'alternateMediaUrl'
      | 'alternateMediaType'
      | 'alternateMimeType'
      | 'contentLinks'
      | 'link'
      | 'descriptionHtml'
      | 'description'
    >
  >;

export const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const SPOTIFY_EPISODE_ID_RE = /^[A-Za-z0-9]{22}$/;

const YOUTUBE_MAIN_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
]);
const YOUTUBE_SHORT_HOSTS = new Set(['youtu.be', 'www.youtu.be']);
/** Privacy-enhanced embeds: only `/embed/<id>` names a video there, as the server reads them. */
const YOUTUBE_NOCOOKIE_HOSTS = new Set(['youtube-nocookie.com', 'www.youtube-nocookie.com']);
/** Path words after `/embed/` that name a playlist or a channel's live stream, never one video. */
const YOUTUBE_RESERVED_PATH_WORDS = new Set(['videoseries', 'live_stream', 'playlist']);
/** Sites whose addresses are pages that show a video, never a media file a player can load. */
const WATCH_PAGE_DOMAINS = ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'spotify.com'];
const SPOTIFY_OPEN_HOST = 'open.spotify.com';
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const HREF_ATTR_RE = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
/** A YouTube or Spotify address written without its scheme (`//open.spotify.com/embed/…`). */
const SCHEME_RELATIVE_VIDEO_RE =
  /(?<![:\w/])\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be|youtube-nocookie\.com|open\.spotify\.com)\/[^\s<>"'`)\]}]+/gi;
/** A Spotify app link to an episode (`spotify:episode:<id>`). */
const SPOTIFY_EPISODE_URI_RE = /\bspotify:episode:([A-Za-z0-9]{22})\b/g;
const PLAIN_URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]}]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;
const MAX_SHOW_NOTES_SCAN_CHARS = 65_536;
const MAX_MEMO_ENTRIES = 32;

interface ShowNotesMemoEntry {
  html: string;
  plain: string;
  sources: EpisodeVideoSource[];
}

const showNotesMemo = new Map<string, ShowNotesMemoEntry>();

export function isValidYoutubeVideoId(id: string | undefined | null): id is string {
  return typeof id === 'string' && YOUTUBE_VIDEO_ID_RE.test(id);
}

export function isValidSpotifyEpisodeId(id: string | undefined | null): id is string {
  return typeof id === 'string' && SPOTIFY_EPISODE_ID_RE.test(id);
}

const ESCAPED_AMPERSAND_RE = /&(?:amp|#0*38|#x0*26);/gi;

/** A URL's path words, percent escapes decoded (`youtu.be/<id>` written with `%51`). */
function pathSegments(parsed: URL): string[] {
  return parsed.pathname
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
}

function parseSafeWebUrl(raw: string): URL | null {
  if (!raw || CONTROL_CHAR_RE.test(raw)) return null;
  // An ampersand escaped as `&amp;`, `&#038;` or `&#x26;` (WordPress writes `&#038;`).
  const cleaned = raw.trim().replace(ESCAPED_AMPERSAND_RE, '&').replace(TRAILING_PUNCT_RE, '');
  if (!cleaned || !/^https?:\/\//i.test(cleaned)) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Extracts and strictly validates an 11-char YouTube video ID from official YouTube URLs:
 * `youtube.com/watch?v=`, `youtu.be/`, `youtube.com/live/`, `m.youtube.com`, `music.youtube.com`,
 * and `youtube-nocookie.com/embed/` (notes-server `extractYoutubeVideoId` reads the same).
 * Intentionally ignores `/shorts/` promo clips and channel/playlist links without a video ID.
 */
export function extractYoutubeVideoId(rawUrl: string): string | null {
  const parsed = parseSafeWebUrl(rawUrl);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  const segments = pathSegments(parsed);

  if (YOUTUBE_SHORT_HOSTS.has(host)) {
    const id = segments[0] ?? '';
    return isValidYoutubeVideoId(id) ? id : null;
  }
  if (YOUTUBE_NOCOOKIE_HOSTS.has(host)) {
    return segments[0] === 'embed' ? pathVideoId(segments[1]) : null;
  }
  if (!YOUTUBE_MAIN_HOSTS.has(host)) return null;

  if (segments[0] === 'watch') {
    const id = parsed.searchParams.get('v') ?? '';
    return isValidYoutubeVideoId(id) ? id : null;
  }
  if (segments[0] === 'live' || segments[0] === 'embed') return pathVideoId(segments[1]);
  return null;
}

/** The video id in an `/embed/<id>` or `/live/<id>` path; `videoseries` and the like are none. */
function pathVideoId(segment: string | undefined): string | null {
  const id = segment ?? '';
  return isValidYoutubeVideoId(id) && !YOUTUBE_RESERVED_PATH_WORDS.has(id.toLowerCase()) ? id : null;
}

/** True when an address is a YouTube or Spotify page: it opens in their app, not in Spruce's player. */
export function isVideoWatchPageUrl(rawUrl: string): boolean {
  const parsed = parseSafeWebUrl(rawUrl);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  return WATCH_PAGE_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * True when a YouTube address carries a playlist (`list=`): it names the show's playlist, such
 * as a landing page every entry repeats, not this episode's video. A `/playlist` page names no
 * video id at all (`extractYoutubeVideoId`).
 */
export function isYoutubePlaylistUrl(rawUrl: string): boolean {
  const parsed = parseSafeWebUrl(rawUrl);
  return Boolean(parsed && isYoutubeHost(parsed.hostname.toLowerCase()) && parsed.searchParams.get('list'));
}

function isYoutubeHost(host: string): boolean {
  return YOUTUBE_MAIN_HOSTS.has(host) || YOUTUBE_SHORT_HOSTS.has(host) || YOUTUBE_NOCOOKIE_HOSTS.has(host);
}

/**
 * An alternate page or item link declares the episode's video only when it names one video, not
 * a playlist. Content links and show notes are read as they are.
 */
function declaredEpisodeVideo(rawUrl: string): EpisodeVideoSource | null {
  return isYoutubePlaylistUrl(rawUrl) ? null : classifyExternalVideoUrl(rawUrl);
}

/** True when the episode's alternate is a media file Spruce's player can switch to. */
export function hasNativeAlternateMedia(episode: Pick<Episode, 'alternateMediaUrl'>): boolean {
  const url = episode.alternateMediaUrl?.trim() ?? '';
  return Boolean(parseSafeWebUrl(url)) && !isVideoWatchPageUrl(url);
}

/**
 * Extracts and strictly validates a 22-char Spotify episode ID from `open.spotify.com/episode/<id>`
 * (also `/intl-xx/episode/` and the player's `/embed/episode/`, as the server reads them).
 */
export function extractSpotifyEpisodeId(rawUrl: string): string | null {
  const parsed = parseSafeWebUrl(rawUrl);
  if (!parsed || parsed.hostname.toLowerCase() !== SPOTIFY_OPEN_HOST) return null;
  const segments = pathSegments(parsed);
  let idx = segments[0]?.startsWith('intl-') ? 1 : 0;
  if (segments[idx] === 'embed') idx += 1;
  if (segments[idx] !== 'episode') return null;
  const id = segments[idx + 1] ?? '';
  return isValidSpotifyEpisodeId(id) ? id : null;
}

function classifyExternalVideoUrl(rawUrl: string, label?: string): EpisodeVideoSource | null {
  const ytId = extractYoutubeVideoId(rawUrl);
  if (ytId) {
    return { kind: 'youtube', url: `https://youtu.be/${ytId}`, youtubeVideoId: ytId, label };
  }
  const spId = extractSpotifyEpisodeId(rawUrl);
  if (spId) {
    return {
      kind: 'spotify',
      url: `https://open.spotify.com/episode/${spId}`,
      spotifyEpisodeId: spId,
      label,
    };
  }
  return null;
}

/**
 * Every link in the text, in the order a reader meets it: an HTML link and a plain-text address
 * count alike, so a later "previous episode" link never outranks the episode's own video.
 */
function collectRawUrls(text: string): string[] {
  const found: { at: number; url: string }[] = [];
  const bounded = text.slice(0, MAX_SHOW_NOTES_SCAN_CHARS);
  let m: RegExpExecArray | null;
  HREF_ATTR_RE.lastIndex = 0;
  while ((m = HREF_ATTR_RE.exec(bounded)) !== null) {
    const candidate = m[1] || m[2];
    if (candidate) found.push({ at: m.index, url: candidate });
  }
  PLAIN_URL_RE.lastIndex = 0;
  while ((m = PLAIN_URL_RE.exec(bounded)) !== null) {
    found.push({ at: m.index, url: m[0] });
  }
  // The server reads these forms too (notes-server `findYoutubeVideoIds`, Spotify ids).
  SCHEME_RELATIVE_VIDEO_RE.lastIndex = 0;
  while ((m = SCHEME_RELATIVE_VIDEO_RE.exec(bounded)) !== null) {
    found.push({ at: m.index, url: `https:${m[0]}` });
  }
  SPOTIFY_EPISODE_URI_RE.lastIndex = 0;
  while ((m = SPOTIFY_EPISODE_URI_RE.exec(bounded)) !== null) {
    found.push({ at: m.index, url: `https://open.spotify.com/episode/${m[1]}` });
  }
  // A stable sort: an href's own address (found again as plain text) keeps its place.
  return found.sort((a, b) => a.at - b.at).map((entry) => entry.url);
}

/** A source's identity: one YouTube video (`yt:`), one Spotify episode (`sp:`) or one stream. */
export function videoSourceKey(src: EpisodeVideoSource): string {
  if (src.kind === 'youtube') return `yt:${src.youtubeVideoId}`;
  if (src.kind === 'spotify') return `sp:${src.spotifyEpisodeId}`;
  return `rss:${src.url}`;
}

function dedupeSources(sources: readonly EpisodeVideoSource[]): EpisodeVideoSource[] {
  const seen = new Set<string>();
  const out: EpisodeVideoSource[] = [];
  for (const src of sources) {
    const key = videoSourceKey(src);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(src);
  }
  return out;
}

/** Memoized show-notes scanner returning YouTube sources first, then Spotify episode sources. */
export function extractVideoLinksFromShowNotes(
  descriptionHtml?: string,
  description?: string
): EpisodeVideoSource[] {
  const html = descriptionHtml ?? '';
  const plain = description ?? '';
  if (!html && !plain) return [];
  // Keyed by a hash of the whole text, and a hit counts only for the same text: templated
  // notes that differ only in the middle (each episode's own video) never share links.
  const memoKey = stableId('notes', `${html}\u0000${plain}`);
  const cached = showNotesMemo.get(memoKey);
  if (cached && cached.html === html && cached.plain === plain) return cached.sources;

  const rawUrls = [...collectRawUrls(html), ...collectRawUrls(plain)];
  const yt: EpisodeVideoSource[] = [];
  const sp: EpisodeVideoSource[] = [];
  for (const url of rawUrls) {
    const src = classifyExternalVideoUrl(url);
    if (src?.kind === 'youtube') yt.push(src);
    else if (src?.kind === 'spotify') sp.push(src);
  }
  const result = dedupeSources([...yt, ...sp]);
  if (showNotesMemo.size >= MAX_MEMO_ENTRIES) {
    const oldest = showNotesMemo.keys().next().value;
    if (oldest !== undefined) showNotesMemo.delete(oldest);
  }
  showNotesMemo.set(memoKey, { html, plain, sources: result });
  return result;
}

/** A link whose id is percent-encoded still names its video: such text skips the quick test. */
const ESCAPED_VIDEO_LINK_RE = /(?:youtu|spotify)[^\s"'<>]*%[0-9a-f]{2}/i;

const mayName = (text: string, id: string): boolean => text.includes(id) || ESCAPED_VIDEO_LINK_RE.test(text);

/** The id a source key names (`yt:<id>` or `sp:<id>`). */
const keyId = (key: string): string => key.slice(key.indexOf(':') + 1);

/** Per-episode WeakMap cache so scanning 500+ sibling episodes never thrashes the 32-entry LRU. */
const episodeShowNotesCache = new WeakMap<
  EpisodeVideoSourceInput,
  { html: string; plain: string; sources: EpisodeVideoSource[] }
>();

function extractVideoLinksForEpisode(episode: EpisodeVideoSourceInput): EpisodeVideoSource[] {
  const html = episode.descriptionHtml ?? '';
  const plain = episode.description ?? '';
  if (!html && !plain) return [];
  const cached = episodeShowNotesCache.get(episode);
  if (cached && cached.html === html && cached.plain === plain) {
    return cached.sources;
  }
  const sources = extractVideoLinksFromShowNotes(html, plain);
  episodeShowNotesCache.set(episode, { html, plain, sources });
  return sources;
}

/** Whether the episode's show notes link the source `key` names (its id alone is no link). */
function notesNameSource(episode: EpisodeVideoSourceInput, key: string): boolean {
  const html = episode.descriptionHtml ?? '';
  const plain = episode.description ?? '';
  const id = keyId(key);
  if (!mayName(html, id) && !mayName(plain, id)) return false;
  return extractVideoLinksForEpisode(episode).some((source) => videoSourceKey(source) === key);
}

/** Counts per sibling list: the player asks again on each render, never reading the notes twice. */
const siblingCounts = new WeakMap<readonly EpisodeVideoSourceInput[], Map<string, number>>();

/** How many of `siblings` link the source `key` in their notes, counted up to two. */
function siblingsNaming(siblings: readonly EpisodeVideoSourceInput[], key: string): number {
  let counts = siblingCounts.get(siblings);
  if (!counts) {
    counts = new Map();
    siblingCounts.set(siblings, counts);
  }
  const known = counts.get(key);
  if (known !== undefined) return known;
  let count = 0;
  for (const other of siblings) {
    if (notesNameSource(other, key) && ++count >= 2) break;
  }
  counts.set(key, count);
  return count;
}

/**
 * The videos and Spotify episodes (source keys) the episode's show notes name that another
 * episode of the feed (`siblings`) names in its notes too: the show's music video, trailer or
 * promo, no one episode's video (Dan, 2026-12-16). The server drops them the same way within
 * the items it reads.
 */
export function showNotesVideosSharedInFeed(
  episode: EpisodeVideoSourceInput,
  siblings: readonly EpisodeVideoSourceInput[]
): Set<string> {
  const shared = new Set<string>();
  const sources = extractVideoLinksForEpisode(episode);
  if (sources.length === 0 || siblings.length === 0) return shared;
  for (const source of sources) {
    const key = videoSourceKey(source);
    if (source.kind !== 'rss_video' && siblingsNaming(siblings, key) > 0) shared.add(key);
  }
  return shared;
}


function extractFromContentLinks(links?: readonly EpisodeContentLink[]): EpisodeVideoSource[] {
  if (!Array.isArray(links) || links.length === 0) return [];
  const yt: EpisodeVideoSource[] = [];
  const sp: EpisodeVideoSource[] = [];
  for (const item of links) {
    const src = classifyExternalVideoUrl(item.href, item.label);
    if (src?.kind === 'youtube') yt.push(src);
    else if (src?.kind === 'spotify') sp.push(src);
  }
  return [...yt, ...sp];
}

/**
 * The feed's own video for the episode: its alternate video stream, or, for a video episode
 * with an audio variant, its own stream (the way back from Audio Only).
 */
function feedVideoSource(episode: EpisodeVideoSourceInput): EpisodeVideoSource | null {
  if (episode.mediaType === 'video') {
    const ownUrl = episode.mediaUrl?.trim() ?? '';
    const switchable = episode.alternateMediaType === 'audio' && hasNativeAlternateMedia(episode);
    return switchable && parseSafeWebUrl(ownUrl) && !isVideoWatchPageUrl(ownUrl)
      ? { kind: 'rss_video', url: ownUrl }
      : null;
  }
  const altUrl = episode.alternateMediaUrl?.trim() ?? '';
  if (episode.alternateMediaType !== 'video' || !hasNativeAlternateMedia(episode)) return null;
  return { kind: 'rss_video', url: altUrl, mimeType: episode.alternateMimeType };
}

/**
 * A YouTube or Spotify page an older parse kept as the alternate: that site's video, never a
 * stream. Today's parse puts it in the content links, and a refresh keeps the old alternate,
 * so it ranks below them: a video the publisher has since corrected never wins.
 */
function legacyAlternateSource(episode: EpisodeVideoSourceInput): EpisodeVideoSource | null {
  const altUrl = episode.alternateMediaUrl?.trim() ?? '';
  if (episode.mediaType === 'video' || episode.alternateMediaType !== 'video') return null;
  return isVideoWatchPageUrl(altUrl) ? declaredEpisodeVideo(altUrl) : null;
}

/**
 * Finds all video sources for an episode in the server's order (notes-server
 * `readItemVideoIds`), after the feed's own stream:
 * 1. The feed's own video stream (`feedVideoSource`)
 * 2. YouTube / Spotify pages given as `podcast:alternateEnclosure` sources (`alternate` links)
 * 3. The item's own `<link>`, when it is a YouTube or Spotify page: the episode names its video
 *    (2, 3 and 5 only when they name one video, never a playlist: `isYoutubePlaylistUrl`)
 * 4. `podcast:contentLink` YouTube / Spotify links (and pages other media sources named)
 * 5. A watch-page alternate a 1.0.3 parse stored (`legacyAlternateSource`)
 * 6. Show notes YouTube / Spotify links, which may name other episodes; never a video or
 *    Spotify episode the feed's other episodes name in their notes too (`sharedNotesSources`)
 */
export function findEpisodeVideoSources(
  episode: EpisodeVideoSourceInput,
  options: { sharedNotesSources?: ReadonlySet<string> } = {}
): EpisodeVideoSource[] {
  const out = declaredVideoSources(episode);
  const shared = options.sharedNotesSources;
  const notes = extractVideoLinksForEpisode(episode);
  out.push(...notes.filter((source) => !shared?.has(videoSourceKey(source))));
  return dedupeSources(out);
}

/**
 * The sources the feed declares for the episode (1-5 of `findEpisodeVideoSources`): its own
 * stream, alternates, item link, content links, a 1.0.3 alternate. Not show notes, which may
 * name other episodes.
 */
export function declaredVideoSources(episode: EpisodeVideoSourceInput): EpisodeVideoSource[] {
  const out: EpisodeVideoSource[] = [];
  const own = feedVideoSource(episode);
  if (own) out.push(own);
  const links = episode.contentLinks ?? [];
  const alternates = links.filter((link) => link.alternate);
  out.push(...extractFromContentLinks(alternates.filter((link) => !isYoutubePlaylistUrl(link.href))));
  const itemLink = episode.link ? declaredEpisodeVideo(episode.link) : null;
  if (itemLink) out.push(itemLink);
  out.push(...extractFromContentLinks(links.filter((link) => !link.alternate)));
  const legacy = legacyAlternateSource(episode);
  if (legacy) out.push(legacy);
  return out;
}

/**
 * Picks the video source the player's Watch Video action opens, or null: the RSS stream
 * (unless it is playing), else the first external link in `findEpisodeVideoSources` order.
 * That order keeps the feed's own content links above show-notes links, so an old interview
 * mentioned in the notes never wins over the episode's declared video on another platform.
 */
export function pickPrimaryVideoSource(
  episode: EpisodeVideoSourceInput,
  currentlyPlayingVideo = false
): EpisodeVideoSource | null {
  return pickPrimaryFromSources(findEpisodeVideoSources(episode), currentlyPlayingVideo);
}

/** `pickPrimaryVideoSource` over sources already found (`findEpisodeVideoSources` order). */
export function pickPrimaryFromSources(
  sources: readonly EpisodeVideoSource[],
  currentlyPlayingVideo = false
): EpisodeVideoSource | null {
  if (!currentlyPlayingVideo) {
    const rss = sources.find((s) => s.kind === 'rss_video');
    if (rss) return rss;
  }
  return sources.find((s) => s.kind !== 'rss_video') ?? null;
}

/** The canonical source for a YouTube video id (one the server found), or null if invalid. */
export function youtubeVideoSource(videoId: string): EpisodeVideoSource | null {
  return classifyExternalVideoUrl(`https://youtu.be/${videoId}`);
}

/** Builds a timestamped YouTube (`youtu.be/<id>?t=<sec>`) or Spotify episode URL. */
export function buildExternalVideoUrl(
  source: EpisodeVideoSource,
  targetSec: number
): string | null {
  const sec = Math.max(0, Math.floor(Number.isFinite(targetSec) ? targetSec : 0));
  if (source.kind === 'youtube' && isValidYoutubeVideoId(source.youtubeVideoId)) {
    return `https://youtu.be/${source.youtubeVideoId}?t=${sec}`;
  }
  if (source.kind === 'spotify' && isValidSpotifyEpisodeId(source.spotifyEpisodeId)) {
    return `https://open.spotify.com/episode/${source.spotifyEpisodeId}?t=${sec}`;
  }
  return null;
}

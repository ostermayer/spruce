/**
 * Privacy-gated client and on-device cache helpers for `POST /api/notes/video/align`.
 * The server finds an episode's video itself from its public feed, so a request names the
 * episode by `feedUrl` + `guid` (they must hash to `episodeKey`) and may propose the video
 * a local link names. Pure and dependency-free (zero React Native / Expo imports) so every
 * privacy boundary and fallback path stays unit-testable in Node.
 */

import { Episode, Podcast } from '../../models/types';
import { FeedAuthSettings } from '../discovery/feedPrivacy';
import { isRestoredCopy } from '../notes/archiveIdentity';
import { isArchivePlaybackEpisode } from '../notes/archivePlayback';
import { isDerivedGuid } from '../notes/adTimesAsk';
import {
  computeEpisodeKey,
  feedSubscriptionIdentity,
  getNotesApiUrl,
  isPrivateEpisodeForNotes,
} from '../notes/notesModel';
import { isFeedEpisodeGuid } from '../parser/episodeGuid';
import { decodeHtmlEntities } from '../utils/formatters';
import { identifierCarriesToken, isPublicWebMediaUrl } from '../utils/mediaAccess';
import { isPublicHostname } from '../utils/publicHost';
import { isValidYoutubeVideoId } from './videoSources';
import {
  clampShowVideoOffsetSec,
  MAX_VIDEO_TIMESTAMP_SEC,
  validateVideoChapterOffsets,
  VideoChapterOffset,
  YoutubeChapterLike,
} from './videoTimeMap';

export const VIDEO_ALIGN_TIMEOUT_MS = 3_500;
export const MAX_CACHED_ALIGN_ENTRIES = 1_000;
/**
 * How long the device keeps a miss (no video found, or no alignment yet) before asking
 * again: the server may find the video, or align it once a transcript exists, later.
 */
export const NEGATIVE_ALIGN_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * How long the device keeps a found alignment (audio->video offsets, matching the server's
 * 7-day `FOUND_ANSWER_TTL_MS`): an episode re-cut under the same GUID re-aligns promptly.
 */
export const FOUND_ALIGN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * How long the device keeps a background `discoverOnly` video-id hit (no offsets stored):
 * keeps the Video tab available across restarts without re-querying background discovery.
 */
export const DISCOVERED_VIDEO_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** Consecutive definite background misses for distinct episodes of a show before cooling down. */
export const VIDEO_SHOW_MISS_THRESHOLD = 3;
/** How long background checks pause for a show after `VIDEO_SHOW_MISS_THRESHOLD` consecutive misses. */
export const VIDEO_SHOW_MISS_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;
/** Cap on stored per-show miss cooldown records in SQLite. */
export const MAX_CACHED_SHOW_MISS_ENTRIES = 500;
const MAX_SERVER_ITEMS = 80;
const MAX_CHAPTER_TITLE_CHARS = 160;
/** Server-enforced input length ceilings for `/video/align` (Astra F14). */
export const MAX_ALIGN_GUID_CHARS = 1024;
export const MAX_ALIGN_FEED_URL_CHARS = 2048;
const EPISODE_KEY_RE = /^[a-f0-9]{64}$/;
// The server refuses a feed or guid it cannot read as the episode's: no point retrying.
const BAD_REQUEST_STATUS = 400;

/** What names the episode to the server; `videoId` only when a local link proposes one. */
export interface VideoAlignRequest {
  episodeKey: string;
  feedUrl: string;
  guid: string;
  videoId?: string;
  /**
   * The player's own background question (does the episode have a video?): the server finds
   * the video but never buys an alignment for it. Only a listener's tap may.
   */
  discoverOnly?: true;
}

export interface VideoAlignmentResult {
  available: boolean;
  /** The video the server found (or confirmed), when it found one. */
  videoId?: string;
  offsets: VideoChapterOffset[];
  youtubeChapters: YoutubeChapterLike[];
  /** The server is still working: ask again later, and never cache this answer. */
  pending?: boolean;
  transientFailure?: boolean;
  /** The proposed video is the show's, not the episode's: the feed's other items link it too. */
  shared?: boolean;
  /** The request itself was rejected (invalid params or HTTP 400): never counts as a show discovery miss. */
  rejected?: boolean;
}

export interface CachedVideoAlignmentEntry {
  available: boolean;
  videoId?: string;
  shared?: boolean;
  /**
   * Saved from a background `discoverOnly` hit that named an unaligned video: keeps the
   * Video tab available across restarts without re-querying background, while an explicit
   * Watch Video tap still asks the server to align.
   */
  discoveredOnly?: boolean;
  offsets: VideoChapterOffset[];
  youtubeChapters: YoutubeChapterLike[];
  cachedAt: number;
}

export type VideoAlignCacheMap = Record<string, CachedVideoAlignmentEntry>;
export type ShowVideoOffsetsMap = Record<string, number>;

export interface VideoShowMissEntry {
  /** Distinct episode keys that got consecutive definite `discoverOnly` misses. */
  missEpisodeKeys: string[];
  /** Cooldown expiry timestamp (ms) once `VIDEO_SHOW_MISS_THRESHOLD` is reached; 0 otherwise. */
  cooledUntilMs: number;
  updatedAt: number;
}

export type VideoShowMissMap = Record<string, VideoShowMissEntry>;

export interface VideoAlignEligibilityInput {
  episode?:
    | (Pick<Episode, 'id' | 'podcastId' | 'guid' | 'mediaUrl'> & Partial<Pick<Episode, 'pubDate'>>)
    | null;
  podcast?: (Pick<Podcast, 'feedUrl' | 'isImportedMedia'> & { settings?: FeedAuthSettings }) | null;
  /** A local link's video; when given it must be a valid YouTube id. */
  videoId?: string | null;
}

export type VideoAlignEligibility =
  | ({ allowed: true } & VideoAlignRequest)
  | { allowed: false };

/** Only https: the server reads the feed, and a cleartext one could be rewritten on the way. */
function isPublicHttpsFeed(feedUrl: string): boolean {
  try {
    const parsed = new URL(feedUrl);
    return parsed.protocol === 'https:' && isPublicHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/** True when the episode's data must stay on the device (the Notes privacy rules, and more). */
function isPrivateForAlignment(
  episode: NonNullable<VideoAlignEligibilityInput['episode']>,
  podcast: NonNullable<VideoAlignEligibilityInput['podcast']>
): boolean {
  if (podcast.isImportedMedia || isRestoredCopy(episode) || isArchivePlaybackEpisode(episode)) {
    return true;
  }
  const feedUrl = podcast.feedUrl.trim();
  if (!isPublicHttpsFeed(feedUrl)) return true;
  // Signed, member-only and local-network audio marks a private episode, whatever its feed.
  if (episode.mediaUrl?.trim() && !isPublicWebMediaUrl(episode.mediaUrl)) return true;
  return isPrivateEpisodeForNotes({
    feedUrl,
    mediaUrl: episode.mediaUrl,
    username: podcast.settings?.username,
    hasPassword: podcast.settings?.hasPassword,
    isImportedMedia: podcast.isImportedMedia,
  });
}

/**
 * Strict privacy gate for `POST /api/notes/video/align`: only a public episode of a public
 * https feed on the internet, with its feed's own guid (the server finds the item by it), may
 * query the server. Private, authenticated, local-network and imported episodes, Archive
 * copies, signed or token-carrying audio and token-carrying GUIDs never leave the device.
 */
export function canRequestVideoAlignment(input: VideoAlignEligibilityInput): VideoAlignEligibility {
  const { episode, podcast, videoId } = input;
  if (!episode || !podcast || isPrivateForAlignment(episode, podcast)) return { allowed: false };
  // A GUID taken from an item link can carry that link's token, and one that is the audio
  // address its listener's query (the ads rule): neither leaves the device.
  if (!isFeedEpisodeGuid(episode) || identifierCarriesToken(episode.guid)) return { allowed: false };
  if (isDerivedGuid(episode.guid.trim(), episode.mediaUrl ?? '')) return { allowed: false };
  if (videoId != null && !isValidYoutubeVideoId(videoId)) return { allowed: false };
  // A fragment never reaches a feed's server, so it never goes to Spruce's either (the ads rule).
  const feedUrl = podcast.feedUrl.split('#')[0].trim();
  const guid = episode.guid.trim();
  const episodeKey = computeEpisodeKey({ feedUrl, guid });
  return { allowed: true, episodeKey, feedUrl, guid, ...(videoId ? { videoId } : {}) };
}

/**
 * The player's background question for an episode a tap may ask about (`request`), or null. It
 * goes with the feed's own GUID only: one equal to the item link may be the link the parser took
 * in its place, and the listener asked nothing. Never a paid alignment (`discoverOnly`).
 */
export function backgroundAlignRequest(
  episode: Pick<Episode, 'guid'> & Partial<Pick<Episode, 'link'>>,
  request: VideoAlignRequest
): VideoAlignRequest | null {
  const link = episode.link?.trim();
  // The parser keeps a link-made GUID as written (`&#038;`) but decodes the link itself.
  const guid = episode.guid.trim();
  if (link && (link === guid || link === decodeHtmlEntities(guid).trim())) return null;
  return { episodeKey: request.episodeKey, feedUrl: request.feedUrl, guid: request.guid, discoverOnly: true };
}

/** The device cache's key: the episode and the proposed video, or `auto` for the server's pick. */
export function videoAlignCacheKey(episodeKey: string, videoId?: string): string {
  return `${episodeKey}:${videoId ?? 'auto'}`;
}

function sanitizeYoutubeChapters(raw: unknown): YoutubeChapterLike[] {
  if (!Array.isArray(raw)) return [];
  const out: YoutubeChapterLike[] = [];
  for (const item of raw.slice(0, MAX_SERVER_ITEMS)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const startSec = Math.round(Number(obj.startSec));
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, MAX_CHAPTER_TITLE_CHARS) : '';
    if (Number.isFinite(startSec) && startSec >= 0 && startSec <= MAX_VIDEO_TIMESTAMP_SEC && title) {
      out.push({ startSec, title });
    }
  }
  return out;
}

function sanitizeServerOffsets(raw: unknown): VideoChapterOffset[] {
  if (!Array.isArray(raw)) return [];
  const parsed: VideoChapterOffset[] = [];
  for (const item of raw.slice(0, MAX_SERVER_ITEMS)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    parsed.push({
      audioStartSec: Number(obj.audioStartSec),
      videoStartSec: Number(obj.videoStartSec),
    });
  }
  return validateVideoChapterOffsets(parsed, 2);
}

function validVideoIdOrUndefined(raw: unknown): string | undefined {
  return typeof raw === 'string' && isValidYoutubeVideoId(raw) ? raw : undefined;
}

const NO_ALIGNMENT: VideoAlignmentResult = { available: false, offsets: [], youtubeChapters: [] };

/** The server's answer, checked: offsets count only for the video the request proposed. */
function readAlignmentAnswer(body: Record<string, unknown>, proposedVideoId?: string): VideoAlignmentResult {
  const videoId = validVideoIdOrUndefined(body.videoId);
  if (proposedVideoId && videoId && videoId !== proposedVideoId) return NO_ALIGNMENT;
  const offsets = body.available === true ? sanitizeServerOffsets(body.offsets) : [];
  return {
    available: offsets.length >= 2,
    ...(videoId ? { videoId } : {}),
    offsets,
    youtubeChapters: sanitizeYoutubeChapters(body.youtubeChapters),
    ...(body.pending === true ? { pending: true } : {}),
    ...(proposedVideoId && body.shared === true && !videoId ? { shared: true } : {}),
  };
}

function isValidAlignRequest(request: VideoAlignRequest): boolean {
  if (!EPISODE_KEY_RE.test(request.episodeKey) || !request.feedUrl || !request.guid) return false;
  if (request.guid.length > MAX_ALIGN_GUID_CHARS || request.feedUrl.length > MAX_ALIGN_FEED_URL_CHARS) return false;
  return request.videoId === undefined || isValidYoutubeVideoId(request.videoId);
}

/** Calls `POST /api/notes/video/align` with a short deadline and silent fallback on any failure. */
export async function fetchVideoAlignment(
  params: VideoAlignRequest & { apiBaseUrl?: string; fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<VideoAlignmentResult> {
  const { episodeKey, feedUrl, guid, videoId, discoverOnly } = params;
  if (!isValidAlignRequest(params)) return { ...NO_ALIGNMENT, rejected: true };
  const doFetch = params.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? VIDEO_ALIGN_TIMEOUT_MS);
  try {
    const res = await doFetch(`${getNotesApiUrl(params.apiBaseUrl)}/video/align`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        episodeKey,
        feedUrl,
        guid,
        ...(videoId ? { videoId } : {}),
        ...(discoverOnly ? { discoverOnly: true } : {}),
      }),
      signal: controller.signal,
    });
    if (res.status === BAD_REQUEST_STATUS) return { ...NO_ALIGNMENT, rejected: true };
    if (!res.ok) return { ...NO_ALIGNMENT, transientFailure: true };
    return readAlignmentAnswer((await res.json()) as Record<string, unknown>, videoId);
  } catch {
    return { ...NO_ALIGNMENT, transientFailure: true };
  } finally {
    clearTimeout(timer);
  }
}

/** A pending or failed answer is asked again next time; anything else is kept. */
export function isCacheableAlignment(result: VideoAlignmentResult): boolean {
  return !result.pending && !result.transientFailure;
}

/**
 * A found alignment is kept for `FOUND_ALIGN_TTL_MS` (7 days), a background `discoveredOnly`
 * video-id hit for `DISCOVERED_VIDEO_TTL_MS` (90 days), and a miss (or explicit unaligned
 * attempt) for `NEGATIVE_ALIGN_TTL_MS` (1 day); never an entry from the future or with no time.
 */
export function isFreshAlignEntry(entry: CachedVideoAlignmentEntry, now: number): boolean {
  const age = now - entry.cachedAt;
  const ttlMs = entry.discoveredOnly
    ? DISCOVERED_VIDEO_TTL_MS
    : entry.available
      ? FOUND_ALIGN_TTL_MS
      : NEGATIVE_ALIGN_TTL_MS;
  return age >= 0 && age < ttlMs;
}

export function parseStoredShowVideoOffsets(raw: unknown): ShowVideoOffsetsMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: ShowVideoOffsetsMap = {};
  for (const [podcastId, val] of Object.entries(raw as Record<string, unknown>)) {
    if (podcastId && typeof val === 'number' && Number.isFinite(val)) {
      const clamped = clampShowVideoOffsetSec(val);
      if (clamped !== 0) out[podcastId] = clamped;
    }
  }
  return out;
}

function parseStoredEntry(obj: Record<string, unknown>): CachedVideoAlignmentEntry {
  const offsets = sanitizeServerOffsets(obj.offsets);
  const videoId = validVideoIdOrUndefined(obj.videoId);
  const available = obj.available === true && offsets.length >= 2;
  const shared = obj.shared === true;
  const discoveredOnly = !available && !shared && Boolean(videoId) && obj.discoveredOnly === true;
  return {
    available,
    ...(videoId ? { videoId } : {}),
    ...(shared ? { shared: true } : {}),
    ...(discoveredOnly ? { discoveredOnly: true } : {}),
    offsets,
    youtubeChapters: sanitizeYoutubeChapters(obj.youtubeChapters),
    cachedAt: typeof obj.cachedAt === 'number' && Number.isFinite(obj.cachedAt) ? obj.cachedAt : 0,
  };
}

export function parseStoredVideoAlignCache(raw: unknown): VideoAlignCacheMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: VideoAlignCacheMap = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    out[key] = parseStoredEntry(val as Record<string, unknown>);
  }
  return pruneVideoAlignCache(out);
}

/** Keeps the newest `MAX_CACHED_ALIGN_ENTRIES` entries on device. */
export function pruneVideoAlignCache(cache: VideoAlignCacheMap): VideoAlignCacheMap {
  const entries = Object.entries(cache);
  if (entries.length <= MAX_CACHED_ALIGN_ENTRIES) return cache;
  entries.sort((a, b) => b[1].cachedAt - a[1].cachedAt);
  return Object.fromEntries(entries.slice(0, MAX_CACHED_ALIGN_ENTRIES));
}

/** Canonical per-show key for Watch Video background miss cooldowns (never sent on the wire). */
export function videoShowMissKey(feedUrl: string): string {
  return feedSubscriptionIdentity(feedUrl);
}

export function isShowMissCooldownActive(entry: VideoShowMissEntry | undefined, now: number): boolean {
  if (!entry || entry.cooledUntilMs <= 0) return false;
  return (
    now >= entry.updatedAt &&
    now < entry.cooledUntilMs &&
    entry.cooledUntilMs - entry.updatedAt <= VIDEO_SHOW_MISS_COOLDOWN_MS
  );
}

function parseStoredShowMissEntry(raw: unknown): VideoShowMissEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
      ? obj.updatedAt
      : 0;
  const rawCooled =
    typeof obj.cooledUntilMs === 'number' && Number.isFinite(obj.cooledUntilMs) && obj.cooledUntilMs > 0
      ? obj.cooledUntilMs
      : 0;
  const cooledUntilMs =
    rawCooled > updatedAt && rawCooled - updatedAt <= VIDEO_SHOW_MISS_COOLDOWN_MS ? rawCooled : 0;
  const missEpisodeKeys: string[] = [];
  if (Array.isArray(obj.missEpisodeKeys)) {
    for (const item of obj.missEpisodeKeys) {
      if (typeof item === 'string' && EPISODE_KEY_RE.test(item) && !missEpisodeKeys.includes(item)) {
        missEpisodeKeys.push(item);
        if (missEpisodeKeys.length >= VIDEO_SHOW_MISS_THRESHOLD) break;
      }
    }
  }
  if (missEpisodeKeys.length === 0 && cooledUntilMs === 0) return null;
  return { missEpisodeKeys, cooledUntilMs, updatedAt };
}

function boundVideoShowMisses(misses: VideoShowMissMap): VideoShowMissMap {
  const entries = Object.entries(misses);
  if (entries.length <= MAX_CACHED_SHOW_MISS_ENTRIES) return misses;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(entries.slice(0, MAX_CACHED_SHOW_MISS_ENTRIES));
}

export function parseStoredVideoShowMisses(raw: unknown): VideoShowMissMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: VideoShowMissMap = {};
  for (const [showKey, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!showKey) continue;
    const parsed = parseStoredShowMissEntry(val);
    if (parsed) out[showKey] = parsed;
  }
  return boundVideoShowMisses(out);
}

/** Drops expired/stale show-miss entries and keeps the newest `MAX_CACHED_SHOW_MISS_ENTRIES`. */
export function pruneVideoShowMisses(misses: VideoShowMissMap, now: number): VideoShowMissMap {
  const kept: VideoShowMissMap = {};
  for (const [showKey, entry] of Object.entries(misses)) {
    if (entry.updatedAt > now) continue;
    if (entry.cooledUntilMs > 0) {
      if (now >= entry.cooledUntilMs || entry.cooledUntilMs - entry.updatedAt > VIDEO_SHOW_MISS_COOLDOWN_MS) {
        continue;
      }
    } else if (now - entry.updatedAt >= VIDEO_SHOW_MISS_COOLDOWN_MS) {
      continue;
    }
    kept[showKey] = entry;
  }
  return boundVideoShowMisses(kept);
}

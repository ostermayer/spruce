/**
 * Privacy-gated client and on-device cache helpers for `POST /api/notes/video/align`.
 * Pure and dependency-free (zero React Native / Expo imports) so every privacy boundary
 * and fallback path stays unit-testable in Node.
 */

import { Episode, Podcast } from '../../models/types';
import { classifyFeedPrivacy, FeedAuthSettings } from '../discovery/feedPrivacy';
import { isRestoredCopy } from '../notes/archiveIdentity';
import { isArchivePlaybackEpisode } from '../notes/archivePlayback';
import { computeEpisodeKey, getNotesApiUrl } from '../notes/notesModel';
import { isValidYoutubeVideoId } from './videoSources';
import {
  clampShowVideoOffsetSec,
  validateVideoChapterOffsets,
  VideoChapterOffset,
  YoutubeChapterLike,
} from './videoTimeMap';

export const VIDEO_ALIGN_TIMEOUT_MS = 3_500;
export const MAX_CACHED_ALIGN_ENTRIES = 200;

export interface VideoAlignmentResult {
  available: boolean;
  offsets: VideoChapterOffset[];
  youtubeChapters: YoutubeChapterLike[];
  transientFailure?: boolean;
}

export interface CachedVideoAlignmentEntry {
  available: boolean;
  offsets: VideoChapterOffset[];
  youtubeChapters: YoutubeChapterLike[];
  cachedAt: number;
}

export type VideoAlignCacheMap = Record<string, CachedVideoAlignmentEntry>;
export type ShowVideoOffsetsMap = Record<string, number>;

export interface VideoAlignEligibilityInput {
  episode?: Pick<Episode, 'id' | 'podcastId' | 'guid' | 'mediaUrl'> | null;
  podcast?: (Pick<Podcast, 'feedUrl' | 'isImportedMedia'> & { settings?: FeedAuthSettings }) | null;
  videoId?: string | null;
}

export type VideoAlignEligibility =
  | { allowed: true; episodeKey: string; videoId: string }
  | { allowed: false };

/**
 * Strict privacy gate for `POST /api/notes/video/align`:
 * only public, non-imported, non-archived-copy podcast episodes with a valid YouTube ID
 * may query the server. Private/authenticated feeds and local files never leave the device.
 */
export function canRequestVideoAlignment(
  input: VideoAlignEligibilityInput
): VideoAlignEligibility {
  const { episode, podcast, videoId } = input;
  if (!episode || !podcast || podcast.isImportedMedia) return { allowed: false };
  if (isRestoredCopy(episode) || isArchivePlaybackEpisode(episode)) return { allowed: false };
  if (classifyFeedPrivacy(podcast.feedUrl, podcast.settings) !== null) return { allowed: false };
  if (!isValidYoutubeVideoId(videoId)) return { allowed: false };
  const episodeKey = computeEpisodeKey({
    feedUrl: podcast.feedUrl,
    guid: episode.guid || episode.id,
    mediaUrl: episode.mediaUrl,
  });
  return { allowed: true, episodeKey, videoId };
}

export function videoAlignCacheKey(episodeKey: string, videoId: string): string {
  return `${episodeKey}:${videoId}`;
}

function sanitizeYoutubeChapters(raw: unknown): YoutubeChapterLike[] {
  if (!Array.isArray(raw)) return [];
  const out: YoutubeChapterLike[] = [];
  for (const item of raw.slice(0, 80)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const startSec = Math.round(Number(obj.startSec));
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 160) : '';
    if (Number.isFinite(startSec) && startSec >= 0 && startSec <= 86_400 && title) {
      out.push({ startSec, title });
    }
  }
  return out;
}

function sanitizeServerOffsets(raw: unknown): VideoChapterOffset[] {
  if (!Array.isArray(raw)) return [];
  const parsed: VideoChapterOffset[] = [];
  for (const item of raw.slice(0, 80)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    parsed.push({
      audioStartSec: Number(obj.audioStartSec),
      videoStartSec: Number(obj.videoStartSec),
    });
  }
  return validateVideoChapterOffsets(parsed, 2);
}

/** Calls `POST /api/notes/video/align` with a short deadline and silent fallback on any failure. */
export async function fetchVideoAlignment(params: {
  episodeKey: string;
  videoId: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<VideoAlignmentResult> {
  if (!isValidYoutubeVideoId(params.videoId) || !/^[a-f0-9]{64}$/.test(params.episodeKey)) {
    return { available: false, offsets: [], youtubeChapters: [] };
  }
  const doFetch = params.fetchImpl ?? fetch;
  const base = getNotesApiUrl(params.apiBaseUrl);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    params.timeoutMs ?? VIDEO_ALIGN_TIMEOUT_MS
  );
  try {
    const res = await doFetch(`${base}/video/align`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ episodeKey: params.episodeKey, videoId: params.videoId }),
      signal: controller.signal,
    });
    if (!res.ok) {
      return { available: false, offsets: [], youtubeChapters: [], transientFailure: true };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const youtubeChapters = sanitizeYoutubeChapters(body.youtubeChapters);
    const offsets = body.available === true ? sanitizeServerOffsets(body.offsets) : [];
    return { available: offsets.length >= 2, offsets, youtubeChapters };
  } catch {
    return { available: false, offsets: [], youtubeChapters: [], transientFailure: true };
  } finally {
    clearTimeout(timer);
  }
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

export function parseStoredVideoAlignCache(raw: unknown): VideoAlignCacheMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: VideoAlignCacheMap = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const obj = val as Record<string, unknown>;
    const offsets = sanitizeServerOffsets(obj.offsets);
    const youtubeChapters = sanitizeYoutubeChapters(obj.youtubeChapters);
    const cachedAt = typeof obj.cachedAt === 'number' && Number.isFinite(obj.cachedAt) ? obj.cachedAt : 0;
    out[key] = { available: obj.available === true && offsets.length >= 2, offsets, youtubeChapters, cachedAt };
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

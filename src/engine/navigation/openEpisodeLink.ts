/**
 * Pure parser and lookup helpers for `spruce://open-episode?feed=...&guid=...&t=...`
 * (and legacy `pine://open-episode?...`) deep links emitted by the shared clip page.
 * Zero React Native / Expo imports so every edge case stays unit-testable in Node.
 */

import { Episode, Podcast } from '../../models/types';
import { isSameFeedSubscription } from '../notes/notesModel';
import { isPublicHostname } from '../utils/publicHost';

const MAX_FEED_URL_CHARS = 500;
const MAX_GUID_CHARS = 256;
const MAX_START_TIME_SEC = 86400;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const ALLOWED_SCHEMES = new Set(['spruce:', 'pine:']);

export interface OpenEpisodeLinkParams {
  feedUrl: string;
  guid: string;
  startSec: number;
  openZap: boolean;
}

function parseWebFeedUrl(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_FEED_URL_CHARS || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    // A shared clip names only public https feeds; anything else is a crafted link, and
    // cleartext or a local-network feed would let someone on the path supply its recipients.
    if (parsed.protocol !== 'https:' || !isPublicHostname(parsed.hostname)) return null;
    if (parsed.username || parsed.password) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function parseStartSeconds(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > MAX_START_TIME_SEC) return null;
  return Math.floor(n);
}

/** Parses and validates a `spruce://open-episode` or `pine://open-episode` deep link. */
export function parseOpenEpisodeUrl(rawUrl: string): OpenEpisodeLinkParams | null {
  if (!rawUrl || CONTROL_CHAR_PATTERN.test(rawUrl)) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol.toLowerCase())) return null;
  if (parsed.hostname.toLowerCase() !== 'open-episode') return null;

  const feedUrl = parseWebFeedUrl(parsed.searchParams.get('feed'));
  if (!feedUrl) return null;

  const guid = (parsed.searchParams.get('guid') ?? '').trim();
  if (!guid || guid.length > MAX_GUID_CHARS || CONTROL_CHAR_PATTERN.test(guid)) return null;

  const startSec = parseStartSeconds(parsed.searchParams.get('t'));
  if (startSec === null) return null;

  const openZap = parsed.searchParams.get('zap') === '1';

  return { feedUrl, guid, startSec, openZap };
}

/**
 * Finds an already-subscribed podcast at `feedUrl`: the one at that exact address first,
 * else one that differs only in scheme or trailing slash.
 */
export function findPodcastByFeedUrl<T extends Pick<Podcast, 'feedUrl'>>(
  podcasts: readonly T[],
  feedUrl: string
): T | undefined {
  const wanted = feedUrl.trim();
  return (
    podcasts.find((p) => p.feedUrl.trim() === wanted) ??
    podcasts.find((p) => isSameFeedSubscription(p.feedUrl, feedUrl))
  );
}

/**
 * Where a shared time starts the episode, in ms: undefined (the episode's own start or
 * saved place) when it is at or past the episode's known end, as a crafted or stale link's
 * time would finish the episode at once and move on to the next one.
 */
export function resolveLinkStartMs(startSec: number, durationMs: number): number | undefined {
  const startMs = Math.max(0, Math.floor(startSec)) * 1000;
  if (Number.isFinite(durationMs) && durationMs > 0 && startMs >= durationMs) return undefined;
  return startMs;
}

/** Finds an episode inside `podcastId` by its RSS `guid` (or episode ID fallback). */
export function findEpisodeByGuid<T extends Pick<Episode, 'id' | 'podcastId' | 'guid'>>(
  episodes: readonly T[],
  podcastId: string,
  guid: string
): T | undefined {
  const needle = guid.trim();
  if (!needle) return undefined;
  return episodes.find(
    (e) => e.podcastId === podcastId && (e.guid.trim() === needle || e.id === needle)
  );
}

/**
 * Pure parser and lookup helpers for `spruce://open-episode?feed=...&guid=...&t=...`
 * (and legacy `pine://open-episode?...`) deep links emitted by the shared clip page.
 * Zero React Native / Expo imports so every edge case stays unit-testable in Node.
 */

import { Episode, Podcast } from '../../models/types';
import { isSameFeedSubscription } from '../notes/notesModel';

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
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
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

/** Finds an already-subscribed podcast matching `feedUrl` (ignoring scheme/trailing-slash diffs). */
export function findPodcastByFeedUrl<T extends Pick<Podcast, 'feedUrl'>>(
  podcasts: readonly T[],
  feedUrl: string
): T | undefined {
  return podcasts.find((p) => isSameFeedSubscription(p.feedUrl, feedUrl));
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

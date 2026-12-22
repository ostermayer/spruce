/**
 * Pure parser and lookup helpers for `spruce://open-episode?feed=...&guid=...&t=...`
 * (and legacy `pine://open-episode?...`) deep links emitted by the shared clip page.
 * The link opens the episode only: a `zap` parameter from older pages is ignored.
 * Zero React Native / Expo imports so every edge case stays unit-testable in Node.
 */

import { isSubscribedShow } from '../library/hiddenShows';
import { Episode, Podcast } from '../../models/types';
import { normalizeFeedUrl } from '../utils/formatters';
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

  return { feedUrl, guid, startSec };
}

/**
 * Finds the subscription at exactly `feedUrl`: only the case of the scheme and host, a default
 * port or a saved login may differ. Another scheme or path, even a trailing slash, can be
 * another show with the same GUIDs, so the link then asks to subscribe instead.
 */
export function findPodcastByFeedUrl<T extends Pick<Podcast, 'feedUrl' | 'notSubscribed'>>(
  podcasts: readonly T[],
  feedUrl: string
): T | undefined {
  const wanted = normalizeFeedUrl(feedUrl);
  return podcasts.find((p) => isSubscribedShow(p) && normalizeFeedUrl(p.feedUrl) === wanted);
}

/**
 * Where a shared time starts the episode, in ms: undefined (the episode's own start or
 * saved place) when it is at or past the measured end (`durationMs`, 0 while unknown), as a
 * crafted or stale link's time would finish the episode at once and move on to the next one.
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

/** What a shared clip link's play reads and does; `openEpisodeFlow.ts` gives the app's. */
export interface LinkedEpisodePlayDeps {
  findEpisode: () => Pick<Episode, 'id'> | undefined;
  refreshFeed: () => Promise<void>;
  /** False once the listener started anything else after the link's tap. */
  tapIsCurrent: () => boolean;
  /** The player's measured length of this episode when it is the loaded one, else 0. */
  liveDurationMs: (episodeId: string) => number;
  /** Starts the play; true once it played, false when something newer dropped it. */
  play: (episodeId: string, startMs: number | undefined) => Promise<boolean>;
  releaseTap: () => void;
  alertNotFound: () => void;
  openPlayer: () => void;
}

/**
 * Plays a shared link's episode: refreshes its feed once when the episode is missing, drops the
 * link when the listener started something else meanwhile, starts at the shared time, and opens
 * the player only once it played. Only a length the player measured rejects the time: a feed's
 * duration is an estimate (inserted ads make a stream longer or shorter), so an unmeasured time
 * goes to the load, whose start check moves it back if it is past the real end.
 */
export async function runLinkedEpisodePlay(
  target: Pick<OpenEpisodeLinkParams, 'startSec'>,
  allowRefresh: boolean,
  deps: LinkedEpisodePlayDeps
): Promise<void> {
  let episode = deps.findEpisode();
  if (!episode && allowRefresh) {
    await deps.refreshFeed();
    episode = deps.findEpisode();
  }
  if (!deps.tapIsCurrent()) return;
  if (!episode) {
    deps.alertNotFound();
    return;
  }
  const playing = deps.play(episode.id, resolveLinkStartMs(target.startSec, deps.liveDurationMs(episode.id)));
  // The play has claimed its request: the tap's hold on the play slot ends here.
  deps.releaseTap();
  if (await playing) deps.openPlayer();
}

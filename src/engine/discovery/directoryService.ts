/**
 * Multi-Source Up-to-Date Podcast Directory & Discovery Service.
 *
 * Combines:
 *  1. Podcast Index API v1.0 (PRIMARY when API key/secret configured — 4M+ live podcasts,
 *     real-time trending charts, rich artwork, video medium detection, feed URL lookup)
 *  2. Apple Podcasts Marketing Tools v2 Charts + iTunes Search API (always available, zero-auth)
 *  3. fyyd.de Open Public Podcast Directory (AntennaPod's open directory fallback, zero-auth)
 *
 * Top Podcasts charts follow Apple's rank order for the region and genre, with each show's
 * row taken from Podcast Index (see `topChart.ts`). Podcast Index trending, filtered to the
 * region's language, is only the fallback when Apple's chart yields no shows or stays silent.
 *
 * Also provides `lookupFreshPodcastArtwork()` to backfill missing or refresh stale show art.
 */

import { DirectoryPodcast, ValueBlock } from '../../models/types';
import { getNotesApiUrl } from '../notes/notesModel';
import { normalizeFeedUrl } from '../utils/formatters';
import {
  ITunesSearchItem,
  mapITunesSearchItem,
  normalizeCountryCode,
  upgradeArtworkResolution,
} from './appleDirectory';
import { classifyFeedPrivacy } from './feedPrivacy';
import { FeedListingAnswer, readListingAnswers } from './feedListing';
import {
  appleIdsConflict,
  IdentifiedDirectoryPodcast,
  OwnShowIds,
  ownIdsOf,
  sameSubscriptionFeed,
  subscriptionFeedKey,
} from './showIdentity';
import { storefrontLanguageFilter } from './storefrontLanguages';
import {
  createDeadlineSignal,
  fetchJsonWithTimeout,
  fetchPodcastIndexTrending,
  itunesIdOf,
  lookupPodcastIndexByFeedUrl,
  mapPodcastIndexFeed,
  mapPodcastIndexFeedWithIdentity,
  PodcastIndexCredentials,
  PodcastIndexFeedRaw,
  podcastGuidOf,
  searchPodcastIndex,
} from './podcastIndexClient';
import {
  AppleChartEntry,
  buildRankedChart,
  fetchAppleChartRanking,
  lookupITunesFeedsById,
  PODCAST_INDEX_DEADLINE_MS,
  resolvePodcastIndexByItunesIds,
} from './topChart';

export { upgradeArtworkResolution };

// One budget for the whole Top Podcasts chain, so a hanging Apple host cannot hold the
// chart. It covers Apple's ranking plus the enrichment deadline.
export const TOP_CHART_DEADLINE_MS = 12_000;
// Apple's chart rows normally land well within this; when they have not, trending is
// prefetched so a fallback is ready, but the prefetched rows are not shown yet.
export const TRENDING_PREFETCH_DELAY_MS = 2_500;
// One budget for enriching Apple's ranking, Podcast Index and iTunes Lookup alike, so a
// hanging lookup cannot use up the chart deadline before the trending fallback answers.
export const CHART_ENRICHMENT_DEADLINE_MS = PODCAST_INDEX_DEADLINE_MS;
// A correct chart a little later beats a fast wrong one, so trending answers for a silent
// Apple only after this long. A ranking that lands within it still gets the full
// enrichment budget before the chart deadline.
export const APPLE_CHART_PATIENCE_MS = TOP_CHART_DEADLINE_MS - CHART_ENRICHMENT_DEADLINE_MS;

export interface PodcastGenre {
  id: string;
  name: string;
  itunesGenreId?: number;
  podcastIndexCategory?: string;
}

export const PODCAST_GENRES: PodcastGenre[] = [
  { id: 'all', name: 'All' },
  { id: 'video', name: 'Video Podcasts', podcastIndexCategory: 'Video' },
  { id: 'arts', name: 'Arts', itunesGenreId: 1301, podcastIndexCategory: 'Arts' },
  { id: 'business', name: 'Business', itunesGenreId: 1321, podcastIndexCategory: 'Business' },
  { id: 'comedy', name: 'Comedy', itunesGenreId: 1303, podcastIndexCategory: 'Comedy' },
  { id: 'education', name: 'Education', itunesGenreId: 1304, podcastIndexCategory: 'Education' },
  { id: 'fiction', name: 'Fiction', itunesGenreId: 1483, podcastIndexCategory: 'Fiction' },
  { id: 'government', name: 'Government', itunesGenreId: 1511, podcastIndexCategory: 'Government' },
  { id: 'health_fitness', name: 'Health & Fitness', itunesGenreId: 1512, podcastIndexCategory: 'Health' },
  { id: 'history', name: 'History', itunesGenreId: 1487, podcastIndexCategory: 'History' },
  { id: 'kids_family', name: 'Kids & Family', itunesGenreId: 1305, podcastIndexCategory: 'Kids' },
  { id: 'leisure', name: 'Leisure', itunesGenreId: 1502, podcastIndexCategory: 'Leisure' },
  { id: 'music', name: 'Music', itunesGenreId: 1310, podcastIndexCategory: 'Music' },
  { id: 'news', name: 'News', itunesGenreId: 1489, podcastIndexCategory: 'News' },
  { id: 'religion', name: 'Religion & Spirituality', itunesGenreId: 1314, podcastIndexCategory: 'Religion' },
  { id: 'science', name: 'Science', itunesGenreId: 1533, podcastIndexCategory: 'Science' },
  { id: 'society', name: 'Society & Culture', itunesGenreId: 1324, podcastIndexCategory: 'Society' },
  { id: 'sports', name: 'Sports', itunesGenreId: 1545, podcastIndexCategory: 'Sports' },
  { id: 'tech', name: 'Technology', itunesGenreId: 1318, podcastIndexCategory: 'Technology' },
  { id: 'true_crime', name: 'True Crime', itunesGenreId: 1488, podcastIndexCategory: 'True Crime' },
  { id: 'tv_film', name: 'TV & Film', itunesGenreId: 1309, podcastIndexCategory: 'TV' },
];

/**
 * Real, active public audio RSS feeds for one-tap onboarding.
 */
export const STARTER_PODCASTS: DirectoryPodcast[] = [
  {
    id: 'starter_99pi',
    title: '99% Invisible',
    author: 'Roman Mars / SiriusXM',
    artworkUrl: 'https://f.prxu.org/96/images/0a686f81-0eeb-455b-98be-cf7997101f4c/99pi-logo-1400.png',
    feedUrl: 'https://feeds.simplecast.com/BqbsxVfO',
    genres: ['Design', 'Society & Culture'],
    description: 'Design is everywhere in our lives, perhaps most importantly in the places where we have just stopped noticing.',
  },
  {
    id: 'starter_syntax',
    title: 'Syntax - Tasty Web Development Treats',
    author: 'Wes Bos & Scott Tolinski',
    artworkUrl: 'https://i0.wp.com/syntax.fm/static/logo.png',
    feedUrl: 'https://feed.syntax.fm/rss',
    genres: ['Technology'],
    description: 'Full Stack Developers Wes Bos and Scott Tolinski dive deep into web development topics.',
  },
  {
    id: 'starter_darknet',
    title: 'Darknet Diaries',
    author: 'Jack Rhysider',
    artworkUrl: 'https://darknetdiaries.com/imgs/darknet-diaries-logo.jpg',
    feedUrl: 'https://feeds.megaphone.fm/darknetdiaries',
    genres: ['Technology', 'True Crime'],
    description: 'True stories from the dark side of the Internet.',
  },
  {
    id: 'starter_planet_money',
    title: 'Planet Money',
    author: 'NPR',
    artworkUrl: 'https://media.npr.org/assets/img/2023/03/01/planet-money-tile_sq-5e9a37bb746670d88b030fb06f9bf560ef070f52.jpg',
    feedUrl: 'https://feeds.npr.org/510289/podcast.xml',
    genres: ['Business', 'Economics'],
    description: 'The economy explained.',
  },
  {
    id: 'starter_changelog',
    title: 'The Changelog',
    author: 'Changelog Media',
    artworkUrl: 'https://cdn.changelog.com/uploads/covers/the-changelog-original.png',
    feedUrl: 'https://changelog.com/podcast/feed',
    genres: ['Technology', 'Open Source'],
    description: 'Conversations with the hackers, leaders, and innovators of the software world.',
  },
  {
    id: 'starter_radiolab',
    title: 'Radiolab',
    author: 'WNYC Studios',
    artworkUrl: 'https://media.wnyc.org/i/1400/1400/l/80/2023/01/Radiolab_Tile_2023.png',
    feedUrl: 'https://feeds.simplecast.com/EmVW7VGp',
    genres: ['Science', 'Society & Culture'],
    description: 'Curiosity. Where sound illuminates ideas.',
  },
];

/**
 * Active public MP4 Video Podcast RSS feeds (Downcast-style Video Podcast support).
 */
export const STARTER_VIDEO_PODCASTS: DirectoryPodcast[] = [
  {
    id: 'video_security_now',
    title: 'Security Now (Video)',
    author: 'TWiT / Steve Gibson & Leo Laporte',
    artworkUrl: 'https://elroycdn.twit.tv/sites/default/files/styles/twit_album_art_600x600/public/images/shows/security_now/album_art/video/sn_album_art_video_2048.jpg',
    feedUrl: 'https://feeds.twit.tv/sn_video_hd.xml',
    genres: ['Technology', 'Video'],
    description: 'Steve Gibson and Leo Laporte discuss security news, encryption, and deep technical topics in HD video.',
    hasVideo: true,
  },
  {
    id: 'video_twit',
    title: 'This Week in Tech (Video)',
    author: 'TWiT',
    artworkUrl: 'https://elroycdn.twit.tv/sites/default/files/styles/twit_album_art_600x600/public/images/shows/this_week_in_tech/album_art/video/twit_album_art_video_2048.jpg',
    feedUrl: 'https://feeds.twit.tv/twit_video_hd.xml',
    genres: ['Technology', 'Video'],
    description: 'Weekly roundtable covering the biggest tech news in HD video.',
    hasVideo: true,
  },
  {
    id: 'video_ted',
    title: 'TED Talks (Video)',
    author: 'TED',
    artworkUrl: 'https://pi.tedcdn.com/r/talkstar-assets.s3.amazonaws.com/production/playlists/playlist_398/reconnect_with_nature.jpg',
    feedUrl: 'https://feeds.feedburner.com/TedtalksHD',
    genres: ['Education', 'Science', 'Video'],
    description: 'Full-length TED Talks in HD video.',
    hasVideo: true,
  },
  {
    id: 'video_macbreak',
    title: 'MacBreak Weekly (Video)',
    author: 'TWiT',
    artworkUrl: 'https://elroycdn.twit.tv/sites/default/files/styles/twit_album_art_600x600/public/images/shows/macbreak_weekly/album_art/video/mbw_album_art_video_2048.jpg',
    feedUrl: 'https://feeds.twit.tv/mbw_video_hd.xml',
    genres: ['Technology', 'Video'],
    description: 'Apple news, macOS, and iOS commentary in HD video.',
    hasVideo: true,
  },
  {
    id: 'video_democracy_now',
    title: 'Democracy Now! (Video)',
    author: 'Democracy Now!',
    artworkUrl: 'https://www.democracynow.org/images/dn-podcast-video.jpg',
    feedUrl: 'https://www.democracynow.org/podcast-video.xml',
    genres: ['News', 'Video'],
    description: 'Daily independent global news hour in video.',
    hasVideo: true,
  },
];

interface FyydPodcastItem {
  id?: number;
  title?: string;
  author?: string;
  xmlURL?: string;
  imgURL?: string;
  layoutImageURL?: string;
  description?: string;
  episode_count?: number;
  lastpub?: string;
}

/**
 * Returns optional build-time Podcast Index credentials if supplied via Expo public env vars.
 */
export function getEnvPodcastIndexCredentials(): PodcastIndexCredentials | undefined {
  const key = process.env.EXPO_PUBLIC_PODCAST_INDEX_KEY?.trim();
  const secret = process.env.EXPO_PUBLIC_PODCAST_INDEX_SECRET?.trim();
  if (key && secret) return { apiKey: key, apiSecret: secret };
  return undefined;
}

/** A row's feeds by the loose subscription key; a merged row's other feeds are its feeds too. */
function directoryFeedKeys(item: IdentifiedDirectoryPodcast): string[] {
  return Array.from(new Set([item.feedUrl, ...(item.alternateFeedUrls ?? [])].map(subscriptionFeedKey)));
}

/**
 * The ids that name this row's show: its GUID and iTunes id if known. Feed URLs alone miss
 * one show listed under two feeds: Podcast Index lists Hard Fork at one simplecast feed and
 * Apple at another, and both carry iTunes id 1528594034.
 */
function directoryIdKeys(item: IdentifiedDirectoryPodcast): string[] {
  const keys: string[] = [];
  const podcastGuid = podcastGuidOf(item.podcastGuid);
  const itunesId = itunesIdOf(item.itunesId);
  if (podcastGuid) keys.push(`guid:${podcastGuid}`);
  if (itunesId) keys.push(`itunes:${itunesId}`);
  return keys;
}

/** Maps an Apple search row and keeps its iTunes id for cross-directory dedupe. */
export function mapITunesSearchItemWithIdentity(
  item: ITunesSearchItem
): IdentifiedDirectoryPodcast | null {
  const mapped = mapITunesSearchItem(item);
  const itunesId = itunesIdOf(item.collectionId ?? item.trackId);
  return mapped && itunesId ? { ...mapped, itunesId } : mapped;
}

// Lives with the Podcast Index client, so its direct results keep their ids too.
export { mapPodcastIndexFeedWithIdentity };

/** Every feed URL listed for the show except the kept row's own, each once. */
function mergedAlternateFeedUrls(
  existing: IdentifiedDirectoryPodcast,
  item: IdentifiedDirectoryPodcast
): string[] {
  const keptKey = subscriptionFeedKey(existing.feedUrl);
  const byKey = new Map<string, string>();
  const candidates = [
    ...(existing.alternateFeedUrls ?? []),
    item.feedUrl,
    ...(item.alternateFeedUrls ?? []),
  ];
  for (const url of candidates) {
    const key = subscriptionFeedKey(url);
    if (key !== keptKey && !byKey.has(key)) byKey.set(key, url);
  }
  return Array.from(byKey.values());
}

/**
 * The ids the kept row carried itself. A duplicate listed at the same feed (loose key)
 * names that feed too, so its own ids join them: a cross-host merge then keeps an Apple id
 * that the subscribed feed itself confirmed.
 */
function mergedOwnIds(existing: IdentifiedDirectoryPodcast, item: IdentifiedDirectoryPodcast): OwnShowIds {
  const own = ownIdsOf(existing);
  if (!sameSubscriptionFeed(existing.feedUrl, item.feedUrl)) return own;
  const itemOwn = ownIdsOf(item);
  return { itunesId: own.itunesId ?? itemOwn.itunesId, podcastGuid: own.podcastGuid ?? itemOwn.podcastGuid };
}

/**
 * Fills gaps in the kept row from a duplicate; the kept row's own values win. The ids the
 * kept row carried itself stay on it (`ownIds`, `mergedOwnIds`), apart from the ones a
 * duplicate at another feed filled in, and beat an id borrowed earlier from such a
 * duplicate: a later source at the row's own feed can confirm it. A value block names who a Zap pays and belongs to one
 * feed, so it fills a gap only from a duplicate at the kept row's own feed: a show listed
 * under another feed may be another show.
 */
function combineDirectoryRows(
  existing: IdentifiedDirectoryPodcast,
  item: IdentifiedDirectoryPodcast
): IdentifiedDirectoryPodcast {
  const ownIds = mergedOwnIds(existing, item);
  const itunesId = ownIds.itunesId ?? existing.itunesId ?? item.itunesId;
  const podcastGuid = ownIds.podcastGuid ?? existing.podcastGuid ?? item.podcastGuid;
  const alternateFeedUrls = mergedAlternateFeedUrls(existing, item);
  const sameFeed = sameSubscriptionFeed(existing.feedUrl, item.feedUrl);
  return {
    ...existing,
    ownIds,
    artworkUrl: existing.artworkUrl || upgradeArtworkResolution(item.artworkUrl),
    author: existing.author || item.author,
    description: existing.description || item.description,
    episodeCount: existing.episodeCount ?? item.episodeCount,
    genres: existing.genres.length > 0 ? existing.genres : item.genres,
    hasVideo: Boolean(existing.hasVideo || item.hasVideo),
    valueBlock: existing.valueBlock ?? (sameFeed ? item.valueBlock : undefined),
    newestItemPublishTime: Math.max(
      existing.newestItemPublishTime ?? 0,
      item.newestItemPublishTime ?? 0
    ) || undefined,
    ...(itunesId ? { itunesId } : {}),
    ...(podcastGuid ? { podcastGuid } : {}),
    ...(alternateFeedUrls.length > 0 ? { alternateFeedUrls } : {}),
  };
}

function addRowForKey(rowsByKey: Map<string, number[]>, key: string, row: number): void {
  const rows = rowsByKey.get(key);
  if (!rows) rowsByKey.set(key, [row]);
  else if (!rows.includes(row)) rows.push(row);
}

/**
 * Merges directory results into one row per show; the first row (higher-priority source) is
 * kept and fills its gaps, such as missing high-res artwork, from later duplicates. Rows at
 * one feed address (the loose subscription key, alternates included) always merge, whatever
 * ids a directory lists there: one address is one row. Rows at other feeds merge on the
 * podcast GUID or the iTunes id, unless their Apple ids differ (`appleIdsConflict`): a
 * reused GUID then names two shows.
 */
export function mergeDirectoryResults(
  primary: IdentifiedDirectoryPodcast[],
  secondary: IdentifiedDirectoryPodcast[],
  limit = 35
): IdentifiedDirectoryPodcast[] {
  const merged: IdentifiedDirectoryPodcast[] = [];
  const rowsByKey = new Map<string, number[]>();
  const rowsAt = (key: string) => rowsByKey.get(key) ?? [];
  const keysOf = (item: IdentifiedDirectoryPodcast) => [...directoryFeedKeys(item), ...directoryIdKeys(item)];

  const upsert = (item: IdentifiedDirectoryPodcast) => {
    if (!item.feedUrl || !/^https?:\/\//i.test(item.feedUrl)) return;
    const sameFeed = directoryFeedKeys(item).flatMap(rowsAt)[0];
    const matchedRow =
      sameFeed ?? directoryIdKeys(item).flatMap(rowsAt).find((row) => !appleIdsConflict(merged[row], item));
    const row = matchedRow ?? merged.length;
    merged[row] =
      matchedRow === undefined
        ? { ...item, artworkUrl: upgradeArtworkResolution(item.artworkUrl) }
        : combineDirectoryRows(merged[row], item);
    // A third copy may share only the duplicate's feed URL, so register both rows' keys.
    for (const key of [...keysOf(item), ...keysOf(merged[row])]) addRowForKey(rowsByKey, key, row);
  };

  for (const item of primary) upsert(item);
  for (const item of secondary) upsert(item);

  return merged.slice(0, limit);
}

async function searchITunesDirectory(
  query: string,
  limit = 25,
  signal?: AbortSignal,
  country = 'us'
): Promise<IdentifiedDirectoryPodcast[]> {
  const safeCountry = normalizeCountryCode(country);
  const url =
    `https://itunes.apple.com/search?media=podcast&entity=podcast` +
    `&country=${encodeURIComponent(safeCountry)}` +
    `&term=${encodeURIComponent(query)}&limit=${limit}`;

  const res = await fetchJsonWithTimeout<{ results?: ITunesSearchItem[] }>(url, {}, 10_000, signal);
  if (!res.ok) {
    throw new Error(`Apple directory search failed (HTTP ${res.status})`);
  }

  return (res.data.results ?? [])
    .map(mapITunesSearchItemWithIdentity)
    .filter((item): item is IdentifiedDirectoryPodcast => item !== null);
}

async function searchFyydDirectory(
  query: string,
  limit = 20,
  signal?: AbortSignal
): Promise<DirectoryPodcast[]> {
  const url = `https://api.fyyd.de/0.2/search/podcast?title=${encodeURIComponent(query)}&count=${limit}`;
  const res = await fetchJsonWithTimeout<{ data?: FyydPodcastItem[] }>(
    url,
    {
      headers: { Accept: 'application/json', 'User-Agent': 'SprucePodcastPlayer/1.0' },
    },
    10_000,
    signal
  );
  if (!res.ok) {
    throw new Error(`fyyd directory search failed (HTTP ${res.status})`);
  }

  return (res.data.data ?? [])
    .filter((item) => Boolean(item.xmlURL && /^https?:\/\//i.test(item.xmlURL)))
    .map((item) => {
      const title = item.title?.trim() || 'Untitled Podcast';
      const pubMs = item.lastpub ? Date.parse(item.lastpub) : 0;
      return {
        id: `fyyd_${item.id ?? item.xmlURL}`,
        title,
        author: item.author?.trim() || '',
        artworkUrl: upgradeArtworkResolution(item.layoutImageURL || item.imgURL),
        feedUrl: item.xmlURL!.trim(),
        genres: [],
        episodeCount: typeof item.episode_count === 'number' ? item.episode_count : undefined,
        description: item.description?.trim() || undefined,
        hasVideo: /\bvideo\b/i.test(title) || /\bvideo\b/i.test(item.xmlURL ?? ''),
        newestItemPublishTime: Number.isFinite(pubMs) && pubMs > 0 ? pubMs : undefined,
        source: 'fyyd' as const,
      };
    });
}

/** The notes-server directory proxy's answer: a list, a single lookup, or "unavailable". */
type ProxyFeedsBody = {
  available?: boolean;
  feed?: PodcastIndexFeedRaw | PodcastIndexFeedRaw[];
  feeds?: PodcastIndexFeedRaw[];
};

function proxyFeeds(body: ProxyFeedsBody): IdentifiedDirectoryPodcast[] {
  if (body.available === false || !Array.isArray(body.feeds)) return [];
  return body.feeds
    .map(mapPodcastIndexFeedWithIdentity)
    .filter((item): item is IdentifiedDirectoryPodcast => item !== null);
}

async function searchProxyDirectory(
  query: string,
  limit = 30,
  signal?: AbortSignal
): Promise<DirectoryPodcast[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  try {
    const base = getNotesApiUrl();
    const max = Math.max(1, Math.min(60, limit));
    const url = `${base}/directory/search?q=${encodeURIComponent(trimmed)}&max=${max}`;
    const res = await fetchJsonWithTimeout<ProxyFeedsBody>(
      url,
      { headers: { Accept: 'application/json' } },
      6_000,
      signal
    );
    return res.ok ? proxyFeeds(res.data) : [];
  } catch {
    return [];
  }
}

// Rows a title search reads for listing evidence: a show is near the top of its own title's results.
const LISTING_SEARCH_MAX_ROWS = 40;

/**
 * The feed addresses a Podcast Index search by a show's title returns (through the server's
 * search proxy; the title only), for listing evidence (ADR-047); null when the search failed.
 * Each row's own address, never the one it was first added under.
 */
export async function searchDirectoryFeedUrls(title: string, signal?: AbortSignal): Promise<string[] | null> {
  const trimmed = title.trim();
  if (!trimmed) return [];
  try {
    const url = `${getNotesApiUrl()}/directory/search?q=${encodeURIComponent(trimmed)}&max=${LISTING_SEARCH_MAX_ROWS}`;
    const res = await fetchJsonWithTimeout<ProxyFeedsBody>(url, { headers: { Accept: 'application/json' } }, 6_000, signal);
    if (!res.ok || res.data.available === false || !Array.isArray(res.data.feeds)) return null;
    return res.data.feeds.map((feed) => (typeof feed?.url === 'string' ? feed.url : '')).filter(Boolean);
  } catch {
    return null;
  }
}

async function fetchProxyTrending(options?: {
  max?: number;
  cat?: string;
  lang?: string;
  signal?: AbortSignal;
}): Promise<DirectoryPodcast[]> {
  try {
    const base = getNotesApiUrl();
    const max = Math.max(1, Math.min(60, options?.max ?? 30));
    const params = new URLSearchParams({ max: String(max) });
    if (options?.cat) params.set('cat', options.cat);
    if (options?.lang) params.set('lang', options.lang);
    const url = `${base}/directory/trending?${params.toString()}`;
    const res = await fetchJsonWithTimeout<ProxyFeedsBody>(
      url,
      { headers: { Accept: 'application/json' } },
      6_000,
      options?.signal
    );
    return res.ok ? proxyFeeds(res.data) : [];
  } catch {
    return [];
  }
}

async function lookupProxyByFeedUrlDetailed(
  feedUrl: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; feed: DirectoryPodcast | null }> {
  try {
    const base = getNotesApiUrl();
    const url = `${base}/directory/byfeedurl?url=${encodeURIComponent(feedUrl)}`;
    const res = await fetchJsonWithTimeout<ProxyFeedsBody>(
      url,
      { headers: { Accept: 'application/json' } },
      6_000,
      signal
    );
    if (!res.ok) return { ok: false, feed: null };
    const data = res.data;
    if (data.available === false) return { ok: false, feed: null };
    const raw = Array.isArray(data.feed)
      ? data.feed[0]
      : (data.feed ?? (Array.isArray(data.feeds) ? data.feeds[0] : undefined));
    return { ok: true, feed: raw ? mapPodcastIndexFeed(raw) : null };
  } catch {
    return { ok: false, feed: null };
  }
}

async function lookupProxyByFeedUrl(
  feedUrl: string,
  signal?: AbortSignal
): Promise<DirectoryPodcast | null> {
  return (await lookupProxyByFeedUrlDetailed(feedUrl, signal)).feed;
}

/**
 * Which of these feed address hashes (`listingHash`) the server's copy of Podcast Index's
 * catalog lists (ADR-047, `POST /directory/listed`): one answer per hash, in order, or `error`
 * for all. Only the hashes are sent, never an address.
 */
export async function askFeedListings(hashes: readonly string[], signal?: AbortSignal): Promise<FeedListingAnswer[]> {
  try {
    const res = await fetchJsonWithTimeout<unknown>(
      `${getNotesApiUrl()}/directory/listed`,
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes }),
      },
      6_000,
      signal
    );
    return res.ok ? readListingAnswers(res.data, hashes.length) : readListingAnswers(null, hashes.length);
  } catch {
    return readListingAnswers(null, hashes.length);
  }
}

/**
 * Unified up-to-date Podcast Directory search:
 *  - Uses Podcast Index API v1.0 (or optional zero-key server proxy) when available
 *  - Merges with Apple iTunes Search + fyyd.de open directory for maximal coverage
 *  - Supports optional `'video'` / `'audio'` filtering
 */
export async function searchPodcastsDirectory(
  query: string,
  limit = 30,
  signal?: AbortSignal,
  country = 'us',
  options?: {
    podcastIndexCreds?: PodcastIndexCredentials;
    mediaFilter?: 'all' | 'audio' | 'video';
  }
): Promise<DirectoryPodcast[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const creds = options?.podcastIndexCreds ?? getEnvPodcastIndexCredentials();
  const effectiveQuery =
    options?.mediaFilter === 'video' && !/\bvideo\b/i.test(trimmed)
      ? `${trimmed} video`
      : trimmed;

  const proxyPromise = creds
    ? Promise.resolve<DirectoryPodcast[]>([])
    : searchProxyDirectory(effectiveQuery, limit, signal);

  const tasks: Array<Promise<DirectoryPodcast[]>> = [];
  if (creds) {
    tasks.push(searchPodcastIndex(effectiveQuery, creds, { limit, signal }));
  }
  tasks.push(searchITunesDirectory(effectiveQuery, limit, signal, country));
  tasks.push(searchFyydDirectory(effectiveQuery, Math.min(20, limit), signal));

  const [proxyResults, settled] = await Promise.all([
    proxyPromise,
    Promise.allSettled(tasks),
  ]);
  const succeeded: DirectoryPodcast[][] = [];
  let firstError: unknown = null;

  for (const r of settled) {
    if (r.status === 'fulfilled') {
      succeeded.push(r.value);
    } else if (!firstError) {
      firstError = r.reason;
    }
  }

  if (succeeded.length === 0 && proxyResults.length === 0) {
    throw firstError instanceof Error
      ? firstError
      : new Error('Unable to reach podcast directories.');
  }

  // Merge in priority order: Podcast Index (or zero-key server proxy) -> Apple iTunes -> fyyd.de
  let merged: DirectoryPodcast[] = [];
  if (proxyResults.length > 0) {
    merged = mergeDirectoryResults(merged, proxyResults, limit + 10);
  }
  for (const list of succeeded) {
    merged = mergeDirectoryResults(merged, list, limit + 10);
  }

  if (options?.mediaFilter === 'video') {
    merged = merged.filter((p) => p.hasVideo);
  } else if (options?.mediaFilter === 'audio') {
    merged = merged.filter((p) => !p.hasVideo);
  }

  return merged.slice(0, limit);
}

/**
 * Dedicated Video Podcasts chart: active video podcasts plus directory video shows.
 * Empty when no source returns a video show.
 */
async function fetchVideoPodcastsChart(
  limit: number,
  safeCountry: string,
  creds: PodcastIndexCredentials | undefined,
  signal?: AbortSignal
): Promise<DirectoryPodcast[]> {
  const discovered: DirectoryPodcast[] = [];
  if (creds) {
    try {
      const piVideo = await searchPodcastIndex('video podcast', creds, {
        limit: 20,
        signal,
      });
      discovered.push(...piVideo.filter((p) => p.hasVideo));
    } catch {
      // fall through
    }
  } else {
    const proxyVideo = await searchProxyDirectory('video podcast', 20, signal);
    discovered.push(...proxyVideo.filter((p) => p.hasVideo));
  }
  try {
    const itVideo = await searchITunesDirectory('video podcast', 20, signal, safeCountry);
    discovered.push(...itVideo.filter((p) => p.hasVideo));
  } catch {
    // fall through
  }
  // Starters alone would pass off a static list as the live chart; empty lets the caller say so.
  if (discovered.length === 0) return [];
  return mergeDirectoryResults(STARTER_VIDEO_PODCASTS, discovered, limit);
}

/** One Top Podcasts request, with the region already normalized. */
interface ChartRequest {
  genreId?: number;
  limit: number;
  country: string;
  category?: string;
  creds?: PodcastIndexCredentials;
}

/**
 * Apple's chart order with Podcast Index rows (iTunes rows for Podcast Index misses).
 * Empty when Apple's chart is empty or none of its shows resolve to a feed by
 * `CHART_ENRICHMENT_DEADLINE_MS`.
 */
async function enrichAppleRanking(
  ranking: AppleChartEntry[],
  request: ChartRequest,
  signal: AbortSignal
): Promise<DirectoryPodcast[]> {
  if (ranking.length === 0) return [];
  const ids = ranking.map((entry) => entry.itunesId);
  const deadline = createDeadlineSignal(CHART_ENRICHMENT_DEADLINE_MS, signal);
  try {
    const [piById, itunesById] = await Promise.all([
      resolvePodcastIndexByItunesIds(ids, { creds: request.creds, signal: deadline.signal }),
      lookupITunesFeedsById(ids, request.country, deadline.signal),
    ]);
    return buildRankedChart(ranking, piById, itunesById, request.limit);
  } finally {
    deadline.dispose();
  }
}

/** Work a timer starts unless it is cancelled or started by hand first. */
interface DelayedTask<T> {
  /** Settles once the task has started and finished; pending until it starts. */
  settled: Promise<T>;
  /** The task's result, starting it now if the timer has not. */
  run: () => Promise<T>;
  /** Keeps the timer from starting the task. */
  cancel: () => void;
}

function startAfterDelay<T>(delayMs: number, task: () => Promise<T>): DelayedTask<T> {
  let running: Promise<T> | null = null;
  let onSettled!: (value: T) => void;
  const settled = new Promise<T>((resolve) => (onSettled = resolve));
  const start = () => {
    if (!running) {
      running = task();
      running.then(onSettled, () => {});
    }
    return running;
  };
  const timer = setTimeout(start, delayMs);
  const run = () => {
    clearTimeout(timer);
    return start();
  };
  return { settled, run, cancel: () => clearTimeout(timer) };
}

/**
 * Settles with the rows only when there are some, so empty trending never wins a race
 * against Apple's ranking. Per call, not one shared pending promise, so a lost race's
 * results are not kept alive by it.
 */
function whenNonEmpty(rows: Promise<DirectoryPodcast[]>): Promise<{ rows: DirectoryPodcast[] }> {
  return new Promise((resolve) => {
    rows.then((list) => {
      if (list.length > 0) resolve({ rows: list });
    });
  });
}

/**
 * Apple's ranked chart, else Podcast Index trending in the region's language. Trending is
 * prefetched when Apple has no chart rows after `TRENDING_PREFETCH_DELAY_MS`, but it
 * answers only when Apple's ranking is empty or yields no rows by the enrichment deadline,
 * or when Apple is still silent after `APPLE_CHART_PATIENCE_MS` and trending has rows
 * before Apple's ranking lands.
 */
async function fetchRankedChartOrTrending(
  request: ChartRequest,
  signal: AbortSignal
): Promise<DirectoryPodcast[]> {
  const { genreId, limit, country } = request;
  const trending = startAfterDelay(TRENDING_PREFETCH_DELAY_MS, () =>
    fetchTrendingChart(request, signal)
  );
  // Settles with trending's rows, starting it if needed, once Apple's patience runs out.
  const trendingAfterPatience = startAfterDelay(APPLE_CHART_PATIENCE_MS, trending.run);
  const first = await Promise.race([
    fetchAppleChartRanking(genreId, limit, country, signal).then((ranking) => ({ ranking })),
    whenNonEmpty(trendingAfterPatience.settled),
  ]);
  if ('rows' in first) return mergeDirectoryResults(first.rows, [], limit);
  trendingAfterPatience.cancel();
  // The prefetch keeps running during enrichment, ready in case no Apple row resolves.
  const ranked = await enrichAppleRanking(first.ranking, request, signal);
  if (ranked.length === 0) return mergeDirectoryResults(await trending.run(), [], limit);
  trending.cancel();
  return ranked;
}

/**
 * Podcast Index live trending for the chart's genre, limited to the region's language when
 * it has one (direct with credentials, else the zero-key server proxy). Never throws.
 */
async function fetchTrendingChart(
  request: ChartRequest,
  signal?: AbortSignal
): Promise<DirectoryPodcast[]> {
  const options = {
    max: request.limit,
    cat: request.category,
    lang: storefrontLanguageFilter(request.country),
    signal,
  };
  if (!request.creds) return fetchProxyTrending(options);
  try {
    return await fetchPodcastIndexTrending(request.creds, options);
  } catch {
    return [];
  }
}

/**
 * Fetches the Top Podcasts chart for a region and optional genre:
 *  - Apple's chart decides the order; each row uses Podcast Index data when Podcast Index
 *    knows the show, else Apple's iTunes data
 *  - Podcast Index trending in the region's language when Apple's chart yields nothing, or
 *    when Apple is silent past `APPLE_CHART_PATIENCE_MS` (see `fetchRankedChartOrTrending`)
 *  - One `TOP_CHART_DEADLINE_MS` deadline for the whole chain
 *  - Empty when every source fails, so the caller can say so instead of passing off
 *    `STARTER_PODCASTS` as the live chart
 *  - Special `video` genre returns active video podcasts + directory video shows
 */
export async function fetchTopPodcastsChart(
  genreId?: number,
  limit = 30,
  country = 'us',
  signal?: AbortSignal,
  options?: {
    genreKey?: string;
    podcastIndexCategory?: string;
    podcastIndexCreds?: PodcastIndexCredentials;
  }
): Promise<DirectoryPodcast[]> {
  const safeCountry = normalizeCountryCode(country);
  const creds = options?.podcastIndexCreds ?? getEnvPodcastIndexCredentials();
  if (options?.genreKey === 'video') {
    return fetchVideoPodcastsChart(limit, safeCountry, creds, signal);
  }

  const request: ChartRequest = {
    genreId,
    limit,
    country: safeCountry,
    category: options?.podcastIndexCategory,
    creds,
  };
  const scope = createDeadlineSignal(TOP_CHART_DEADLINE_MS, signal);
  try {
    return await fetchRankedChartOrTrending(request, scope.signal);
  } finally {
    // Stops whichever source lost: a silent Apple chart or a trending prefetch not needed.
    scope.abort();
    scope.dispose();
  }
}

/**
 * Returns true if a podcast feed URL or its per-show auth settings indicate a private
 * subscriber feed; `classifyFeedPrivacy` holds the rules (credentials, membership hosts,
 * `/private/` paths, token-like path segments, non-allowlisted query keys).
 * Private feed URLs must NEVER be sent to external third-party directories.
 */
/** A feed address as a directory may see it: trimmed, without the listener's own fragment. */
export function withoutFragment(feedUrl: string): string {
  return feedUrl.trim().split('#')[0];
}

export function isPrivateFeedUrl(
  feedUrl: string,
  settings?: { username?: string; hasPassword?: boolean }
): boolean {
  return classifyFeedPrivacy(feedUrl, settings) !== null;
}

/**
 * Resolves fresh, up-to-date high-resolution artwork for a subscribed podcast feed URL
 * when the RSS XML omits cover art or when the user refreshes show artwork.
 */
export async function lookupFreshPodcastArtwork(
  feedUrl: string,
  options?: {
    titleHint?: string;
    podcastIndexCreds?: PodcastIndexCredentials;
    signal?: AbortSignal;
    settings?: { username?: string; hasPassword?: boolean };
  }
): Promise<string | null> {
  if (isPrivateFeedUrl(feedUrl, options?.settings)) {
    return null;
  }
  const normTarget = normalizeFeedUrl(feedUrl);
  const creds = options?.podcastIndexCreds ?? getEnvPodcastIndexCredentials();
  // A fragment is the listener's own (a bookmark): no directory ever sees it (review: Astra F7).
  const address = withoutFragment(feedUrl);

  // 1. Podcast Index direct feed URL lookup (or zero-key server proxy)
  if (creds) {
    try {
      const pi = await lookupPodcastIndexByFeedUrl(address, creds, options?.signal);
      if (pi?.artworkUrl) return upgradeArtworkResolution(pi.artworkUrl);
    } catch {
      // fall through
    }
  } else {
    const proxyHit = await lookupProxyByFeedUrl(address, options?.signal);
    if (proxyHit?.artworkUrl) return upgradeArtworkResolution(proxyHit.artworkUrl);
  }

  // 2. iTunes exact feed match via title hint
  if (options?.titleHint?.trim()) {
    try {
      const items = await searchITunesDirectory(
        options.titleHint.trim(),
        10,
        options?.signal
      );
      const exact = items.find(
        (it) => normalizeFeedUrl(it.feedUrl) === normTarget && Boolean(it.artworkUrl)
      );
      if (exact?.artworkUrl) return upgradeArtworkResolution(exact.artworkUrl);
    } catch {
      // fall through
    }
  }

  // 3. fyyd.de feed lookup fallback
  if (options?.titleHint?.trim()) {
    try {
      const items = await searchFyydDirectory(
        options.titleHint.trim(),
        10,
        options?.signal
      );
      const exact = items.find(
        (it) => normalizeFeedUrl(it.feedUrl) === normTarget && Boolean(it.artworkUrl)
      );
      if (exact?.artworkUrl) return upgradeArtworkResolution(exact.artworkUrl);
    } catch {
      // ignore
    }
  }

  return null;
}

/** 30-day negative TTL for Podcast Index V4V lookups (most feeds never publish `<podcast:value>`). */
export const V4V_NEGATIVE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const v4vNegativeCacheByFeedUrl = new Map<string, number>();

export function seedV4vNegativeCache(entries: Record<string, number>): void {
  for (const [key, checkedAt] of Object.entries(entries)) {
    if (typeof checkedAt === 'number' && Number.isFinite(checkedAt) && checkedAt > 0) {
      const norm = normalizeFeedUrl(key);
      const prev = v4vNegativeCacheByFeedUrl.get(norm) ?? 0;
      if (checkedAt > prev) {
        v4vNegativeCacheByFeedUrl.set(norm, checkedAt);
      }
    }
  }
}

export function isV4vLookupNegativelyCached(feedUrl: string, nowMs = Date.now()): boolean {
  const norm = normalizeFeedUrl(feedUrl);
  const checkedAt = v4vNegativeCacheByFeedUrl.get(norm);
  if (!checkedAt) return false;
  if (nowMs - checkedAt < V4V_NEGATIVE_CACHE_TTL_MS) return true;
  v4vNegativeCacheByFeedUrl.delete(norm);
  return false;
}

export function clearV4vLookupCache(): void {
  v4vNegativeCacheByFeedUrl.clear();
}

export interface V4vLookupResult {
  valueBlock?: ValueBlock;
  /** True when the directory definitively answered (safe to persist a 30-day negative cache). */
  authoritative: boolean;
  /** True when answered directly from the negative cache without hitting the network. */
  fromCache: boolean;
}

const UNANSWERED_V4V_LOOKUP: V4vLookupResult = Object.freeze({
  valueBlock: undefined,
  authoritative: false,
  fromCache: false,
});

/**
 * The lookup result for a directory answer about the feed `norm`. The answer is for this
 * feed when it is the same subscription (`sameSubscriptionFeed`: another scheme, trailing
 * slash or fragment alike). An answer for another feed says nothing about this one: its
 * recipients may pay another show, and it is no definitive miss either, so it is not
 * cached and the next lookup asks again, as after a failed one. Only a miss for this very
 * feed is cached for 30 days.
 */
function v4vResultOfAnswer(
  found: DirectoryPodcast | null | undefined,
  norm: string,
  nowMs: number
): V4vLookupResult {
  if (found && !sameSubscriptionFeed(found.feedUrl, norm)) return UNANSWERED_V4V_LOOKUP;
  if (found?.valueBlock) {
    v4vNegativeCacheByFeedUrl.delete(norm);
    return { valueBlock: found.valueBlock, authoritative: true, fromCache: false };
  }
  v4vNegativeCacheByFeedUrl.set(norm, nowMs);
  return { valueBlock: undefined, authoritative: true, fromCache: false };
}

/**
 * Detailed Podcast Index API fallback for Podcasting 2.0 Value-for-Value (`feed.value`).
 * Caches definitive negative misses for 30 days so shows without `<podcast:value>` never
 * fire redundant HTTP requests on every feed refresh. Strictly skips private/authenticated feeds.
 */
export async function lookupPodcastIndexValueBlockDetailed(
  feedUrl: string,
  options?: {
    podcastIndexCreds?: PodcastIndexCredentials;
    signal?: AbortSignal;
    settings?: { username?: string; hasPassword?: boolean };
    nowMs?: number;
    bypassNegativeCache?: boolean;
  }
): Promise<V4vLookupResult> {
  if (isPrivateFeedUrl(feedUrl, options?.settings)) {
    return { valueBlock: undefined, authoritative: false, fromCache: false };
  }
  const nowMs = options?.nowMs ?? Date.now();
  const norm = normalizeFeedUrl(feedUrl);
  if (!options?.bypassNegativeCache && isV4vLookupNegativelyCached(norm, nowMs)) {
    return { valueBlock: undefined, authoritative: true, fromCache: true };
  }

  const creds = options?.podcastIndexCreds ?? getEnvPodcastIndexCredentials();
  // A fragment is the listener's own (a bookmark): no directory ever sees it (review: Astra F7).
  const address = withoutFragment(feedUrl);
  if (!creds) {
    const res = await lookupProxyByFeedUrlDetailed(address, options?.signal);
    return res.ok ? v4vResultOfAnswer(res.feed, norm, nowMs) : UNANSWERED_V4V_LOOKUP;
  }
  try {
    return v4vResultOfAnswer(await lookupPodcastIndexByFeedUrl(address, creds, options?.signal), norm, nowMs);
  } catch {
    return UNANSWERED_V4V_LOOKUP;
  }
}

/**
 * Secondary Podcast Index API fallback for Podcasting 2.0 Value-for-Value (`feed.value`):
 * used when an RSS feed omits `<podcast:value>` or hasn't been re-parsed yet and Podcast Index
 * credentials are configured. Strictly skips private/authenticated feeds.
 */
export async function lookupPodcastIndexValueBlock(
  feedUrl: string,
  options?: {
    podcastIndexCreds?: PodcastIndexCredentials;
    signal?: AbortSignal;
    settings?: { username?: string; hasPassword?: boolean };
    nowMs?: number;
    bypassNegativeCache?: boolean;
  }
): Promise<ValueBlock | undefined> {
  const res = await lookupPodcastIndexValueBlockDetailed(feedUrl, options);
  return res.valueBlock;
}

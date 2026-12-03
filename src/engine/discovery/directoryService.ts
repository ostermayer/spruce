/**
 * Multi-Source Up-to-Date Podcast Directory & Discovery Service.
 *
 * Combines:
 *  1. Podcast Index API v1.0 (PRIMARY when API key/secret configured — 4M+ live podcasts,
 *     real-time trending charts, rich artwork, video medium detection, feed URL lookup)
 *  2. Apple Podcasts Marketing Tools v2 Charts + iTunes Search API (always available, zero-auth)
 *  3. fyyd.de Open Public Podcast Directory (AntennaPod's open directory fallback, zero-auth)
 *
 * Also provides `lookupFreshPodcastArtwork()` to backfill missing or refresh stale show art.
 */

import { DirectoryPodcast, ValueBlock } from '../../models/types';
import { getNotesApiUrl } from '../notes/notesModel';
import { normalizeFeedUrl } from '../utils/formatters';
import {
  fetchPodcastIndexTrending,
  fetchWithTimeout,
  lookupPodcastIndexByFeedUrl,
  mapPodcastIndexFeed,
  PodcastIndexCredentials,
  PodcastIndexFeedRaw,
  searchPodcastIndex,
} from './podcastIndexClient';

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

interface ITunesSearchItem {
  collectionId?: number;
  trackId?: number;
  collectionName?: string;
  trackName?: string;
  artistName?: string;
  artworkUrl600?: string;
  artworkUrl100?: string;
  feedUrl?: string;
  genres?: string[];
  trackCount?: number;
  collectionExplicitness?: string;
  kind?: string;
}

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
 * Upgrades Apple CDN 100x100/600x600 artwork thumbnails to crisp high-res artwork when safe.
 */
export function upgradeArtworkResolution(url: string | undefined): string {
  if (!url) return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  const normalized = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  // Apple mzstatic CDN reliably serves 600x600bb; only upgrade thumbnails smaller than 600px (never downgrade >600px!)
  if (/mzstatic\.com/i.test(normalized)) {
    return normalized.replace(
      /\/(\d+)x(\d+)(?:bb)?\.(jpg|jpeg|png|webp)$/i,
      (full, wStr, hStr, ext) => {
        const w = parseInt(wStr, 10);
        const h = parseInt(hStr, 10);
        if (Math.max(w, h) < 600) {
          return `/600x600bb.${ext}`;
        }
        return full;
      }
    );
  }
  return normalized;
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

/**
 * Merges and deduplicates directory results by normalized RSS feed URL,
 * keeping higher-priority source metadata and non-empty high-res artwork.
 */
export function mergeDirectoryResults(
  primary: DirectoryPodcast[],
  secondary: DirectoryPodcast[],
  limit = 35
): DirectoryPodcast[] {
  const byUrl = new Map<string, DirectoryPodcast>();

  const upsert = (item: DirectoryPodcast) => {
    if (!item.feedUrl || !/^https?:\/\//i.test(item.feedUrl)) return;
    const key = normalizeFeedUrl(item.feedUrl);
    const existing = byUrl.get(key);
    if (!existing) {
      byUrl.set(key, {
        ...item,
        artworkUrl: upgradeArtworkResolution(item.artworkUrl),
      });
      return;
    }
    byUrl.set(key, {
      ...existing,
      artworkUrl: existing.artworkUrl || upgradeArtworkResolution(item.artworkUrl),
      author: existing.author || item.author,
      description: existing.description || item.description,
      episodeCount: existing.episodeCount ?? item.episodeCount,
      genres: existing.genres.length > 0 ? existing.genres : item.genres,
      hasVideo: Boolean(existing.hasVideo || item.hasVideo),
      valueBlock: existing.valueBlock ?? item.valueBlock,
      newestItemPublishTime: Math.max(
        existing.newestItemPublishTime ?? 0,
        item.newestItemPublishTime ?? 0
      ) || undefined,
    });
  };

  for (const item of primary) upsert(item);
  for (const item of secondary) upsert(item);

  return Array.from(byUrl.values()).slice(0, limit);
}

async function searchITunesDirectory(
  query: string,
  limit = 25,
  signal?: AbortSignal,
  country = 'us'
): Promise<DirectoryPodcast[]> {
  const safeCountry = /^[a-z]{2}$/i.test(country) ? country.toLowerCase() : 'us';
  const url =
    `https://itunes.apple.com/search?media=podcast&entity=podcast` +
    `&country=${encodeURIComponent(safeCountry)}` +
    `&term=${encodeURIComponent(query)}&limit=${limit}`;

  const res = await fetchWithTimeout(url, {}, 10_000, signal);
  if (!res.ok) {
    throw new Error(`Apple directory search failed (HTTP ${res.status})`);
  }

  const data = (await res.json()) as { results?: ITunesSearchItem[] };
  return (data.results ?? [])
    .filter((item) => Boolean(item.feedUrl))
    .map((item) => {
      const title = item.collectionName ?? item.trackName ?? 'Untitled Podcast';
      const genres = (item.genres ?? []).filter((g) => g !== 'Podcasts');
      const hasVideo =
        /\bvideo\b/i.test(title) ||
        /\bvideo\b/i.test(item.feedUrl ?? '') ||
        genres.some((g) => /video/i.test(g));
      return {
        id: `it_${item.collectionId ?? item.trackId ?? item.feedUrl}`,
        title,
        author: item.artistName ?? '',
        artworkUrl: upgradeArtworkResolution(item.artworkUrl600 ?? item.artworkUrl100),
        feedUrl: item.feedUrl!,
        genres,
        episodeCount: item.trackCount,
        explicit: item.collectionExplicitness === 'explicit',
        hasVideo,
        source: 'itunes' as const,
      };
    });
}

async function searchFyydDirectory(
  query: string,
  limit = 20,
  signal?: AbortSignal
): Promise<DirectoryPodcast[]> {
  const url = `https://api.fyyd.de/0.2/search/podcast?title=${encodeURIComponent(query)}&count=${limit}`;
  const res = await fetchWithTimeout(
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

  const data = (await res.json()) as { data?: FyydPodcastItem[] };
  return (data.data ?? [])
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
    const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, 6_000, signal);
    if (!res.ok) return [];
    const data = (await res.json()) as {
      available?: boolean;
      feeds?: PodcastIndexFeedRaw[];
    };
    if (data.available === false || !Array.isArray(data.feeds)) return [];
    const mapped: DirectoryPodcast[] = [];
    for (const raw of data.feeds) {
      const item = mapPodcastIndexFeed(raw);
      if (item) mapped.push(item);
    }
    return mapped;
  } catch {
    return [];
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
    const res = await fetchWithTimeout(
      url,
      { headers: { Accept: 'application/json' } },
      6_000,
      options?.signal
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      available?: boolean;
      feeds?: PodcastIndexFeedRaw[];
    };
    if (data.available === false || !Array.isArray(data.feeds)) return [];
    const mapped: DirectoryPodcast[] = [];
    for (const raw of data.feeds) {
      const item = mapPodcastIndexFeed(raw);
      if (item) mapped.push(item);
    }
    return mapped;
  } catch {
    return [];
  }
}

async function lookupProxyByFeedUrl(
  feedUrl: string,
  signal?: AbortSignal
): Promise<DirectoryPodcast | null> {
  try {
    const base = getNotesApiUrl();
    const url = `${base}/directory/byfeedurl?url=${encodeURIComponent(feedUrl)}`;
    const res = await fetchWithTimeout(
      url,
      { headers: { Accept: 'application/json' } },
      6_000,
      signal
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      available?: boolean;
      feed?: PodcastIndexFeedRaw | PodcastIndexFeedRaw[];
      feeds?: PodcastIndexFeedRaw[];
    };
    if (data.available === false) return null;
    const raw = Array.isArray(data.feed)
      ? data.feed[0]
      : (data.feed ?? (Array.isArray(data.feeds) ? data.feeds[0] : undefined));
    return raw ? mapPodcastIndexFeed(raw) : null;
  } catch {
    return null;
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
 * Fetches live Trending / Top Podcasts:
 *  - Podcast Index `/podcasts/trending` (or optional zero-key server proxy) when available
 *  - Apple Podcasts Marketing Tools v2 JSON + iTunes Top Charts fallback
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
  const safeCountry = /^[a-z]{2}$/i.test(country) ? country.toLowerCase() : 'us';
  const creds = options?.podcastIndexCreds ?? getEnvPodcastIndexCredentials();

  // Dedicated Video Podcasts chart!
  if (options?.genreKey === 'video') {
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
    return mergeDirectoryResults(STARTER_VIDEO_PODCASTS, discovered, limit);
  }

  // 1. Primary: Podcast Index live Trending when credentials or server proxy are available
  let piResults: DirectoryPodcast[] = [];
  if (creds) {
    try {
      piResults = await fetchPodcastIndexTrending(creds, {
        max: limit,
        cat: options?.podcastIndexCategory,
        signal,
      });
    } catch {
      piResults = [];
    }
  } else {
    piResults = await fetchProxyTrending({
      max: limit,
      cat: options?.podcastIndexCategory,
      signal,
    });
  }

  // 2. Apple Podcasts live charts (modern Marketing Tools v2 for 'All', iTunes RSS for genres)
  let appleResults: DirectoryPodcast[] = [];
  try {
    let ids: string[] = [];
    const fallbackMetaById = new Map<
      string,
      { title?: string; author?: string; art?: string; summary?: string; genre?: string }
    >();

    if (!genreId) {
      // Apple's modern v2 Top Podcasts JSON API (continuously refreshed)
      const v2Url = `https://rss.marketingtools.apple.com/api/v2/${safeCountry}/podcasts/top/${Math.min(50, limit)}/podcasts.json`;
      const v2Res = await fetchWithTimeout(v2Url, {}, 10_000, signal);
      if (v2Res.ok) {
        const v2Data = (await v2Res.json()) as {
          feed?: {
            results?: Array<{
              id?: string;
              name?: string;
              artistName?: string;
              artworkUrl100?: string;
              genres?: Array<{ name?: string }>;
            }>;
          };
        };
        for (const item of v2Data.feed?.results ?? []) {
          if (item.id) {
            ids.push(item.id);
            fallbackMetaById.set(item.id, {
              title: item.name,
              author: item.artistName,
              art: upgradeArtworkResolution(item.artworkUrl100),
              genre: item.genres?.[0]?.name,
            });
          }
        }
      }
    }

    // Genre charts OR fallback if v2 returned nothing
    if (ids.length === 0) {
      const genreSegment = genreId ? `/genre=${genreId}` : '';
      const chartUrl = `https://itunes.apple.com/${safeCountry}/rss/toppodcasts/limit=${limit}${genreSegment}/json`;
      const res = await fetchWithTimeout(chartUrl, {}, 10_000, signal);
      if (res.ok) {
        const data = (await res.json()) as {
          feed?: {
            entry?: Array<{
              id?: { attributes?: { 'im:id'?: string } };
              'im:name'?: { label?: string };
              'im:artist'?: { label?: string };
              'im:image'?: Array<{ label?: string }>;
              summary?: { label?: string };
              category?: { attributes?: { label?: string } };
            }>;
          };
        };
        for (const entry of data.feed?.entry ?? []) {
          const id = entry.id?.attributes?.['im:id'];
          if (!id) continue;
          ids.push(id);
          const imgs = entry['im:image'] ?? [];
          fallbackMetaById.set(id, {
            title: entry['im:name']?.label,
            author: entry['im:artist']?.label,
            art: upgradeArtworkResolution(imgs[imgs.length - 1]?.label),
            summary: entry.summary?.label,
            genre: entry.category?.attributes?.label,
          });
        }
      }
    }

    if (ids.length > 0) {
      const lookupUrl = `https://itunes.apple.com/lookup?id=${ids.slice(0, 50).join(',')}&entity=podcast&country=${encodeURIComponent(safeCountry)}`;
      const lookupRes = await fetchWithTimeout(lookupUrl, {}, 10_000, signal);
      const feedById = new Map<string, ITunesSearchItem>();
      if (lookupRes.ok) {
        const lookupData = (await lookupRes.json()) as { results?: ITunesSearchItem[] };
        for (const item of lookupData.results ?? []) {
          const id = String(item.collectionId ?? item.trackId ?? '');
          if (id && item.feedUrl) feedById.set(id, item);
        }
      }
      for (const id of ids) {
        const resolved = feedById.get(id);
        if (!resolved?.feedUrl) continue;
        const fb = fallbackMetaById.get(id);
        appleResults.push({
          id: `it_${id}`,
          title: resolved.collectionName ?? fb?.title ?? 'Untitled',
          author: resolved.artistName ?? fb?.author ?? '',
          artworkUrl: upgradeArtworkResolution(resolved.artworkUrl600 ?? fb?.art),
          feedUrl: resolved.feedUrl,
          genres:
            resolved.genres?.filter((g) => g !== 'Podcasts') ??
            (fb?.genre ? [fb.genre] : []),
          episodeCount: resolved.trackCount,
          description: fb?.summary,
          explicit: resolved.collectionExplicitness === 'explicit',
          source: 'itunes',
        });
      }
    }
  } catch {
    // Graceful fallback below
  }

  const combined = mergeDirectoryResults(piResults, appleResults, limit);
  return combined.length > 0 ? combined : STARTER_PODCASTS;
}

/**
 * Returns true if a podcast feed URL or its per-show auth settings indicate a private
 * subscriber feed (HTTP Basic Auth or bearer query token like Patreon/Memberful/Supercast).
 * Private feed URLs must NEVER be sent to external third-party directories.
 */
export function isPrivateFeedUrl(
  feedUrl: string,
  settings?: { username?: string; hasPassword?: boolean }
): boolean {
  if (settings?.username?.trim() || settings?.hasPassword) {
    return true;
  }
  const trimmed = feedUrl.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return true;
    if (parsed.search.length > 0) return true;
    return false;
  } catch {
    return trimmed.includes('?') || trimmed.includes('@');
  }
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

  // 1. Podcast Index direct feed URL lookup (or zero-key server proxy)
  if (creds) {
    try {
      const pi = await lookupPodcastIndexByFeedUrl(feedUrl, creds, options?.signal);
      if (pi?.artworkUrl) return upgradeArtworkResolution(pi.artworkUrl);
    } catch {
      // fall through
    }
  } else {
    const proxyHit = await lookupProxyByFeedUrl(feedUrl, options?.signal);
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
  }
): Promise<ValueBlock | undefined> {
  if (isPrivateFeedUrl(feedUrl, options?.settings)) {
    return undefined;
  }
  const creds = options?.podcastIndexCreds ?? getEnvPodcastIndexCredentials();
  if (!creds) {
    const proxyHit = await lookupProxyByFeedUrl(feedUrl, options?.signal);
    return proxyHit?.valueBlock;
  }
  try {
    const pi = await lookupPodcastIndexByFeedUrl(feedUrl, creds, options?.signal);
    return pi?.valueBlock;
  } catch {
    return undefined;
  }
}

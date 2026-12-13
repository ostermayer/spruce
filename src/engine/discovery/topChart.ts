/**
 * Top Podcasts chart: Apple decides the order, Podcast Index supplies the data.
 *
 * `fetchAppleChartRanking` reads Apple's chart for the region and genre. Then
 * `resolvePodcastIndexByItunesIds` and `lookupITunesFeedsById` resolve its ids in parallel,
 * and `buildRankedChart` walks Apple's order, merging each show's rows field by field with
 * Podcast Index first. Podcast Index gets `PODCAST_INDEX_DEADLINE_MS` on either path; Apple
 * data fills whatever it has not answered by then. Network steps return empty results
 * instead of throwing, so a dead source only thins the chart; the caller decides what to
 * show when nothing resolves.
 */

import { DirectoryPodcast } from '../../models/types';
import { getNotesApiUrl } from '../notes/notesModel';
import { normalizeFeedUrl } from '../utils/formatters';
import {
  ITunesSearchItem,
  mapITunesSearchItem,
  normalizeCountryCode,
  UNTITLED_PODCAST_TITLE,
  upgradeArtworkResolution,
} from './appleDirectory';
import {
  createDeadlineSignal,
  fetchJsonWithTimeout,
  lookupPodcastIndexByItunesId,
  itunesIdOf,
  mapPodcastIndexFeedWithIdentity,
  podcastGuidOf,
  PodcastIndexCredentials,
  PodcastIndexFeedRaw,
} from './podcastIndexClient';
import { IdentifiedDirectoryPodcast } from './showIdentity';

/** One show in Apple's chart, with the metadata Apple ships alongside its rank. */
export interface AppleChartEntry {
  itunesId: string;
  title?: string;
  author?: string;
  artworkUrl?: string;
  genre?: string;
  summary?: string;
}

// Apple's v2 chart API answers HTTP 500 above 100 results.
const APPLE_CHART_MAX = 100;
const APPLE_TIMEOUT_MS = 10_000;
// One budget for Podcast Index enrichment, proxy or direct, so Apple data never waits longer.
export const PODCAST_INDEX_DEADLINE_MS = 6_000;
// Keeps a 100-show chart fast without bursting the Podcast Index rate limit.
const PODCAST_INDEX_MAX_IN_FLIGHT = 6;
// Matches both the iTunes Lookup API id cap and the notes-server batch cap.
const ID_BATCH_SIZE = 50;
const ITUNES_ID_PATTERN = /^\d{1,12}$/;

interface AppleV2Result {
  id?: string;
  name?: string;
  artistName?: string;
  artworkUrl100?: string;
  genres?: { name?: string }[];
}

interface ITunesRssEntry {
  id?: { attributes?: { 'im:id'?: string } };
  'im:name'?: { label?: string };
  'im:artist'?: { label?: string };
  'im:image'?: { label?: string }[];
  summary?: { label?: string };
  category?: { attributes?: { label?: string } };
}

type AppleV2Response = { feed?: { results?: AppleV2Result[] } };
type ITunesRssResponse = { feed?: { entry?: ITunesRssEntry | ITunesRssEntry[] } };
type ProxyFeedsResponse = { available?: boolean; feeds?: PodcastIndexFeedRaw[] };

async function fetchJsonOrNull<T>(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T | null> {
  try {
    const init = { headers: { Accept: 'application/json' } };
    const res = await fetchJsonWithTimeout<T>(url, init, timeoutMs, signal);
    return res.ok ? res.data : null;
  } catch {
    return null;
  }
}

function uniqueValidIds(ids: string[]): string[] {
  return Array.from(new Set(ids)).filter((id) => ITUNES_ID_PATTERN.test(id));
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/**
 * Runs `task` over `items` with at most `maxInFlight` running; `task` must not throw.
 * Once `stop` aborts, no queued item starts.
 */
async function forEachWithConcurrency<T>(
  items: T[],
  maxInFlight: number,
  task: (item: T) => Promise<void>,
  stop: AbortSignal
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stop.aborted) await task(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(maxInFlight, items.length) }, worker));
}

function uniqueEntries(entries: (AppleChartEntry | null)[]): AppleChartEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry): entry is AppleChartEntry => {
    if (!entry || seen.has(entry.itunesId)) return false;
    seen.add(entry.itunesId);
    return true;
  });
}

function parseV2Result(item: AppleV2Result): AppleChartEntry | null {
  if (!item.id || !ITUNES_ID_PATTERN.test(item.id)) return null;
  return {
    itunesId: item.id,
    title: item.name,
    author: item.artistName,
    artworkUrl: upgradeArtworkResolution(item.artworkUrl100) || undefined,
    genre: item.genres?.[0]?.name,
  };
}

function parseRssEntry(entry: ITunesRssEntry): AppleChartEntry | null {
  const itunesId = entry.id?.attributes?.['im:id'];
  if (!itunesId || !ITUNES_ID_PATTERN.test(itunesId)) return null;
  const images = entry['im:image'] ?? [];
  return {
    itunesId,
    title: entry['im:name']?.label,
    author: entry['im:artist']?.label,
    artworkUrl: upgradeArtworkResolution(images[images.length - 1]?.label) || undefined,
    summary: entry.summary?.label,
    genre: entry.category?.attributes?.label,
  };
}

async function fetchAppleV2Chart(
  count: number,
  country: string,
  signal?: AbortSignal
): Promise<AppleChartEntry[]> {
  const url = `https://rss.marketingtools.apple.com/api/v2/${country}/podcasts/top/${count}/podcasts.json`;
  const data = await fetchJsonOrNull<AppleV2Response>(url, APPLE_TIMEOUT_MS, signal);
  return uniqueEntries((data?.feed?.results ?? []).map(parseV2Result));
}

async function fetchITunesRssChart(
  genreId: number | undefined,
  count: number,
  country: string,
  signal?: AbortSignal
): Promise<AppleChartEntry[]> {
  const genreSegment = genreId ? `/genre=${genreId}` : '';
  const url = `https://itunes.apple.com/${country}/rss/toppodcasts/limit=${count}${genreSegment}/json`;
  const data = await fetchJsonOrNull<ITunesRssResponse>(url, APPLE_TIMEOUT_MS, signal);
  // The legacy RSS JSON collapses a one-entry chart into a bare object.
  const raw = data?.feed?.entry;
  const entries = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return uniqueEntries(entries.map(parseRssEntry));
}

/**
 * Apple's chart in rank order, de-duplicated by id. The overall chart reads the v2 JSON API
 * and falls back to the legacy iTunes RSS chart; genre charts exist only in the RSS chart.
 */
export async function fetchAppleChartRanking(
  genreId: number | undefined,
  limit: number,
  country: string,
  signal?: AbortSignal
): Promise<AppleChartEntry[]> {
  const count = Math.max(1, Math.min(APPLE_CHART_MAX, Math.trunc(limit) || 1));
  const safeCountry = normalizeCountryCode(country);
  if (!genreId) {
    const top = await fetchAppleV2Chart(count, safeCountry, signal);
    if (top.length > 0) return top;
  }
  return fetchITunesRssChart(genreId, count, safeCountry, signal);
}

async function fetchProxyFeedsByItunesIds(
  ids: string[],
  signal?: AbortSignal
): Promise<PodcastIndexFeedRaw[]> {
  const url = `${getNotesApiUrl()}/directory/byitunesid?ids=${ids.join(',')}`;
  const data = await fetchJsonOrNull<ProxyFeedsResponse>(url, PODCAST_INDEX_DEADLINE_MS, signal);
  if (!data || data.available === false || !Array.isArray(data.feeds)) return [];
  return data.feeds;
}

async function resolveViaProxy(
  ids: string[],
  signal?: AbortSignal
): Promise<Map<string, IdentifiedDirectoryPodcast>> {
  const batches = await Promise.all(
    chunk(ids, ID_BATCH_SIZE).map((batch) => fetchProxyFeedsByItunesIds(batch, signal))
  );
  const found = new Map<string, IdentifiedDirectoryPodcast>();
  for (const raw of batches.flat()) {
    const item = mapPodcastIndexFeedWithIdentity(raw);
    if (item && raw.itunesId != null) found.set(String(raw.itunesId), item);
  }
  return found;
}

/** Looks up each id until the shared deadline, which also aborts lookups still in flight. */
async function resolveDirect(
  ids: string[],
  creds: PodcastIndexCredentials,
  signal?: AbortSignal
): Promise<Map<string, IdentifiedDirectoryPodcast>> {
  const found = new Map<string, IdentifiedDirectoryPodcast>();
  const deadline = createDeadlineSignal(PODCAST_INDEX_DEADLINE_MS, signal);
  const lookUp = async (id: string) => {
    try {
      // Each lookup rejects the moment the deadline aborts, body read included.
      const item = await lookupPodcastIndexByItunesId(id, creds, deadline.signal);
      if (item) found.set(id, item);
    } catch {
      // One unreachable show must not sink the chart; iTunes data covers it.
    }
  };
  try {
    await forEachWithConcurrency(ids, PODCAST_INDEX_MAX_IN_FLIGHT, lookUp, deadline.signal);
  } finally {
    deadline.dispose();
  }
  return found;
}

/**
 * Podcast Index rows keyed by Apple id: direct API calls with credentials, else one batched
 * call through the Spruce notes-server proxy. Never throws; misses are simply absent.
 */
export async function resolvePodcastIndexByItunesIds(
  ids: string[],
  options: { creds?: PodcastIndexCredentials; signal?: AbortSignal }
): Promise<Map<string, IdentifiedDirectoryPodcast>> {
  const validIds = uniqueValidIds(ids);
  if (validIds.length === 0) return new Map();
  return options.creds
    ? resolveDirect(validIds, options.creds, options.signal)
    : resolveViaProxy(validIds, options.signal);
}

async function fetchITunesLookup(
  ids: string[],
  country: string,
  signal?: AbortSignal
): Promise<ITunesSearchItem[]> {
  const url = `https://itunes.apple.com/lookup?id=${ids.join(',')}&entity=podcast&country=${country}`;
  const data = await fetchJsonOrNull<{ results?: ITunesSearchItem[] }>(url, APPLE_TIMEOUT_MS, signal);
  return data?.results ?? [];
}

/** iTunes Lookup rows (with feed URLs) keyed by Apple id. Never throws. */
export async function lookupITunesFeedsById(
  ids: string[],
  country: string,
  signal?: AbortSignal
): Promise<Map<string, DirectoryPodcast>> {
  const safeCountry = normalizeCountryCode(country);
  const batches = await Promise.all(
    chunk(uniqueValidIds(ids), ID_BATCH_SIZE).map((batch) =>
      fetchITunesLookup(batch, safeCountry, signal)
    )
  );
  const found = new Map<string, DirectoryPodcast>();
  for (const item of batches.flat()) {
    const id = String(item.collectionId ?? item.trackId ?? '');
    const mapped = mapITunesSearchItem(item);
    if (id && mapped) found.set(id, mapped);
  }
  return found;
}

function firstText(...values: (string | undefined)[]): string | undefined {
  return values.find((value) => value?.trim());
}

function firstNonEmpty(...lists: (string[] | undefined)[]): string[] {
  return lists.find((list) => list && list.length > 0) ?? [];
}

/** A row's title, or undefined when its mapper had none and used the placeholder. */
function knownTitle(row: DirectoryPodcast | undefined): string | undefined {
  return row?.title === UNTITLED_PODCAST_TITLE ? undefined : row?.title;
}

/** Apple's feed for the show when Podcast Index lists the show under another feed. */
function alternateChartFeeds(
  base: DirectoryPodcast,
  itunes: DirectoryPodcast | undefined
): string[] {
  if (!itunes?.feedUrl) return [];
  return normalizeFeedUrl(itunes.feedUrl) === normalizeFeedUrl(base.feedUrl)
    ? []
    : [itunes.feedUrl];
}

/**
 * The Podcast Index row for a chart entry, unless it names another Apple id: a lookup by
 * one id can answer with a feed that carries another, and that feed is another show.
 */
function sameShowPodcastIndexRow(
  itunesId: string | undefined,
  pi: IdentifiedDirectoryPodcast | undefined
): IdentifiedDirectoryPodcast | undefined {
  const piItunesId = itunesIdOf(pi?.itunesId);
  return piItunesId && piItunesId !== itunesId ? undefined : pi;
}

/**
 * One chart row, merged field by field: Podcast Index wins where it has a value, then the
 * iTunes Lookup row, then Apple's chart entry. Placeholders apply only when all three are
 * empty. The feed comes from the Podcast Index row when there is one; the row keeps
 * Apple's id and feed too, so a show added through either feed reads as added. A Podcast
 * Index row that names another Apple id is left out.
 */
function mergeChartRow(
  entry: AppleChartEntry,
  piFound: IdentifiedDirectoryPodcast | undefined,
  itunes: DirectoryPodcast | undefined
): IdentifiedDirectoryPodcast | null {
  const itunesId = itunesIdOf(entry.itunesId);
  const pi = sameShowPodcastIndexRow(itunesId, piFound);
  const base = pi ?? itunes;
  if (!base) return null;
  const entryGenres = entry.genre ? [entry.genre] : undefined;
  const alternateFeedUrls = alternateChartFeeds(base, itunes);
  // The Podcast Index row was found by this iTunes id, so its GUID is the same show's.
  const podcastGuid = podcastGuidOf(pi?.podcastGuid);
  // Without its own Apple id, the Podcast Index feed carried only its GUID; the id is Apple's.
  const ownIds = pi && !itunesIdOf(pi.itunesId) ? { podcastGuid } : undefined;
  return {
    ...base,
    ...(itunesId ? { itunesId } : {}),
    ...(podcastGuid ? { podcastGuid } : {}),
    ...(ownIds ? { ownIds } : {}),
    ...(alternateFeedUrls.length > 0 ? { alternateFeedUrls } : {}),
    title: firstText(knownTitle(pi), knownTitle(itunes), entry.title) ?? UNTITLED_PODCAST_TITLE,
    author: firstText(pi?.author, itunes?.author, entry.author) ?? '',
    artworkUrl: upgradeArtworkResolution(
      firstText(pi?.artworkUrl, itunes?.artworkUrl, entry.artworkUrl)
    ),
    description: firstText(pi?.description, itunes?.description, entry.summary),
    genres: firstNonEmpty(pi?.genres, itunes?.genres, entryGenres),
    episodeCount: pi?.episodeCount ?? itunes?.episodeCount,
  };
}

/**
 * Pure: Apple's order with the best data per show, merged by `mergeChartRow`. Shows with
 * neither a Podcast Index nor an iTunes row are skipped, and a feed listed twice keeps its
 * higher rank.
 */
export function buildRankedChart(
  ranking: AppleChartEntry[],
  piById: Map<string, IdentifiedDirectoryPodcast>,
  itunesById: Map<string, DirectoryPodcast>,
  limit: number
): IdentifiedDirectoryPodcast[] {
  const chart: IdentifiedDirectoryPodcast[] = [];
  const seenFeeds = new Set<string>();
  for (const entry of ranking) {
    if (chart.length >= limit) break;
    const row = mergeChartRow(entry, piById.get(entry.itunesId), itunesById.get(entry.itunesId));
    if (!row) continue;
    const feedKey = normalizeFeedUrl(row.feedUrl);
    if (seenFeeds.has(feedKey)) continue;
    seenFeeds.add(feedKey);
    chart.push(row);
  }
  return chart;
}

/**
 * Official Podcast Index API v1.0 Client (https://api.podcastindex.org).
 *
 * Implements RFC 3174 SHA-1 request signing in pure TypeScript (zero Node-only
 * crypto dependency — runs identically on iOS Hermes, Android Hermes, and Node):
 *   - User-Agent: SprucePodcastPlayer/1.0 (https://github.com/ostermayer/spruce)
 *   - X-Auth-Key: <API Key>
 *   - X-Auth-Date: <Unix seconds>
 *   - Authorization: sha1(apiKey + apiSecret + unixTime)
 */

import { DirectoryPodcast } from '../../models/types';
import { parseValueBlockFromPodcastIndexJson } from '../v4v/value4value';
import { UNTITLED_PODCAST_TITLE } from './appleDirectory';
// Type only: `showIdentity` imports this module's hashing at run time.
import type { IdentifiedDirectoryPodcast } from './showIdentity';

export interface PodcastIndexCredentials {
  apiKey: string;
  apiSecret: string;
}

const API_BASE = 'https://api.podcastindex.org/api/1.0';
const USER_AGENT = 'SprucePodcastPlayer/1.0 (https://spruceapp.fm)';
export const DISCOVERY_TIMEOUT_MS = 10_000;

/** An abort signal with its deadline timer and parent link. */
export interface DeadlineSignal {
  signal: AbortSignal;
  /** Aborts now, before the deadline. */
  abort: () => void;
  /** Stops the timer and the parent link; work still using the signal carries on. */
  dispose: () => void;
}

/**
 * A signal that aborts when `parent` aborts or after `timeoutMs`, whichever comes first.
 * Call `dispose` once the guarded work settles.
 */
export function createDeadlineSignal(timeoutMs: number, parent?: AbortSignal): DeadlineSignal {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  return {
    signal: controller.signal,
    abort,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abort);
    },
  };
}

/** A parsed JSON answer; only a 2xx status carries `data`. */
export type JsonResponse<T> = { ok: true; status: number; data: T } | { ok: false; status: number };

function abortError(): Error {
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  return error;
}

/** Settles like `work`, but rejects as soon as `signal` aborts. */
function rejectOnAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Runs `work` under one deadline that aborts with `externalSignal` or after `timeoutMs`.
 * Racing the abort also bounds steps it cannot reach, such as a body that stalls after its
 * headers. A timeout rejects as "Request timed out"; a caller's abort rejects as an abort.
 */
async function withDeadline<T>(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const deadline = createDeadlineSignal(timeoutMs, externalSignal);
  try {
    return await rejectOnAbort(work(deadline.signal), deadline.signal);
  } catch (err) {
    if (deadline.signal.aborted && !externalSignal?.aborted) {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    deadline.dispose();
  }
}

/** Fetches `url`; the deadline ends with the headers. To read JSON use `fetchJsonWithTimeout`. */
export function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = DISCOVERY_TIMEOUT_MS,
  externalSignal?: AbortSignal
): Promise<Response> {
  return withDeadline(timeoutMs, externalSignal, (signal) => fetch(url, { ...init, signal }));
}

/** Fetches and parses JSON under one deadline that lasts until the whole body is read. */
export function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit = {},
  timeoutMs = DISCOVERY_TIMEOUT_MS,
  externalSignal?: AbortSignal
): Promise<JsonResponse<T>> {
  return withDeadline(timeoutMs, externalSignal, async (signal): Promise<JsonResponse<T>> => {
    const res = await fetch(url, { ...init, signal });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, status: res.status, data: (await res.json()) as T };
  });
}

// Pure-JS UTF-8 encoder + RFC 3174 SHA-1 (no Node `crypto` dependency)
export function utf8ToBytes(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return new Uint8Array(bytes);
}

function rotl(n: number, bits: number): number {
  return ((n << bits) | (n >>> (32 - bits))) >>> 0;
}

export function sha1Hex(input: string): string {
  return sha1HexOfBytes(utf8ToBytes(input));
}

/** SHA-1 of raw bytes; name-based UUIDs hash a binary namespace before the name. */
export function sha1HexOfBytes(msg: Uint8Array): string {
  const bitLenHi = Math.floor((msg.length * 8) / 0x100000000);
  const bitLenLo = (msg.length * 8) >>> 0;

  // Pad with 0x80, zeros to 56 mod 64, then 64-bit big-endian bit length
  const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(msg);
  padded[msg.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;

  const w = new Uint32Array(80);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i++) {
      w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i++) {
      let f = 0;
      let k = 0;
      if (i < 20) {
        f = ((b & c) | (~b & d)) >>> 0;
        k = 0x5a827999;
      } else if (i < 40) {
        f = (b ^ c ^ d) >>> 0;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = ((b & c) | (b & d) | (c & d)) >>> 0;
        k = 0x8f1bbcdc;
      } else {
        f = (b ^ c ^ d) >>> 0;
        k = 0xca62c1d6;
      }

      const temp = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  return [h0, h1, h2, h3, h4]
    .map((h) => h.toString(16).padStart(8, '0'))
    .join('');
}

export function buildPodcastIndexHeaders(
  creds: PodcastIndexCredentials,
  nowEpochSec = Math.floor(Date.now() / 1000)
): Record<string, string> {
  const apiDate = String(nowEpochSec);
  const authHash = sha1Hex(`${creds.apiKey}${creds.apiSecret}${apiDate}`);
  return {
    'User-Agent': USER_AGENT,
    Accept: 'application/json',
    'X-Auth-Key': creds.apiKey,
    'X-Auth-Date': apiDate,
    Authorization: authHash,
  };
}

export interface PodcastIndexFeedRaw {
  id?: number;
  podcastGuid?: string;
  title?: string;
  url?: string;
  originalUrl?: string;
  author?: string;
  ownerName?: string;
  description?: string;
  artwork?: string;
  image?: string;
  categories?: Record<string, string> | null;
  episodeCount?: number;
  explicit?: boolean;
  newestItemPublishTime?: number;
  medium?: string;
  dead?: number;
  itunesId?: number | null;
  value?: unknown;
}

export function mapPodcastIndexFeed(raw: PodcastIndexFeedRaw): DirectoryPodcast | null {
  const feedUrl = (raw.url || raw.originalUrl || '').trim();
  if (!feedUrl || !/^https?:\/\//i.test(feedUrl)) return null;
  if (raw.dead === 1) return null;

  const genres = raw.categories
    ? Object.values(raw.categories).filter((v): v is string => Boolean(v && v.trim()))
    : [];

  const artworkUrl = (raw.artwork || raw.image || '').trim();
  const medium = (raw.medium || '').toLowerCase();
  const hasVideo =
    medium === 'video' ||
    medium === 'film' ||
    genres.some((g) => g.toLowerCase().includes('video'));
  const valueBlock = parseValueBlockFromPodcastIndexJson(raw.value);

  return {
    id: `pi_${raw.id ?? feedUrl}`,
    title: raw.title?.trim() || UNTITLED_PODCAST_TITLE,
    author: raw.author?.trim() || raw.ownerName?.trim() || '',
    artworkUrl,
    feedUrl,
    genres,
    episodeCount: typeof raw.episodeCount === 'number' ? raw.episodeCount : undefined,
    description: raw.description?.trim() || undefined,
    explicit: Boolean(raw.explicit),
    hasVideo,
    ...(valueBlock ? { valueBlock } : {}),
    newestItemPublishTime:
      typeof raw.newestItemPublishTime === 'number' && raw.newestItemPublishTime > 0
        ? raw.newestItemPublishTime * 1000
        : undefined,
    source: 'podcastindex',
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID_RE = /^[0-]+$/;

/**
 * A Podcasting 2.0 GUID in lowercase, or none. Directories fill the field with placeholders
 * ("unknown", the nil UUID), and one placeholder shared by many shows would tie them
 * together, so only a real UUID counts.
 */
export function podcastGuidOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const guid = value.trim().toLowerCase();
  return UUID_RE.test(guid) && !NIL_UUID_RE.test(guid) ? guid : undefined;
}

// Apple ids are positive integers; twelve digits leave ample room above today's ten.
const ITUNES_ID_RE = /^[1-9]\d{0,11}$/;

/** An iTunes id as a positive integer string, or none: junk such as `0` never names a show. */
export function itunesIdOf(value: unknown): string | undefined {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  return ITUNES_ID_RE.test(text) ? text : undefined;
}

/** Maps a Podcast Index feed and keeps its GUID and iTunes id for cross-directory dedupe. */
export function mapPodcastIndexFeedWithIdentity(
  raw: PodcastIndexFeedRaw
): IdentifiedDirectoryPodcast | null {
  const mapped = mapPodcastIndexFeed(raw);
  if (!mapped) return null;
  const itunesId = itunesIdOf(raw.itunesId);
  const podcastGuid = podcastGuidOf(raw.podcastGuid);
  return {
    ...mapped,
    ...(itunesId ? { itunesId } : {}),
    ...(podcastGuid ? { podcastGuid } : {}),
  };
}

/** Maps a Podcast Index `feeds` array with each show's ids, dropping rows with no usable feed URL. */
export function mapPodcastIndexFeeds(
  feeds: PodcastIndexFeedRaw[] | undefined
): IdentifiedDirectoryPodcast[] {
  return (feeds ?? [])
    .map(mapPodcastIndexFeedWithIdentity)
    .filter((item): item is IdentifiedDirectoryPodcast => item !== null);
}

type PodcastIndexFeedsBody = { feeds?: PodcastIndexFeedRaw[] };

export async function searchPodcastIndex(
  query: string,
  creds: PodcastIndexCredentials,
  options?: { limit?: number; signal?: AbortSignal; similar?: boolean }
): Promise<IdentifiedDirectoryPodcast[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const max = Math.max(1, Math.min(60, options?.limit ?? 30));
  const similar = options?.similar !== false ? '&similar=true' : '';
  const url = `${API_BASE}/search/byterm?q=${encodeURIComponent(trimmed)}&max=${max}${similar}`;

  const res = await fetchJsonWithTimeout<PodcastIndexFeedsBody>(
    url,
    {
      method: 'GET',
      headers: buildPodcastIndexHeaders(creds),
    },
    DISCOVERY_TIMEOUT_MS,
    options?.signal
  );

  if (!res.ok) {
    throw new Error(`Podcast Index search failed (HTTP ${res.status})`);
  }
  return mapPodcastIndexFeeds(res.data.feeds);
}

export async function fetchPodcastIndexTrending(
  creds: PodcastIndexCredentials,
  options?: { max?: number; cat?: string; lang?: string; signal?: AbortSignal }
): Promise<IdentifiedDirectoryPodcast[]> {
  const max = Math.max(1, Math.min(60, options?.max ?? 30));
  const params = new URLSearchParams({ max: String(max) });
  if (options?.cat) params.set('cat', options.cat);
  if (options?.lang) params.set('lang', options.lang);

  const url = `${API_BASE}/podcasts/trending?${params.toString()}`;
  const res = await fetchJsonWithTimeout<PodcastIndexFeedsBody>(
    url,
    {
      method: 'GET',
      headers: buildPodcastIndexHeaders(creds),
    },
    DISCOVERY_TIMEOUT_MS,
    options?.signal
  );

  if (!res.ok) {
    throw new Error(`Podcast Index trending failed (HTTP ${res.status})`);
  }
  return mapPodcastIndexFeeds(res.data.feeds);
}

/**
 * Fetches one Podcast Index `{ feed }` lookup. A miss is null: Podcast Index answers a
 * known-but-empty lookup with `feed: []`, and an unknown feed with HTTP 404/410.
 * Transient HTTP errors (429 rate-limit, 5xx, auth failures) throw so callers never
 * negative-cache an outage as a definitive miss.
 */
async function fetchSinglePodcastIndexFeed(
  url: string,
  creds: PodcastIndexCredentials,
  signal?: AbortSignal
): Promise<IdentifiedDirectoryPodcast | null> {
  const res = await fetchJsonWithTimeout<{ feed?: PodcastIndexFeedRaw | PodcastIndexFeedRaw[] }>(
    url,
    {
      method: 'GET',
      headers: buildPodcastIndexHeaders(creds),
    },
    DISCOVERY_TIMEOUT_MS,
    signal
  );
  if (!res.ok) {
    if (res.status === 404 || res.status === 410) return null;
    throw new Error(`Podcast Index lookup failed (HTTP ${res.status})`);
  }

  const { feed } = res.data;
  const raw = Array.isArray(feed) ? feed[0] : feed;
  // With its ids, so a chart row built from it keeps the show's GUID.
  return raw ? mapPodcastIndexFeedWithIdentity(raw) : null;
}

export async function lookupPodcastIndexByFeedUrl(
  feedUrl: string,
  creds: PodcastIndexCredentials,
  signal?: AbortSignal
): Promise<DirectoryPodcast | null> {
  const url = `${API_BASE}/podcasts/byfeedurl?url=${encodeURIComponent(feedUrl)}`;
  return fetchSinglePodcastIndexFeed(url, creds, signal);
}

export async function lookupPodcastIndexByItunesId(
  itunesId: string,
  creds: PodcastIndexCredentials,
  signal?: AbortSignal
): Promise<IdentifiedDirectoryPodcast | null> {
  const url = `${API_BASE}/podcasts/byitunesid?id=${encodeURIComponent(itunesId)}`;
  return fetchSinglePodcastIndexFeed(url, creds, signal);
}

export async function testPodcastIndexCredentials(
  creds: PodcastIndexCredentials
): Promise<{ ok: boolean; message: string }> {
  if (!creds.apiKey.trim() || !creds.apiSecret.trim()) {
    return { ok: false, message: 'Enter both your Podcast Index API Key and API Secret.' };
  }
  try {
    const res = await fetchJsonWithTimeout<{ status?: string; count?: number }>(
      `${API_BASE}/podcasts/trending?max=1`,
      {
        method: 'GET',
        headers: buildPodcastIndexHeaders({
          apiKey: creds.apiKey.trim(),
          apiSecret: creds.apiSecret.trim(),
        }),
      },
      DISCOVERY_TIMEOUT_MS
    );
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        message: 'Authentication failed (HTTP 401). Double-check your Podcast Index API Key & Secret.',
      };
    }
    if (!res.ok) {
      return { ok: false, message: `Podcast Index returned HTTP ${res.status}.` };
    }
    if (res.data.status === 'true') {
      return {
        ok: true,
        message: 'Connected to Podcast Index API v1.0! Live search, trending charts, and artwork lookup are active.',
      };
    }
    return { ok: false, message: 'Unexpected response from Podcast Index.' };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Network error connecting to Podcast Index.',
    };
  }
}

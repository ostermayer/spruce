/**
 * Binary client and cache contract for `dai-track-v1` (Revision 2 / ADR-051).
 *
 * Pure fetch + SHA-256 / `timelineDigest` verification (zero RN/Expo imports) so Node tests run
 * the full protocol directly. The Expo `Paths.cache/dai-tracks/` store wrapper lives in
 * `daiTrackCache.ts` so this module stays pure.
 *
 * Privacy & security invariants:
 *  - Free, unauthenticated `GET /api/notes/dai-track/:episodeKey/:trackSha256` with ZERO wallet
 *    or `Authorization` headers.
 *  - `redirect: 'error'` prevents cross-host redirects.
 *  - Hard `DAI_TRACK_MAX_BYTES` (700,000 B) and exact `descriptor.bytes` enforcement before decode.
 *  - Full `decodeDaiTrack` SHA-256 + `timelineDigest` verification before accepting any payload.
 */

import {
  DAI_TRACK_MAX_BYTES,
  DaiTrackDescriptor,
  DecodedDaiTrack,
  decodeDaiTrack,
  parseDaiTrackDescriptor,
} from '../playback/daiTrackFormat';
import { getNotesApiUrl, isValidEpisodeKey } from './notesModel';

const HEX64_RE = /^[0-9a-f]{64}$/;
export const DAI_TRACK_FETCH_TIMEOUT_MS = 20_000;

export interface BinaryFetchResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type BinaryFetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    redirect?: 'error' | 'follow' | 'manual';
    signal?: AbortSignal;
  }
) => Promise<BinaryFetchResponseLike>;

export type DaiTrackFetchOutcome =
  | { status: 'ok'; track: DecodedDaiTrack; bytes: Uint8Array }
  /** Track expired, disabled, or rejected by server (400/404/410/503): do not retry, fall back to v1. */
  | { status: 'unavailable'; httpStatus: number }
  /** Transient network, timeout, rate-limit (429), or 5xx error: may retry later. */
  | { status: 'retryable'; httpStatus?: number }
  /** Payload failed size, format, SHA-256, or `timelineDigest` verification: never trust. */
  | { status: 'invalid' }
  /** Aborted because caller stopped (app suspended / file deleted). */
  | { status: 'cancelled' };

export interface DaiTrackCacheStore {
  read(episodeKey: string, sha256: string): Promise<Uint8Array | null>;
  write(episodeKey: string, sha256: string, bytes: Uint8Array): Promise<void>;
  remove(episodeKey: string, sha256: string): Promise<void>;
}

const TERMINAL_UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([400, 404, 405, 410, 503]);

/** Builds the canonical binary track URL, or null when either parameter is invalid. */
export function daiTrackUrl(episodeKey: string, sha256: string, apiBaseUrl?: string): string | null {
  if (!isValidEpisodeKey(episodeKey) || !HEX64_RE.test(sha256)) return null;
  const base = getNotesApiUrl(apiBaseUrl).replace(/\/+$/, '');
  return `${base}/dai-track/${episodeKey}/${sha256}`;
}

/**
 * Fetches and verifies a `dai-track-v1` blob against `descriptor` and `expectedTimelineDigest`.
 * Never throws; classifies every outcome for retry vs v1 fallback.
 */
export async function fetchDaiTrackBlob(params: {
  episodeKey: string;
  descriptor: DaiTrackDescriptor;
  expectedTimelineDigest: string;
  apiBaseUrl?: string;
  fetchImpl?: BinaryFetchLike;
  timeoutMs?: number;
  shouldStop?: () => boolean;
}): Promise<DaiTrackFetchOutcome> {
  if (params.shouldStop?.()) return { status: 'cancelled' };
  const validDesc = parseDaiTrackDescriptor(params.descriptor);
  if (!validDesc || !HEX64_RE.test(params.expectedTimelineDigest)) return { status: 'invalid' };
  if (validDesc.timelineDigest !== params.expectedTimelineDigest) return { status: 'invalid' };
  const url = daiTrackUrl(params.episodeKey, validDesc.sha256, params.apiBaseUrl);
  if (!url) return { status: 'invalid' };

  const fetchFn: BinaryFetchLike | undefined =
    params.fetchImpl ?? (typeof fetch === 'function' ? (fetch as unknown as BinaryFetchLike) : undefined);
  if (!fetchFn) return { status: 'retryable' };

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timeoutMs = Math.max(1000, params.timeoutMs ?? DAI_TRACK_FETCH_TIMEOUT_MS);
  let timedOut = false;
  const timer = controller
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
    : null;

  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/octet-stream' },
      redirect: 'error',
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (params.shouldStop?.()) return { status: 'cancelled' };

    if (!res.ok) {
      if (TERMINAL_UNAVAILABLE_STATUSES.has(res.status)) {
        return { status: 'unavailable', httpStatus: res.status };
      }
      return { status: 'retryable', httpStatus: res.status };
    }

    const contentLenHeader = res.headers?.get('content-length');
    if (contentLenHeader) {
      const parsedLen = Number(contentLenHeader.trim());
      if (!Number.isInteger(parsedLen) || parsedLen <= 0 || parsedLen > DAI_TRACK_MAX_BYTES || parsedLen !== validDesc.bytes) {
        return { status: 'invalid' };
      }
    }

    const buf = await res.arrayBuffer();
    if (params.shouldStop?.()) return { status: 'cancelled' };
    const bytes = new Uint8Array(buf);
    if (bytes.byteLength > DAI_TRACK_MAX_BYTES || bytes.byteLength !== validDesc.bytes) {
      return { status: 'invalid' };
    }

    const decoded = decodeDaiTrack(bytes, {
      sha256: validDesc.sha256,
      timelineDigest: params.expectedTimelineDigest,
    });
    if (!decoded) return { status: 'invalid' };
    return { status: 'ok', track: decoded, bytes };
  } catch {
    if (params.shouldStop?.() && !timedOut) return { status: 'cancelled' };
    return { status: 'retryable' };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Loads a verified track from local cache first, or fetches + verifies + caches it when absent.
 * Removes any corrupt cache entry automatically.
 */
export async function loadOrFetchDaiTrack(params: {
  episodeKey: string;
  descriptor: DaiTrackDescriptor;
  expectedTimelineDigest: string;
  cache?: DaiTrackCacheStore;
  mayFetchNetwork: () => boolean;
  apiBaseUrl?: string;
  fetchImpl?: BinaryFetchLike;
  timeoutMs?: number;
  shouldStop?: () => boolean;
}): Promise<DaiTrackFetchOutcome | { status: 'deferred' }> {
  const validDesc = parseDaiTrackDescriptor(params.descriptor);
  if (!validDesc || !HEX64_RE.test(params.expectedTimelineDigest)) return { status: 'invalid' };
  if (validDesc.timelineDigest !== params.expectedTimelineDigest) return { status: 'invalid' };
  if (params.shouldStop?.()) return { status: 'cancelled' };

  if (params.cache) {
    const cachedBytes = await params.cache.read(params.episodeKey, validDesc.sha256).catch(() => null);
    if (cachedBytes) {
      if (cachedBytes.byteLength === validDesc.bytes && cachedBytes.byteLength <= DAI_TRACK_MAX_BYTES) {
        const decoded = decodeDaiTrack(cachedBytes, {
          sha256: validDesc.sha256,
          timelineDigest: params.expectedTimelineDigest,
        });
        if (decoded) {
          return { status: 'ok', track: decoded, bytes: cachedBytes };
        }
      }
      await params.cache.remove(params.episodeKey, validDesc.sha256).catch(() => {});
    }
  }

  if (params.shouldStop?.()) return { status: 'cancelled' };
  if (!params.mayFetchNetwork()) return { status: 'deferred' };

  const fetched = await fetchDaiTrackBlob({
    episodeKey: params.episodeKey,
    descriptor: validDesc,
    expectedTimelineDigest: params.expectedTimelineDigest,
    apiBaseUrl: params.apiBaseUrl,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
    shouldStop: params.shouldStop,
  });

  if (fetched.status === 'ok' && params.cache) {
    await params.cache.write(params.episodeKey, validDesc.sha256, fetched.bytes).catch(() => {});
  }
  return fetched;
}

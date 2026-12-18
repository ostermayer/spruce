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

export interface BinaryBodyReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(reason?: unknown): Promise<void>;
}

export interface BinaryFetchResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: { getReader(): BinaryBodyReaderLike; cancel?(reason?: unknown): Promise<void> } | null;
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
  /** Track expired, disabled, or rejected by server (400/404/405/410 or explicit disabled 503): do not retry, fall back to v1. */
  | { status: 'unavailable'; httpStatus: number }
  /** Transient network, timeout, rate-limit (429), or 5xx/busy (503) error: may retry later. */
  | { status: 'retryable'; httpStatus?: number; retryAfterSec?: number }
  /** Payload failed size, format, SHA-256, or `timelineDigest` verification: never trust. */
  | { status: 'invalid' }
  /** Aborted because caller stopped (app suspended / file deleted). */
  | { status: 'cancelled' };

export interface DaiTrackCacheStore {
  read(episodeKey: string, sha256: string): Promise<Uint8Array | null>;
  write(episodeKey: string, sha256: string, bytes: Uint8Array): Promise<void>;
  remove(episodeKey: string, sha256: string): Promise<void>;
}

const TERMINAL_UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([400, 404, 405, 410]);
const MAX_RETRY_AFTER_SEC = 300;
const MAX_ERROR_JSON_BYTES = 4096;

/** Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) clamped to `[1, 300]` s. */
export function parseRetryAfterSec(header: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs > 0 ? Math.min(MAX_RETRY_AFTER_SEC, Math.max(1, secs)) : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const deltaSec = Math.ceil((dateMs - nowMs) / 1000);
    return deltaSec > 0 ? Math.min(MAX_RETRY_AFTER_SEC, deltaSec) : undefined;
  }
  return undefined;
}

/** Cancels any unread response body stream and aborts the controller so rejected responses cannot buffer uncapped payloads (Round 2, Astra F16). */
export async function discardUnusedBody(
  res: BinaryFetchResponseLike,
  controller: AbortController | null
): Promise<void> {
  if (res.body) {
    try {
      if (typeof res.body.cancel === 'function') {
        await res.body.cancel();
      } else if (typeof res.body.getReader === 'function') {
        await res.body.getReader().cancel();
      }
    } catch {
      // ignore cancel error
    }
  }
  controller?.abort();
}

/** Reads at most `maxBytes` from a small JSON error body without risking unbounded allocation. */
async function readSmallErrorCode(
  res: BinaryFetchResponseLike,
  controller: AbortController | null,
  shouldStop?: () => boolean
): Promise<string | null> {
  const ct = res.headers?.get('content-type')?.toLowerCase() ?? '';
  if (!ct.includes('json')) {
    await discardUnusedBody(res, controller);
    return null;
  }
  const cl = res.headers?.get('content-length');
  if (cl) {
    const n = Number(cl.trim());
    if (!Number.isInteger(n) || n <= 0 || n > MAX_ERROR_JSON_BYTES) {
      await discardUnusedBody(res, controller);
      return null;
    }
  }
  let bytes: Uint8Array | null = null;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const out = new Uint8Array(MAX_ERROR_JSON_BYTES);
    let offset = 0;
    try {
      for (;;) {
        if (shouldStop?.() || controller?.signal.aborted) {
          await reader.cancel().catch(() => {});
          controller?.abort();
          return null;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (offset + value.byteLength > MAX_ERROR_JSON_BYTES) {
          await reader.cancel().catch(() => {});
          controller?.abort();
          return null;
        }
        out.set(value, offset);
        offset += value.byteLength;
      }
      bytes = out.subarray(0, offset);
    } catch {
      await reader.cancel().catch(() => {});
      controller?.abort();
      return null;
    }
  } else {
    try {
      const buf = await res.arrayBuffer();
      if (buf.byteLength > MAX_ERROR_JSON_BYTES) return null;
      bytes = new Uint8Array(buf);
    } catch {
      return null;
    }
  }
  if (!bytes || bytes.byteLength === 0) return null;
  try {
    let text = '';
    for (let i = 0; i < bytes.byteLength; i += 1) text += String.fromCharCode(bytes[i]);
    const parsed = JSON.parse(text) as { error?: unknown; code?: unknown } | null;
    // Server sends `{ error: 'DAI_TRACK_DISABLED' }` / `{ error: 'DAI_AD_LIBRARY_DISABLED' }`; accept `code` too (Round 2, Astra F17 / Neon F3 / Carbon F4 / GLM F3 / DeepSeek F1).
    if (typeof parsed?.error === 'string') return parsed.error;
    if (typeof parsed?.code === 'string') return parsed.code;
    return null;
  } catch {
    return null;
  }
}

/**
 * Classifies a non-2xx binary endpoint response: `400/404/405/410` (and explicit `503` feature-disabled
 * JSON codes) are terminal `unavailable`; `503` busy/transient, `429`, and other `5xx` are `retryable`
 * honoring `Retry-After` (Round 1: Astra F11, GLM F2, DeepSeek F3; Round 2: Astra F15, F16, F17).
 */
export async function classifyBinaryErrorResponse(
  res: BinaryFetchResponseLike,
  disabledCode: string,
  controller: AbortController | null,
  shouldStop?: () => boolean
): Promise<
  | { status: 'unavailable'; httpStatus: number }
  | { status: 'retryable'; httpStatus: number; retryAfterSec?: number }
  | { status: 'cancelled' }
> {
  if (TERMINAL_UNAVAILABLE_STATUSES.has(res.status)) {
    await discardUnusedBody(res, controller);
    return { status: 'unavailable', httpStatus: res.status };
  }
  const retryAfterSec = parseRetryAfterSec(res.headers?.get('retry-after'));
  if (res.status === 503) {
    const code = await readSmallErrorCode(res, controller, shouldStop);
    if (shouldStop?.()) return { status: 'cancelled' };
    if (code === disabledCode) {
      return { status: 'unavailable', httpStatus: 503 };
    }
  } else {
    await discardUnusedBody(res, controller);
  }
  return {
    status: 'retryable',
    httpStatus: res.status,
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
  };
}

/**
 * Reads a binary response body with streaming hard caps before full allocation (Round 1: Astra F14,
 * DeepSeek F2). Aborts immediately if `Content-Length` or streamed bytes exceed `expectedBytes` or
 * `maxBytes`. Falls back to `arrayBuffer()` when the runtime's `fetch` omits `response.body`.
 */
export async function readBoundedBinaryBody(params: {
  res: BinaryFetchResponseLike;
  maxBytes: number;
  expectedBytes: number;
  controller: AbortController | null;
  shouldStop?: () => boolean;
}): Promise<{ status: 'ok'; bytes: Uint8Array } | { status: 'invalid' } | { status: 'cancelled' }> {
  const { res, maxBytes, expectedBytes, controller, shouldStop } = params;
  if (!Number.isInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > maxBytes) {
    controller?.abort();
    return { status: 'invalid' };
  }

  const contentLenHeader = res.headers?.get('content-length');
  if (contentLenHeader) {
    const parsedLen = Number(contentLenHeader.trim());
    if (!Number.isInteger(parsedLen) || parsedLen <= 0 || parsedLen > maxBytes || parsedLen !== expectedBytes) {
      if (res.body && typeof res.body.getReader === 'function') {
        await res.body.getReader().cancel().catch(() => {});
      }
      controller?.abort();
      return { status: 'invalid' };
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const out = new Uint8Array(expectedBytes);
    let offset = 0;
    for (;;) {
      if (shouldStop?.()) {
        await reader.cancel().catch(() => {});
        controller?.abort();
        return { status: 'cancelled' };
      }
      const { done, value } = await reader.read();
      if (shouldStop?.()) {
        await reader.cancel().catch(() => {});
        controller?.abort();
        return { status: 'cancelled' };
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (offset + value.byteLength > expectedBytes || offset + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        controller?.abort();
        return { status: 'invalid' };
      }
      out.set(value, offset);
      offset += value.byteLength;
    }
    if (offset !== expectedBytes) return { status: 'invalid' };
    return { status: 'ok', bytes: out };
  }

  const buf = await res.arrayBuffer();
  if (shouldStop?.()) return { status: 'cancelled' };
  const bytes = new Uint8Array(buf);
  if (bytes.byteLength > maxBytes || bytes.byteLength !== expectedBytes) {
    return { status: 'invalid' };
  }
  return { status: 'ok', bytes };
}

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
    if (params.shouldStop?.()) {
      await discardUnusedBody(res, controller);
      return { status: 'cancelled' };
    }

    if (!res.ok) {
      // Await inside `try` so the abort timeout stays armed while reading a 503 JSON error body (Round 2, Astra F15).
      const classified = await classifyBinaryErrorResponse(res, 'DAI_TRACK_DISABLED', controller, params.shouldStop);
      return timedOut && classified.status === 'cancelled' ? { status: 'retryable', httpStatus: res.status } : classified;
    }

    const body = await readBoundedBinaryBody({
      res,
      maxBytes: DAI_TRACK_MAX_BYTES,
      expectedBytes: validDesc.bytes,
      controller,
      shouldStop: params.shouldStop,
    });
    if (body.status !== 'ok') return body;
    const bytes = body.bytes;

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

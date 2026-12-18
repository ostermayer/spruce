/**
 * Binary client and cache contract for `dai-ads-v1` (Tier B, Revision 2 / ADR-051).
 *
 * Pure fetch + SHA-256 / `bucketId` verification (zero RN/Expo imports) so Node tests run the
 * full protocol directly. Expo `Paths.cache/dai-ads/` storage lives in `daiAdLibraryCache.ts`.
 *
 * Privacy & security invariants:
 *  - Free, unauthenticated `GET /api/notes/dai-ads/:bucketId/:librarySha256` with ZERO wallet
 *    or `Authorization` headers.
 *  - `redirect: 'error'` prevents cross-host redirects.
 *  - Hard `DAI_AD_LIBRARY_MAX_BYTES` (131,072 B / 128 KiB) and exact `descriptor.bytes` cap.
 */

import { decodeDaiAdLibrary, DecodedDaiAdLibrary } from '../playback/daiAdLibrary';
import {
  DAI_AD_LIBRARY_MAX_BYTES,
  DaiAdLibraryDescriptor,
  parseDaiAdLibraryDescriptor,
} from '../playback/daiTrackDescriptors';
import {
  BinaryFetchLike,
  classifyBinaryErrorResponse,
  discardUnusedBody,
  readBoundedBinaryBody,
} from './daiTrackClient';
import { getNotesApiUrl } from './notesModel';

const HEX64_RE = /^[0-9a-f]{64}$/;
export const DAI_AD_LIBRARY_FETCH_TIMEOUT_MS = 15_000;

export type DaiAdLibraryFetchOutcome =
  | { status: 'ok'; library: DecodedDaiAdLibrary; bytes: Uint8Array }
  | { status: 'unavailable'; httpStatus: number }
  | { status: 'retryable'; httpStatus?: number; retryAfterSec?: number }
  | { status: 'invalid' }
  | { status: 'cancelled' };

export interface DaiAdLibraryCacheStore {
  read(bucketId: string, sha256: string): Promise<Uint8Array | null>;
  write(bucketId: string, sha256: string, bytes: Uint8Array): Promise<void>;
  remove(bucketId: string, sha256: string): Promise<void>;
}

/** Builds the canonical binary ad-library URL, or null when either parameter is invalid. */
export function daiAdLibraryUrl(bucketId: string, sha256: string, apiBaseUrl?: string): string | null {
  if (!HEX64_RE.test(bucketId) || !HEX64_RE.test(sha256)) return null;
  const base = getNotesApiUrl(apiBaseUrl).replace(/\/+$/, '');
  return `${base}/dai-ads/${bucketId}/${sha256}`;
}

export async function fetchDaiAdLibraryBlob(params: {
  descriptor: DaiAdLibraryDescriptor;
  apiBaseUrl?: string;
  fetchImpl?: BinaryFetchLike;
  timeoutMs?: number;
  shouldStop?: () => boolean;
}): Promise<DaiAdLibraryFetchOutcome> {
  if (params.shouldStop?.()) return { status: 'cancelled' };
  const valid = parseDaiAdLibraryDescriptor(params.descriptor);
  if (!valid) return { status: 'invalid' };
  const url = daiAdLibraryUrl(valid.bucketId, valid.sha256, params.apiBaseUrl);
  if (!url) return { status: 'invalid' };

  const fetchFn: BinaryFetchLike | undefined =
    params.fetchImpl ?? (typeof fetch === 'function' ? (fetch as unknown as BinaryFetchLike) : undefined);
  if (!fetchFn) return { status: 'retryable' };

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timeoutMs = Math.max(1000, params.timeoutMs ?? DAI_AD_LIBRARY_FETCH_TIMEOUT_MS);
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
      const classified = await classifyBinaryErrorResponse(res, 'DAI_AD_LIBRARY_DISABLED', controller, params.shouldStop);
      return timedOut && classified.status === 'cancelled' ? { status: 'retryable', httpStatus: res.status } : classified;
    }

    const body = await readBoundedBinaryBody({
      res,
      maxBytes: DAI_AD_LIBRARY_MAX_BYTES,
      expectedBytes: valid.bytes,
      controller,
      shouldStop: params.shouldStop,
    });
    if (body.status !== 'ok') return body;
    const bytes = body.bytes;

    const decoded = decodeDaiAdLibrary(bytes, {
      bucketId: valid.bucketId,
      sha256: valid.sha256,
    });
    if (!decoded || decoded.spotCount !== valid.spots) return { status: 'invalid' };
    return { status: 'ok', library: decoded, bytes };
  } catch {
    if (params.shouldStop?.() && !timedOut) return { status: 'cancelled' };
    return { status: 'retryable' };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function loadOrFetchDaiAdLibrary(params: {
  descriptor: DaiAdLibraryDescriptor;
  cache?: DaiAdLibraryCacheStore;
  mayFetchNetwork: () => boolean;
  apiBaseUrl?: string;
  fetchImpl?: BinaryFetchLike;
  timeoutMs?: number;
  shouldStop?: () => boolean;
}): Promise<DaiAdLibraryFetchOutcome | { status: 'deferred' }> {
  const valid = parseDaiAdLibraryDescriptor(params.descriptor);
  if (!valid) return { status: 'invalid' };
  if (params.shouldStop?.()) return { status: 'cancelled' };

  if (params.cache) {
    const cachedBytes = await params.cache.read(valid.bucketId, valid.sha256).catch(() => null);
    if (cachedBytes) {
      if (cachedBytes.byteLength === valid.bytes && cachedBytes.byteLength <= DAI_AD_LIBRARY_MAX_BYTES) {
        const decoded = decodeDaiAdLibrary(cachedBytes, {
          bucketId: valid.bucketId,
          sha256: valid.sha256,
        });
        if (decoded && decoded.spotCount === valid.spots) {
          return { status: 'ok', library: decoded, bytes: cachedBytes };
        }
      }
      await params.cache.remove(valid.bucketId, valid.sha256).catch(() => {});
    }
  }

  if (params.shouldStop?.()) return { status: 'cancelled' };
  if (!params.mayFetchNetwork()) return { status: 'deferred' };

  const fetched = await fetchDaiAdLibraryBlob({
    descriptor: valid,
    apiBaseUrl: params.apiBaseUrl,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
    shouldStop: params.shouldStop,
  });

  if (fetched.status === 'ok' && params.cache) {
    await params.cache.write(valid.bucketId, valid.sha256, fetched.bytes).catch(() => {});
  }
  return fetched;
}

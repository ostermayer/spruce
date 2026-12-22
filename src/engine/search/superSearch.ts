/**
 * Super Search client: asks the Spruce server for words related to what the user typed,
 * so local search can also show related shows, episodes and notes.
 *
 * Privacy and speed rules (ADR "Search is local first"):
 *  - Only the typed words are sent. Never library, notes, archive or titles.
 *  - Local results never wait for this. Terms arrive later and merge in as related matches.
 *  - Typing is debounced, a newer query aborts the older request, answers are cached in
 *    memory per query, and every failure (offline, timeout, an older server without the
 *    route) quietly means "no related terms".
 *
 * Pure and clock-injected (no React Native or Expo imports) so the rules are unit-tested.
 */

import type { SchedulerClock } from '../notes/hybridSearchScheduler';
import { foldCharacters, normalizeSearchText } from './localSearch';

export const SUPER_SEARCH_PATH = '/search/expand';
export const SUPER_SEARCH_DEBOUNCE_MS = 350;
/** Long enough for a short language-model answer; local results never wait for it. */
export const SUPER_SEARCH_TIMEOUT_MS = 2_500;
export const SUPER_SEARCH_MIN_CHARS = 3;
export const SUPER_SEARCH_MAX_QUERY_CHARS = 100;
export const SUPER_SEARCH_MAX_TERMS = 8;
export const SUPER_SEARCH_MAX_TERM_CHARS = 40;
export const SUPER_SEARCH_CACHE_ENTRIES = 50;
/** The server has no Super Search (older deploy, or not configured): stop asking for a while. */
export const SUPER_SEARCH_UNAVAILABLE_PAUSE_MS = 10 * 60_000;
export const SUPER_SEARCH_RATE_LIMIT_PAUSE_MS = 60_000;

const MS_PER_SECOND = 1_000;
const HTTP_TOO_MANY_REQUESTS = 429;
/** Statuses that mean the route is missing or switched off, not a passing fault. */
const UNAVAILABLE_STATUSES = new Set([404, 405, 501, 503]);

export type SuperSearchOutcome =
  | { kind: 'terms'; terms: string[] }
  | { kind: 'unavailable'; retryAfterMs: number }
  | { kind: 'failed' };

const FAILED: SuperSearchOutcome = { kind: 'failed' };

/**
 * Whether Super Search can possibly add any new matches to a local list: false when the list
 * is empty or when local direct matching already matched every item in it.
 */
export function canSuperSearchAddMatches(listLength: number, directMatchCount: number): boolean {
  return listLength > 0 && directMatchCount < listLength;
}

/**
 * The text to send for a typed query, or null when Super Search should not run for it
 * (too short to mean anything, or longer than the server accepts).
 */
export function superSearchQuery(raw: string): string | null {
  const query = raw.replace(/\s+/g, ' ').trim();
  if (query.length > SUPER_SEARCH_MAX_QUERY_CHARS) return null;
  if (normalizeSearchText(query).length < SUPER_SEARCH_MIN_CHARS) return null;
  return query;
}

/** Validates a server answer: up to 8 distinct short terms, none equal to the query. */
export function parseSuperSearchTerms(body: unknown, query: string): string[] {
  const raw = body && typeof body === 'object' ? (body as { terms?: unknown }).terms : undefined;
  if (!Array.isArray(raw)) return [];
  const seen = new Set([normalizeSearchText(query)]);
  const terms: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string') continue;
    const term = value.replace(/\s+/g, ' ').trim();
    const key = normalizeSearchText(term);
    if (!key || term.length > SUPER_SEARCH_MAX_TERM_CHARS || seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length === SUPER_SEARCH_MAX_TERMS) break;
  }
  return terms;
}

function retryAfterMs(header: string | null, fallbackMs: number): number {
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds <= 0) return fallbackMs;
  return Math.min(seconds * MS_PER_SECOND, SUPER_SEARCH_UNAVAILABLE_PAUSE_MS);
}

function outcomeForStatus(status: number, retryAfter: string | null): SuperSearchOutcome {
  if (status === HTTP_TOO_MANY_REQUESTS) {
    return { kind: 'unavailable', retryAfterMs: retryAfterMs(retryAfter, SUPER_SEARCH_RATE_LIMIT_PAUSE_MS) };
  }
  if (UNAVAILABLE_STATUSES.has(status)) {
    return { kind: 'unavailable', retryAfterMs: SUPER_SEARCH_UNAVAILABLE_PAUSE_MS };
  }
  return FAILED;
}

function rejectOnAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort);
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export interface SuperSearchFetchRequest {
  query: string;
  baseUrl: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** One request: POST {q} and nothing else. Never throws. */
export async function fetchSuperSearchTerms(request: SuperSearchFetchRequest): Promise<SuperSearchOutcome> {
  const { query, baseUrl, signal, timeoutMs = SUPER_SEARCH_TIMEOUT_MS } = request;
  const fetchImpl = request.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) return FAILED;
  signal?.addEventListener('abort', abort);
  const timer = setTimeout(abort, timeoutMs);
  try {
    const res = await rejectOnAbort(
      fetchImpl(`${baseUrl}${SUPER_SEARCH_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ q: query }),
        signal: controller.signal,
      }),
      controller.signal
    );
    if (!res.ok) return outcomeForStatus(res.status, res.headers.get('Retry-After'));
    const body: unknown = await rejectOnAbort(res.json(), controller.signal);
    return { kind: 'terms', terms: parseSuperSearchTerms(body, query) };
  } catch {
    return FAILED;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export interface SuperSearchClientOptions {
  fetchTerms: (query: string, signal: AbortSignal) => Promise<SuperSearchOutcome>;
  now?: () => number;
  cacheEntries?: number;
}

const WHITESPACE_RUN = /\s+/g;

/**
 * Cache key: case and accents folded, punctuation kept, because the server sees the
 * punctuation ("C++" and "C#" are different searches).
 */
function cacheKey(query: string): string {
  return foldCharacters(query).replace(WHITESPACE_RUN, ' ').trim();
}

/** Shared by every search box: one in-memory cache, in-flight dedupe, and one pause after "unavailable". */
export class SuperSearchClient {
  private readonly cache = new Map<string, string[]>();
  private readonly inFlight = new Map<
    string,
    { controller: AbortController; waiters: number; promise: Promise<string[] | null> }
  >();
  private pausedUntilMs = 0;
  private readonly now: () => number;
  private readonly cacheEntries: number;

  constructor(private readonly options: SuperSearchClientOptions) {
    this.now = options.now ?? (() => Date.now());
    this.cacheEntries = options.cacheEntries ?? SUPER_SEARCH_CACHE_ENTRIES;
  }

  /** Cached terms for this query, refreshed as most recently used. */
  cached(query: string): string[] | undefined {
    const key = cacheKey(query);
    const terms = this.cache.get(key);
    if (terms) {
      this.cache.delete(key);
      this.cache.set(key, terms);
    }
    return terms;
  }

  /** Terms for the query, or null when the server could not help this time. */
  async load(query: string, signal: AbortSignal): Promise<string[] | null> {
    if (signal.aborted) return null;
    const hit = this.cached(query);
    if (hit) return hit;

    const key = cacheKey(query);
    let entry = this.inFlight.get(key);
    if (entry && entry.controller.signal.aborted) {
      this.inFlight.delete(key);
      entry = undefined;
    }
    if (!entry) {
      if (this.now() < this.pausedUntilMs) return null;
      const controller = new AbortController();
      const created = {
        controller,
        waiters: 0,
        promise: null as unknown as Promise<string[] | null>,
      };
      created.promise = this.options
        .fetchTerms(query, controller.signal)
        .catch(() => FAILED)
        .then((outcome) => {
          if (controller.signal.aborted) return null;
          if (outcome.kind === 'unavailable') this.pausedUntilMs = this.now() + outcome.retryAfterMs;
          if (outcome.kind !== 'terms') return null;
          this.remember(query, outcome.terms);
          return outcome.terms;
        })
        .finally(() => {
          if (this.inFlight.get(key) === created) {
            this.inFlight.delete(key);
          }
        });
      this.inFlight.set(key, created);
      entry = created;
    }

    const activeEntry = entry;
    activeEntry.waiters += 1;
    return await new Promise<string[] | null>((resolve) => {
      let settled = false;
      const release = (abortIfEmpty: boolean) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        activeEntry.waiters -= 1;
        if (abortIfEmpty && activeEntry.waiters <= 0) {
          if (this.inFlight.get(key) === activeEntry) {
            this.inFlight.delete(key);
          }
          activeEntry.controller.abort();
        }
      };
      const onAbort = () => {
        release(true);
        resolve(null);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      activeEntry.promise.then((terms) => {
        if (settled) return;
        release(false);
        resolve(terms);
      });
    });
  }

  private remember(query: string, terms: string[]): void {
    const key = cacheKey(query);
    this.cache.delete(key);
    this.cache.set(key, terms);
    while (this.cache.size > this.cacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}

const SYSTEM_CLOCK: SchedulerClock = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type SuperSearchListener = (query: string, terms: string[]) => void;

export interface SuperSearchSchedulerOptions {
  client: SuperSearchClient;
  clock?: SchedulerClock;
  debounceMs?: number;
}

/**
 * One per search box. Debounces typing and aborts a superseded request, so the listener
 * only ever hears about the newest query.
 */
export class SuperSearchScheduler {
  private timer: unknown = null;
  private inFlight: AbortController | null = null;
  private readonly clock: SchedulerClock;
  private readonly debounceMs: number;

  constructor(private readonly options: SuperSearchSchedulerOptions) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.debounceMs = options.debounceMs ?? SUPER_SEARCH_DEBOUNCE_MS;
  }

  /** Wants terms for `query`; null cancels. A cached answer is delivered at once. */
  request(query: string | null, listener: SuperSearchListener): void {
    this.cancel();
    if (!query) return;
    const cached = this.options.client.cached(query);
    if (cached) {
      listener(query, cached);
      return;
    }
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.start(query, listener);
    }, this.debounceMs);
  }

  cancel(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.inFlight?.abort();
    this.inFlight = null;
  }

  private start(query: string, listener: SuperSearchListener): void {
    const controller = new AbortController();
    this.inFlight = controller;
    this.options.client.load(query, controller.signal).then((terms) => {
      if (this.inFlight !== controller) return;
      this.inFlight = null;
      if (terms) listener(query, terms);
    });
  }
}

/**
 * When Spruce asks the server to find an episode's ads (`POST /ad-timestamps/request`): for a
 * public episode with Smart Skip on, once per episode, again only when its answer allows. The
 * server pays once per episode for everyone, so every rule here errs toward asking less.
 * Pure, so Node tests run it.
 */

import { SmartSkipMode } from '../../models/types';
import { captureEpisodeKey } from './archiveIdentity';
import { isWebUrl } from './captureKeys';
import { AD_POLL_WINDOW_MS } from './adTimesPolling';
import {
  AdTimesRequestAnswer,
  AdTimesRequestPayload,
  AdTimesUnavailableReason,
  computeEpisodeKey,
  isPrivateEpisodeForNotes,
  NotesApiError,
} from './notesModel';

/** After an ask that failed in transit (offline, a 5xx), it is asked again after this. */
export const AD_ASK_ERROR_RETRY_MS = 60_000;
/** Asks again after a failure in transit, or for a job that vanished, at most this many times in a row. */
export const AD_ASK_MAX_RETRIES = 3;
/** The server keeps a failed episode's answer for a day, so asking sooner changes nothing. */
export const AD_ASK_FAILED_HOLD_MS = 24 * 60 * 60_000;
/** A feed check that failed (the server forgets it after 10 minutes), or a reason this build does not know. */
export const AD_ASK_RECHECK_HOLD_MS = 10 * 60_000;
/** Every ask waits this long after a rate limit that names no wait. */
export const AD_ASK_RATE_LIMIT_HOLD_MS = 60_000;
/** A server without the route: no ask for an hour. */
export const AD_ASK_ROUTE_MISSING_HOLD_MS = 60 * 60_000;
/** Answers that mean the route is not there (an older server). */
const ROUTE_MISSING_STATUSES: ReadonlySet<number> = new Set([404, 405, 501]);
const MS_PER_SECOND = 1000;

/** An episode as the ask rule reads it: a capture's identity and its show's Smart Skip mode. */
export interface AdTimesAskInput {
  smartSkipMode: SmartSkipMode;
  feedUrl?: string;
  episodeGuid?: string;
  mediaUrl?: string;
  username?: string;
  hasPassword?: boolean;
  isImportedMedia?: boolean;
}

export type AdTimesAskBlock = 'smart_skip_off' | 'private' | 'not_web' | 'no_feed_identity' | 'key_mismatch';

export type AdTimesAskPlan =
  | { ask: true; episodeKey: string; payload: AdTimesRequestPayload }
  | { ask: false; reason: AdTimesAskBlock };

/**
 * Whether an episode may be sent at all, and the exact body. A private feed (the Notes rule,
 * stricter than the shared one), imported media and a local file never leave the device. Only
 * the feed and guid go: the feed exactly as subscribed, since the server fetches it to verify
 * the guid (the key it checks is the canonical one either way). The store keeps ad times under
 * the capture key, so the two keys must be the same one (a restored copy's is its archive key).
 */
export function planAdTimesAsk(input: AdTimesAskInput): AdTimesAskPlan {
  if (input.smartSkipMode === 'off') return { ask: false, reason: 'smart_skip_off' };
  if (isPrivateEpisodeForNotes(input)) return { ask: false, reason: 'private' };
  if (!isWebUrl(input.mediaUrl?.trim() ?? '')) return { ask: false, reason: 'not_web' };
  // A feed that is no web address is private already (`isPrivateEpisodeForNotes`).
  const feedUrl = input.feedUrl?.trim() ?? '';
  const guid = input.episodeGuid?.trim() ?? '';
  if (!guid) return { ask: false, reason: 'no_feed_identity' };
  const episodeKey = computeEpisodeKey({ feedUrl, guid });
  if (episodeKey !== captureEpisodeKey(input)) return { ask: false, reason: 'key_mismatch' };
  return { ask: true, episodeKey, payload: { episodeKey, feedUrl, guid } };
}

/** What this device last heard for an episode. Kept for the session only. */
export type AdAskRecord =
  | { kind: 'asking' }
  | { kind: 'pending'; sinceMs: number }
  | { kind: 'ready' }
  | { kind: 'held'; untilMs: number };

/** A pending job is polled, not asked for again, until the poll window has passed. */
export function isPendingJob(record: AdAskRecord | undefined, nowMs: number): record is { kind: 'pending'; sinceMs: number } {
  return record?.kind === 'pending' && nowMs - record.sinceMs < AD_POLL_WINDOW_MS;
}

export function mayAskForAdTimes(record: AdAskRecord | undefined, nowMs: number): boolean {
  if (!record) return true;
  if (record.kind === 'held') return nowMs >= record.untilMs;
  if (record.kind === 'pending') return !isPendingJob(record, nowMs);
  return false;
}

export function nextUtcMidnightMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/**
 * How long a reason holds: the server's own wait when it gives one, else the cap until 00:00
 * UTC, a failure as long as the server keeps it, a failed feed check or an unknown reason for
 * a while. Only an episode too long gets the same answer for the whole session.
 */
export function unavailableUntilMs(reason: AdTimesUnavailableReason, nowMs: number, retryAfterSec?: number): number {
  if (reason === 'too_long') return Infinity;
  if (retryAfterSec && retryAfterSec > 0) return nowMs + retryAfterSec * MS_PER_SECOND;
  if (reason === 'capped') return nextUtcMidnightMs(nowMs);
  if (reason === 'failed') return nowMs + AD_ASK_FAILED_HOLD_MS;
  return nowMs + AD_ASK_RECHECK_HOLD_MS;
}

export function recordForAdTimesAnswer(answer: AdTimesRequestAnswer, nowMs: number): AdAskRecord {
  if (answer.status === 'ready') return { kind: 'ready' };
  if (answer.status === 'pending') return { kind: 'pending', sinceMs: nowMs };
  return { kind: 'held', untilMs: unavailableUntilMs(answer.reason, nowMs, answer.retryAfterSec) };
}

/**
 * After a failed ask: the episode's record (null: free to ask), a hold on every new ask when
 * the server asks for one, and when to ask for this episode again unprompted.
 */
export interface AdAskFailure {
  record: AdAskRecord | null;
  holdAllUntilMs?: number;
  retryAtMs?: number;
}

function waitMs(err: NotesApiError, fallbackMs: number): number {
  return err.retryAfterSec && err.retryAfterSec > 0 ? err.retryAfterSec * MS_PER_SECOND : fallbackMs;
}

export function recordForAdTimesError(err: unknown, nowMs: number): AdAskFailure {
  if (err instanceof NotesApiError && err.code === 'RATE_LIMITED') {
    // Only new asks wait, and only for the server's wait; then this episode is asked again.
    const untilMs = nowMs + waitMs(err, AD_ASK_RATE_LIMIT_HOLD_MS);
    return { record: null, holdAllUntilMs: untilMs, retryAtMs: untilMs };
  }
  if (err instanceof NotesApiError && err.statusCode !== undefined && ROUTE_MISSING_STATUSES.has(err.statusCode)) {
    const untilMs = nowMs + AD_ASK_ROUTE_MISSING_HOLD_MS;
    return { record: { kind: 'held', untilMs }, holdAllUntilMs: untilMs };
  }
  // A refusal (400: not a public episode, by the server's rule) stands for the session.
  if (err instanceof NotesApiError && (err.code === 'INVALID_INPUT' || err.code === 'UNAUTHORIZED')) {
    return { record: { kind: 'held', untilMs: Infinity } };
  }
  // In transit (offline, a 5xx, busy): asked again later, never held for the session.
  const retryAtMs = nowMs + (err instanceof NotesApiError ? waitMs(err, AD_ASK_ERROR_RETRY_MS) : AD_ASK_ERROR_RETRY_MS);
  return { record: { kind: 'held', untilMs: retryAtMs }, retryAtMs };
}

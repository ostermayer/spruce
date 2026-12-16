/**
 * When Spruce asks the server to find an episode's ads (`POST /ad-timestamps/request`): for a
 * public episode with Smart Skip on, once per episode, again only when its answer allows. The
 * server pays once per episode for everyone, so every rule here errs toward asking less.
 * Pure, so Node tests run it.
 */

import { SmartSkipMode } from '../../models/types';
import { captureEpisodeKey } from './archiveIdentity';
import { isWebUrl, sentFeedAndGuid } from './captureKeys';
import { AD_POLL_WINDOW_MS } from './adTimesPolling';
import {
  AdTimesRequestAnswer,
  AdTimesRequestPayload,
  AdTimesUnavailableReason,
  computeEpisodeKey,
  isPrivateEpisodeForNotes,
  NotesApiError,
} from './notesModel';

/** After an ask that failed (offline, a server error), the next trigger may ask after this. */
export const AD_ASK_ERROR_RETRY_MS = 60_000;
/** The server keeps a failed episode's answer for a day, so asking sooner changes nothing. */
export const AD_ASK_FAILED_HOLD_MS = 24 * 60 * 60_000;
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
  durationSec?: number;
}

export type AdTimesAskBlock = 'smart_skip_off' | 'private' | 'not_web' | 'no_feed_identity' | 'key_mismatch';

export type AdTimesAskPlan =
  | { ask: true; episodeKey: string; payload: AdTimesRequestPayload }
  | { ask: false; reason: AdTimesAskBlock };

/**
 * Whether an episode may be sent at all, and the exact body. A private feed (the Notes rule,
 * stricter than the shared one), imported media and a local file never leave the device. The
 * server verifies a public feed and guid, and the store keeps ad times under the capture key,
 * so both keys must be the same one (a restored copy's key is its archive key: never sent).
 */
export function planAdTimesAsk(input: AdTimesAskInput): AdTimesAskPlan {
  if (input.smartSkipMode === 'off') return { ask: false, reason: 'smart_skip_off' };
  if (isPrivateEpisodeForNotes(input)) return { ask: false, reason: 'private' };
  const mediaUrl = input.mediaUrl?.trim() ?? '';
  if (!isWebUrl(mediaUrl)) return { ask: false, reason: 'not_web' };
  const sent = sentFeedAndGuid(input);
  if (!sent) return { ask: false, reason: 'no_feed_identity' };
  const episodeKey = computeEpisodeKey(sent);
  if (episodeKey !== captureEpisodeKey(input)) return { ask: false, reason: 'key_mismatch' };
  const durationSec = input.durationSec && input.durationSec > 0 ? Math.round(input.durationSec) : 0;
  return {
    ask: true,
    episodeKey,
    payload: { episodeKey, ...sent, mediaUrl, ...(durationSec > 0 ? { durationSec } : {}) },
  };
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

/** How long each reason holds: the cap until 00:00 UTC, a failure as long as the server keeps it. */
function unavailableUntilMs(reason: AdTimesUnavailableReason, nowMs: number): number {
  if (reason === 'capped') return nextUtcMidnightMs(nowMs);
  if (reason === 'failed') return nowMs + AD_ASK_FAILED_HOLD_MS;
  // Too long, unverified or unknown: the same episode gets the same answer this session.
  return Infinity;
}

export function recordForAdTimesAnswer(answer: AdTimesRequestAnswer, nowMs: number): AdAskRecord {
  if (answer.status === 'ready') return { kind: 'ready' };
  if (answer.status === 'pending') return { kind: 'pending', sinceMs: nowMs };
  return { kind: 'held', untilMs: unavailableUntilMs(answer.reason, nowMs) };
}

/** An episode's record after a failed ask, and a hold on every ask when the server asks for one. */
export interface AdAskFailure {
  record: AdAskRecord;
  holdAllUntilMs?: number;
}

export function recordForAdTimesError(err: unknown, nowMs: number): AdAskFailure {
  if (!(err instanceof NotesApiError)) return { record: { kind: 'held', untilMs: nowMs + AD_ASK_ERROR_RETRY_MS } };
  if (err.code === 'RATE_LIMITED') {
    const waitMs = err.retryAfterSec && err.retryAfterSec > 0 ? err.retryAfterSec * MS_PER_SECOND : AD_ASK_RATE_LIMIT_HOLD_MS;
    return { record: { kind: 'held', untilMs: nowMs + waitMs }, holdAllUntilMs: nowMs + waitMs };
  }
  if (err.statusCode !== undefined && ROUTE_MISSING_STATUSES.has(err.statusCode)) {
    const untilMs = nowMs + AD_ASK_ROUTE_MISSING_HOLD_MS;
    return { record: { kind: 'held', untilMs }, holdAllUntilMs: untilMs };
  }
  // A refusal (400: not a public episode, by the server's rule) stands for the session.
  if (err.code === 'INVALID_INPUT' || err.code === 'UNAUTHORIZED') return { record: { kind: 'held', untilMs: Infinity } };
  return { record: { kind: 'held', untilMs: nowMs + AD_ASK_ERROR_RETRY_MS } };
}

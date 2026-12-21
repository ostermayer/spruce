/**
 * Persisted terminal/timed ad-ask holds (`too_long`, `failed`, `unverified`, `PUBLIC_FEED_REQUIRED`)
 * stored bounded in `pine_notes.db` (`notes_kv`), dropping expired entries and keeping at most 500
 * newest entries (oldest dropped). Pure over `NotesDatabase`, so Node tests run it on `node:sqlite`.
 */

import { AdTimesUnavailableReason, isValidEpisodeKey, NotesApiError } from './notesModel';
import { safeJsonParse } from './noteRows';
import { NotesDatabase } from './notesSchema';

export const AD_ASK_HOLDS_KV_KEY = 'pine_notes_ad_ask_holds_v1';
export const MAX_PERSISTED_AD_ASK_HOLDS = 500;
/** Finite persistence ceiling for session-long holds (`too_long`, `PUBLIC_FEED_REQUIRED`): 30 days. */
export const AD_ASK_LONG_HOLD_PERSIST_MS = 30 * 24 * 60 * 60_000;

export type PersistedAdAskHoldReason =
  | 'too_long'
  | 'failed'
  | 'unverified'
  | 'PUBLIC_FEED_REQUIRED';

export interface PersistedAdAskHold {
  episodeKey: string;
  reason: PersistedAdAskHoldReason;
  /** Finite epoch ms when this hold expires. */
  untilMs: number;
  /** Epoch ms when this hold was recorded (used to drop oldest entries past the 500 cap). */
  updatedAt: number;
}

const PERSISTED_REASONS: ReadonlySet<string> = new Set([
  'too_long',
  'failed',
  'unverified',
  'PUBLIC_FEED_REQUIRED',
]);

const UPSERT_KV_SQL =
  'INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value';

/** Converts an unavailable reason + in-memory expiry into a persistable hold, or null if not persisted. */
export function persistedHoldForReason(
  episodeKey: string,
  reason: AdTimesUnavailableReason,
  untilMs: number,
  nowMs: number
): PersistedAdAskHold | null {
  if (!isValidEpisodeKey(episodeKey)) return null;
  if (reason !== 'too_long' && reason !== 'failed' && reason !== 'unverified') return null;
  const maxUntil = nowMs + AD_ASK_LONG_HOLD_PERSIST_MS;
  const persistedUntil = Number.isFinite(untilMs) ? Math.min(untilMs, maxUntil) : maxUntil;
  if (persistedUntil <= nowMs) return null;
  return { episodeKey, reason, untilMs: persistedUntil, updatedAt: nowMs };
}

/** Converts a server refusal error into a persistable hold (`PUBLIC_FEED_REQUIRED` only). */
export function persistedHoldForError(
  episodeKey: string,
  err: unknown,
  nowMs: number
): PersistedAdAskHold | null {
  if (!isValidEpisodeKey(episodeKey)) return null;
  if (
    err instanceof NotesApiError &&
    err.code === 'INVALID_INPUT' &&
    err.serverCode === 'PUBLIC_FEED_REQUIRED'
  ) {
    return {
      episodeKey,
      reason: 'PUBLIC_FEED_REQUIRED',
      untilMs: nowMs + AD_ASK_LONG_HOLD_PERSIST_MS,
      updatedAt: nowMs,
    };
  }
  return null;
}

function parseHoldEntry(raw: unknown, nowMs: number): PersistedAdAskHold | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const episodeKey = typeof o.episodeKey === 'string' ? o.episodeKey : '';
  const reason = typeof o.reason === 'string' ? o.reason : '';
  const untilMs = typeof o.untilMs === 'number' ? o.untilMs : NaN;
  const updatedAt = typeof o.updatedAt === 'number' ? o.updatedAt : NaN;
  if (!isValidEpisodeKey(episodeKey) || !PERSISTED_REASONS.has(reason)) return null;
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) return null;
  if (!Number.isFinite(updatedAt)) return null;
  return {
    episodeKey,
    reason: reason as PersistedAdAskHoldReason,
    untilMs,
    updatedAt,
  };
}

/** Drops invalid/expired holds, deduplicates by key, and keeps the newest `maxEntries` (oldest dropped). */
export function pruneAdAskHolds(
  raw: unknown,
  nowMs: number,
  maxEntries = MAX_PERSISTED_AD_ASK_HOLDS
): PersistedAdAskHold[] {
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<string, PersistedAdAskHold>();
  for (const item of raw) {
    const parsed = parseHoldEntry(item, nowMs);
    if (!parsed) continue;
    const prev = byKey.get(parsed.episodeKey);
    if (!prev || parsed.updatedAt >= prev.updatedAt) {
      byKey.set(parsed.episodeKey, parsed);
    }
  }
  const active = [...byKey.values()];
  if (active.length <= maxEntries) return active;
  active.sort((a, b) => b.updatedAt - a.updatedAt);
  return active.slice(0, maxEntries);
}

export async function selectAdAskHolds(
  db: NotesDatabase,
  nowMs: number = Date.now()
): Promise<PersistedAdAskHold[]> {
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM notes_kv WHERE key = ?',
    [AD_ASK_HOLDS_KV_KEY]
  );
  if (!row?.value) return [];
  return pruneAdAskHolds(safeJsonParse<unknown>(row.value, []), nowMs);
}

export async function upsertAdAskHoldRow(
  db: NotesDatabase,
  hold: PersistedAdAskHold,
  nowMs: number = Date.now()
): Promise<PersistedAdAskHold[]> {
  const existing = await selectAdAskHolds(db, nowMs);
  const next = pruneAdAskHolds([...existing, hold], nowMs);
  await db.runAsync(UPSERT_KV_SQL, [AD_ASK_HOLDS_KV_KEY, JSON.stringify(next)]);
  return next;
}

export async function deleteAdAskHoldRow(
  db: NotesDatabase,
  episodeKey: string,
  nowMs: number = Date.now()
): Promise<void> {
  const existing = await selectAdAskHolds(db, nowMs);
  const next = existing.filter((h) => h.episodeKey !== episodeKey);
  if (next.length === existing.length) return;
  await db.runAsync(UPSERT_KV_SQL, [AD_ASK_HOLDS_KV_KEY, JSON.stringify(next)]);
}

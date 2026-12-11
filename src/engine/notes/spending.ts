/**
 * Pure spending & top-up helpers for the Credits & Spending screen.
 *
 * Groups episode note charges (and Ask Your Notes charges) by calendar month in the device's
 * local time zone, newest first, and persists idempotent top-up records in `credit_topups`.
 */

import { EpisodeNote } from './notesModel';
import { NotesDatabase } from './notesSchema';

export type CreditTopupMethod = 'app_store' | 'google_play' | 'lightning';

export function normalizeCreditTopupMethod(method: unknown): CreditTopupMethod {
  if (method === 'app_store' || method === 'google_play' || method === 'lightning') {
    return method;
  }
  return 'lightning';
}

export function topupMethodLabel(method: CreditTopupMethod): string {
  if (method === 'app_store') return 'App Store';
  if (method === 'google_play') return 'Google Play';
  return 'Lightning';
}

export interface CreditTopupRecord {
  id: string;
  amountMicros: number;
  method: CreditTopupMethod;
  createdAt: number;
}

export interface ExtraSpendingCharge {
  id: string;
  title: string;
  showTitle: string;
  costMicros: number;
  at: number;
}

export interface MonthSpendingEpisode {
  episodeKey: string;
  title: string;
  showTitle: string;
  costMicros: number;
  at: number;
}

export interface MonthSpending {
  month: string; // YYYY-MM
  totalMicros: number;
  episodes: MonthSpendingEpisode[];
}

/** Converts an epoch millisecond timestamp to `YYYY-MM` in the given (or device) time zone. */
export function localYearMonth(timestampMs: number, timeZone?: string): string {
  const safe = Number.isFinite(timestampMs) ? timestampMs : 0;
  const date = new Date(safe);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
    }).formatToParts(date);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    if (year && month) return `${year}-${month}`;
  } catch {
    // Fall back to local calendar year/month if Intl rejects a timeZone string.
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/** Formats `YYYY-MM` into a readable heading like "January 2026". */
export function formatMonthHeading(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month.trim());
  if (!match) return month;
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  if (!Number.isFinite(year) || monthIdx < 0 || monthIdx > 11) return month;
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(Date.UTC(year, monthIdx, 15)));
  } catch {
    return month;
  }
}

/**
 * Groups episode note costs (plus optional Ask Your Notes charges) by local calendar month,
 * newest month first and newest item first inside each month. Skips missing/zero costs.
 */
export function spendingByMonth(
  notes: readonly EpisodeNote[],
  timeZone?: string,
  extraCharges: readonly ExtraSpendingCharge[] = []
): MonthSpending[] {
  const byMonth = new Map<string, MonthSpending>();

  const pushEntry = (month: string, entry: MonthSpendingEpisode) => {
    let bucket = byMonth.get(month);
    if (!bucket) {
      bucket = { month, totalMicros: 0, episodes: [] };
      byMonth.set(month, bucket);
    }
    bucket.totalMicros += entry.costMicros;
    bucket.episodes.push(entry);
  };

  for (const note of notes) {
    const cost = note.costMicros;
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) continue;
    const at = Number.isFinite(note.createdAt) && note.createdAt > 0 ? note.createdAt : note.updatedAt;
    const month = localYearMonth(at, timeZone);
    pushEntry(month, {
      episodeKey: note.episodeKey,
      title: note.episodeTitle || 'Untitled Episode',
      showTitle: note.podcastTitle || 'Unknown Podcast',
      costMicros: Math.round(cost),
      at,
    });
  }

  for (const extra of extraCharges) {
    if (typeof extra.costMicros !== 'number' || !Number.isFinite(extra.costMicros) || extra.costMicros <= 0) {
      continue;
    }
    const at = Number.isFinite(extra.at) ? extra.at : 0;
    const month = localYearMonth(at, timeZone);
    pushEntry(month, {
      episodeKey: extra.id,
      title: extra.title,
      showTitle: extra.showTitle,
      costMicros: Math.round(extra.costMicros),
      at,
    });
  }

  const months = Array.from(byMonth.values());
  months.sort((a, b) => b.month.localeCompare(a.month));
  for (const bucket of months) {
    bucket.episodes.sort((a, b) => b.at - a.at);
  }
  return months;
}

interface TopupRow {
  id: string;
  amount_micros: number;
  method: string;
  created_at: number;
}

/** Records a credited top-up once by its unique purchase/invoice id (`INSERT OR IGNORE`). */
export async function insertCreditTopup(db: NotesDatabase, topup: CreditTopupRecord): Promise<void> {
  const cleanId = topup.id.trim();
  if (!cleanId) return;
  const amountMicros = Math.max(0, Math.round(Number.isFinite(topup.amountMicros) ? topup.amountMicros : 0));
  if (amountMicros <= 0) return;
  const method = normalizeCreditTopupMethod(topup.method);
  const createdAt = Number.isFinite(topup.createdAt) ? Math.round(topup.createdAt) : Date.now();
  await db.runAsync(
    `INSERT OR IGNORE INTO credit_topups (id, amount_micros, method, created_at)
     VALUES (?, ?, ?, ?)`,
    [cleanId, amountMicros, method, createdAt]
  );
}

/** Loads recorded top-ups newest first. */
export async function selectCreditTopups(db: NotesDatabase): Promise<CreditTopupRecord[]> {
  const rows = await db.getAllAsync<TopupRow>(
    'SELECT id, amount_micros, method, created_at FROM credit_topups ORDER BY created_at DESC',
    []
  );
  return rows.map((row) => ({
    id: row.id,
    amountMicros: Math.max(0, Math.round(Number(row.amount_micros) || 0)),
    method: normalizeCreditTopupMethod(row.method),
    createdAt: Number(row.created_at) || 0,
  }));
}

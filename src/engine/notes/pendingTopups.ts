/**
 * Retention rules for locally persisted Lightning top-ups. The server credits a paid
 * invoice only when a client polls it, so dropping an unresolved record can strand
 * money. Settled records are removed when they are applied; this policy only ever
 * evicts records that expired long ago, and only when the list grows past its cap.
 */

export const PENDING_TOPUP_SOFT_CAP = 10;
/** A payment can land just before expiry while the phone is offline for weeks. */
export const PENDING_TOPUP_EXPIRY_GRACE_MS = 30 * 24 * 60 * 60_000;

export interface PendingTopupLike {
  invoiceId: string;
  expiresAtMs: number;
  createdAt: number;
}

function isPastGrace(record: PendingTopupLike, nowMs: number): boolean {
  return nowMs > record.expiresAtMs + PENDING_TOPUP_EXPIRY_GRACE_MS;
}

/**
 * Inserts or replaces `record` (newest first). Over the soft cap, evicts the oldest
 * records past expiry plus grace; unresolved records inside the grace window stay.
 */
export function mergePendingTopup<T extends PendingTopupLike>(
  existing: readonly T[],
  record: T,
  nowMs: number
): T[] {
  const others = existing.filter((r) => r && r.invoiceId !== record.invoiceId);
  const merged = [record, ...others];
  let excess = merged.length - PENDING_TOPUP_SOFT_CAP;
  if (excess <= 0) return merged;

  const evictable = others
    .filter((r) => isPastGrace(r, nowMs))
    .sort((a, b) => a.createdAt - b.createdAt);
  const evicted = new Set<string>();
  for (const r of evictable) {
    if (excess <= 0) break;
    evicted.add(r.invoiceId);
    excess -= 1;
  }
  return merged.filter((r) => !evicted.has(r.invoiceId));
}

/**
 * The invoice the credits sheet shows again when it opens: the first one still payable for the
 * key in use (a record without a key is for it too). Never one of a key removed or replaced:
 * paying it would credit a key this device no longer uses.
 */
export function pendingTopupToResume<T extends PendingTopupLike & { creditKey?: string }>(
  pending: readonly T[],
  activeKey: string | null,
  nowMs: number
): T | undefined {
  if (!activeKey) return undefined;
  return pending.find((r) => r.expiresAtMs > nowMs && (r.creditKey ?? activeKey) === activeKey);
}

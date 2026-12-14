/**
 * Retention rules for locally persisted Lightning top-ups. The server credits a paid
 * invoice only when a client polls it, so dropping an unresolved record can strand
 * money. A record goes once its invoice is final (paid, refunded, or past paying); this
 * policy otherwise only evicts records that expired long ago, past the list's cap.
 */

export const PENDING_TOPUP_SOFT_CAP = 10;
/** A payment can land just before expiry while the phone is offline for weeks. */
export const PENDING_TOPUP_EXPIRY_GRACE_MS = 30 * 24 * 60 * 60_000;
/** An invoice reported expired can still settle for a few minutes: a payment already on its way. */
export const EXPIRED_TOPUP_SETTLE_GRACE_MS = 5 * 60_000;

export interface PendingTopupLike {
  invoiceId: string;
  expiresAtMs: number;
  createdAt: number;
}

/** Expired so long ago that a payment made just before expiry would have been polled by now. */
export function isPastGrace(record: Pick<PendingTopupLike, 'expiresAtMs'>, nowMs: number): boolean {
  return nowMs > record.expiresAtMs + PENDING_TOPUP_EXPIRY_GRACE_MS;
}

/** An unpaid invoice that can no longer be paid: unknown to the server, or expired past its settle grace. */
export function isFinalUnpaidTopup(status: string, expiresAtMs: number, nowMs: number): boolean {
  return status === 'Invalid' || (status === 'Expired' && nowMs > expiresAtMs + EXPIRED_TOPUP_SETTLE_GRACE_MS);
}

/**
 * Whether a record the server did not answer for may go. The key in use's own record stays: its
 * credits land only when polled. One of a key not in use, or one that names no key (from before
 * records named their key), goes once its expiry and the grace have passed: none is polled forever.
 */
export function mayStopPolling(
  record: Pick<PendingTopupLike, 'expiresAtMs'> & { creditKey?: string },
  keyInUse: string | null,
  nowMs: number
): boolean {
  const ownKeyInUse = record.creditKey !== undefined && record.creditKey === keyInUse;
  return !ownKeyInUse && isPastGrace(record, nowMs);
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
 * key in use. Never one of a key removed or replaced, nor a record from before records named
 * their key (it may be a removed key's): paying it would credit a key this device no longer uses.
 */
export function pendingTopupToResume<T extends PendingTopupLike & { creditKey?: string }>(
  pending: readonly T[],
  activeKey: string | null,
  nowMs: number
): T | undefined {
  if (!activeKey) return undefined;
  return pending.find((r) => r.expiresAtMs > nowMs && r.creditKey === activeKey);
}

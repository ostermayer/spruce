/**
 * Credits strip visibility rule for the Notes tab header.
 *
 * Shown only when credits are low (at most $1.00 / 1,000,000 micros) or when no wallet
 * balance is available yet, keeping the library clean when topped up.
 */

export const LOW_CREDITS_MICROS = 1_000_000;

export function shouldShowCreditsBar(balanceMicros: number | null | undefined): boolean {
  if (balanceMicros === null || balanceMicros === undefined || !Number.isFinite(balanceMicros)) {
    return true;
  }
  return balanceMicros <= LOW_CREDITS_MICROS;
}

/** Why restoring a different recovery key asks first. */
export type KeyReplacementRisk = 'balance' | 'pending_topup' | 'unknown_balance';

/**
 * What restoring a different key could strand on the key in use, or null when nothing can: a
 * balance, a top-up still being confirmed, or a balance never checked. A cached zero that
 * was never synced proves nothing (a failed key swap, a launch before any refresh).
 */
export function keyReplacementRisk(
  wallet: { balanceMicros: number; lastSyncedAt: number | null },
  hasPendingTopup: boolean
): KeyReplacementRisk | null {
  if (wallet.balanceMicros > 0) return 'balance';
  if (hasPendingTopup) return 'pending_topup';
  if (wallet.lastSyncedAt === null) return 'unknown_balance';
  return null;
}

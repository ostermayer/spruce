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

/**
 * What the credits sheet says when a paid top-up's key is not the key in use: the credits
 * went to the key that was removed from this device, or to a different key than the one it
 * uses now. Restoring that key brings them back either way.
 */
export function creditsOnOtherKeyMessage(keyInUse: boolean): string {
  return keyInUse
    ? 'This payment went to a different recovery key than the one on this device. Restore that key to use these credits.'
    : 'These credits went to the recovery key that was removed from this device. Restore that key to get them back.';
}

/** What the credits sheet does with the invoice it shows once the key in use changes. */
export type InvoiceOnKeyChange = 'keep' | 'show_other_key' | 'back_to_packs';

/** Sheet phases whose invoice was paid: the receipt, or the note that it went to another key. */
const PAID_INVOICE_PHASES: ReadonlySet<string> = new Set(['settled', 'other_wallet']);

/**
 * The credits sheet's invoice while the key in use is not the invoice's own (the key was
 * removed, or a restore replaced it): it leaves the sheet, its poll and countdown with it, as
 * paying it would credit a key this device no longer uses. A paid one (settled, or seen paying)
 * says where its credits went; any other goes back to the pack choice.
 */
export function invoiceOnKeyChange(
  view: { invoiceKey: string | null | undefined; phase: string; status: string },
  keyInUse: string | null
): InvoiceOnKeyChange {
  if (view.invoiceKey && view.invoiceKey === keyInUse) return 'keep';
  return PAID_INVOICE_PHASES.has(view.phase) || view.status === 'Processing' ? 'show_other_key' : 'back_to_packs';
}

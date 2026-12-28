/**
 * Credits strip visibility rule for the Notes tab header.
 *
 * Shown only when credits are low (at most $1.00 / 1,000,000 micros) or when no wallet
 * balance is available yet, keeping the library clean when topped up.
 */

import { formatUsdFromMicros } from './notesModel';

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

/** What a restore could strand on the key in use, as the listener is asked about it. */
export interface ReplacementRisk {
  creditKey: string;
  balanceMicros: number;
  /** The balance was never checked with the server. */
  unchecked: boolean;
  /** Its top-ups still being confirmed; null when the saved ones could not be read. */
  pendingIds: readonly string[] | null;
}

/** Whether agreeing to `accepted` covers `risk`: the same key, no more credits, no new top-up. */
function coversRisk(accepted: ReplacementRisk, risk: ReplacementRisk): boolean {
  const seen = accepted.pendingIds;
  const pendingCovered =
    seen === null || (risk.pendingIds !== null && risk.pendingIds.every((id) => seen.includes(id)));
  return (
    accepted.creditKey === risk.creditKey &&
    risk.balanceMicros <= accepted.balanceMicros &&
    (accepted.unchecked || !risk.unchecked) &&
    pendingCovered
  );
}

/**
 * The risk a restore must still ask about, or null when it may switch keys. What the listener
 * agreed to (`accepted`) is not asked again; a grown balance or a new top-up since is. `pending`
 * is null when the saved top-ups could not be read, which asks too.
 */
export function replacementRiskToConfirm(
  wallet: { creditKey: string | null; balanceMicros: number; lastSyncedAt: number | null },
  nextKey: string,
  pending: readonly { invoiceId: string; creditKey?: string }[] | null,
  accepted: ReplacementRisk | null
): ReplacementRisk | null {
  const { creditKey, balanceMicros, lastSyncedAt } = wallet;
  if (!creditKey || creditKey === nextKey) return null;
  const pendingIds =
    pending && pending.filter((topup) => topup.creditKey === creditKey).map((topup) => topup.invoiceId);
  if (!keyReplacementRisk(wallet, pendingIds === null || pendingIds.length > 0)) return null;
  const risk = { creditKey, balanceMicros, unchecked: lastSyncedAt === null, pendingIds };
  return accepted && coversRisk(accepted, risk) ? null : risk;
}

/** The warning before a restore replaces the key in use. */
export function keyReplacementMessage(risk: ReplacementRisk): string {
  const facts: string[] = [];
  if (risk.balanceMicros > 0) facts.push(`This device already has ${formatUsdFromMicros(risk.balanceMicros)} in credits.`);
  else if (risk.unchecked) facts.push("This device hasn't checked the credits on its current key yet.");
  if (risk.pendingIds === null) facts.push("Spruce couldn't check for a top-up that is still being confirmed.");
  else if (risk.pendingIds.length > 0) facts.push('A top-up on this device is still being confirmed.');
  return `${facts.join(' ')} Restoring a different key switches to that key, and you can only get any credits on the current key back by restoring it again.\n\nCopy your current key first so nothing is lost.`;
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
/** Invoice statuses a poll reports once the invoice is paid, or being paid. */
const PAID_INVOICE_STATUSES: ReadonlySet<string> = new Set(['Processing', 'Settled']);

/** Whether `invoiceKey` is the key in use: an invoice that names no key never is. */
function isKeyInUse(invoiceKey: string | null | undefined, keyInUse: string | null): boolean {
  return !!invoiceKey && invoiceKey === keyInUse;
}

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
  if (isKeyInUse(view.invoiceKey, keyInUse)) return 'keep';
  return PAID_INVOICE_PHASES.has(view.phase) || PAID_INVOICE_STATUSES.has(view.status) ? 'show_other_key' : 'back_to_packs';
}

/**
 * Whether a poll or quote answer may still act for `invoice`: it is the invoice on the sheet,
 * and its key is in use. A key change takes the invoice off the sheet at its next render
 * (`invoiceOnKeyChange`); this says so at once, so an answer that lands first changes nothing.
 */
export function invoiceStillShown(
  invoice: { invoiceId: string; creditKey?: string | null },
  shownInvoiceId: string | null | undefined,
  keyInUse: string | null
): boolean {
  return invoice.invoiceId === shownInvoiceId && isKeyInUse(invoice.creditKey, keyInUse);
}

/**
 * Whether the note that a payment went to another key may go: that key (`paidKey`) is in use
 * again, restored, and its balance shows the credits.
 */
export function paidKeyBackInUse(paidKey: string | null, keyInUse: string | null): boolean {
  return isKeyInUse(paidKey, keyInUse);
}

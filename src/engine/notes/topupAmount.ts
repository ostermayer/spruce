/**
 * Custom top-up amount parsing for the Credits screen. Accepts a dot or a comma as the
 * decimal mark ("15.50" and "15,50"), so a European keyboard never silently falls back
 * to the selected pack.
 */

export interface TopupBounds {
  minUsd: number;
  maxUsd: number;
}

export type CustomTopupAmount =
  | { status: 'empty' }
  | { status: 'unparseable' }
  | { status: 'out_of_range'; amountUsd: number }
  | { status: 'ok'; amountUsd: number };

const CENTS_PER_USD = 100;
/** Whole dollars with up to two decimals after one "." or ",", e.g. 15, 15.5, 15,50, .5 */
const AMOUNT_RE = /^(?:\d+(?:[.,]\d{0,2})?|[.,]\d{1,2})$/;
const LEADING_DOLLAR_RE = /^\$\s*/;

export function parseCustomTopupUsd(text: string, bounds: TopupBounds): CustomTopupAmount {
  const trimmed = text.trim();
  if (!trimmed) return { status: 'empty' };
  const cleaned = trimmed.replace(LEADING_DOLLAR_RE, '');
  if (!AMOUNT_RE.test(cleaned)) return { status: 'unparseable' };

  const value = Number(cleaned.replace(',', '.'));
  if (!Number.isFinite(value)) return { status: 'unparseable' };

  const amountUsd = Math.round(value * CENTS_PER_USD) / CENTS_PER_USD;
  if (amountUsd < bounds.minUsd || amountUsd > bounds.maxUsd) {
    return { status: 'out_of_range', amountUsd };
  }
  return { status: 'ok', amountUsd };
}

/** The amount controls set to `amountUsd`: its pack, or the custom field when no pack has it. */
export function amountSelection(
  amountUsd: number,
  packs: readonly number[]
): { packUsd: number | null; customText: string } {
  // To the cent, as the custom field and the server take it.
  const roundedUsd = Math.round(amountUsd * CENTS_PER_USD) / CENTS_PER_USD;
  return packs.includes(roundedUsd)
    ? { packUsd: roundedUsd, customText: '' }
    : { packUsd: null, customText: String(roundedUsd) };
}

/** "$1", "$0.50", "$100" — whole dollars without trailing zeros. */
export function formatTopupLimitUsd(usd: number): string {
  return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;
}

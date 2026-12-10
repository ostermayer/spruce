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

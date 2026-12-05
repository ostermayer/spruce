/**
 * Display helpers for a Lightning invoice the user pays from a wallet app
 * (the Notes credit top-up sheet).
 *
 * Pure TypeScript (no React Native / Expo imports) so node:test covers it.
 */

import { buildWalletDeepLink, formatSats } from './value4value';

const MS_PER_SECOND = 1_000;
const SECONDS_PER_MINUTE = 60;

/** The universal `lightning:` URI for a BOLT11 invoice. Throws on an invalid invoice. */
export function buildLightningPaymentUri(bolt11: string): string {
  return buildWalletDeepLink('lightning', bolt11);
}

/** `3150` -> `"3,150 sats"`. */
export function formatSatsAmount(sats: number): string {
  return `${formatSats(Math.round(sats))} sats`;
}

/**
 * Invoice expiry countdown as `m:ss`. Rounds up, so the sheet shows `0:01`
 * until the invoice has really expired.
 */
export function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / MS_PER_SECOND));
  const mins = Math.floor(totalSec / SECONDS_PER_MINUTE);
  const secs = totalSec % SECONDS_PER_MINUTE;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

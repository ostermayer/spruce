/**
 * Podcasting 2.0 Value-for-Value (V4V) Lightning Zaps & Boostagrams Engine.
 *
 * Pure TypeScript module (zero React Native / Expo imports) so it compiles and
 * runs directly in both Metro (iOS/Android) and Node.js (`node:test`).
 *
 * Scope:
 *  - One-time Episode Zaps & Podcast Zaps via any Lightning wallet on the device
 *  - Zero custody, zero accounts, zero realtime streaming timers
 *  - Full Podcasting 2.0 `<podcast:value>` / `<podcast:valueRecipient>` parsing
 *  - Fee-first proportional split math using the Largest Remainder Method
 *  - Canonical Podcasting 2.0 Boostagram TLV 7629169 JSON payload generation
 *  - Strict HTTPS-only LNURL-pay (LUD-06 / LUD-12 / LUD-16 / LUD-21) invoice resolution
 *  - Safe deep-link generation for universal `lightning:` & popular mobile wallets
 *  - Keysend node fallback URI + copyable Boostagram TLV payload
 */

import { classifyFeedPrivacy, classifyFeedShape } from '../discovery/feedPrivacy';
import { isRestoredCopyGuid } from '../notes/archiveIdentity';
import type { CaptureAccess } from '../notes/captureKeys';
import { identifierCarriesToken } from '../utils/mediaAccess';
import { isPublicHostname } from '../utils/publicHost';
import lightningWalletsConfig from './lightningWallets.json';

export type ValueRecipientType = 'node' | 'lnaddress';

export interface ValueRecipient {
  name: string;
  type: ValueRecipientType;
  address: string;
  split: number;
  customKey?: string;
  customValue?: string;
  fee?: boolean;
}

export interface ValueBlock {
  type: 'lightning';
  method: string;
  suggestedBtc?: number;
  recipients: ValueRecipient[];
}

export interface ValueSplitAllocation {
  recipient: ValueRecipient;
  sats: number;
  percentage: number;
}

export interface BoostagramParams {
  podcastTitle: string;
  feedUrl: string;
  feedAccess: CaptureAccess;
  episodeTitle?: string;
  episodeGuid?: string;
  positionSec?: number;
  totalSats: number;
  senderName?: string;
  message?: string;
}

export interface BoostagramPayload {
  action: 'boost';
  app_name: 'Spruce';
  podcast: string;
  url?: string;
  episode?: string;
  guid?: string;
  ts?: number;
  value_msat_total: number;
  sender_name?: string;
  message?: string;
}

export interface LnurlPayInvoiceResult {
  bolt11: string;
  verifyUrl?: string;
}

export type WalletVerificationSource = 'source' | 'device-test';

export interface WalletConfigEntry {
  id: string;
  name: string;
  scheme: string;
  invoiceUrl: string;
  androidPackage?: string;
  keysend?: boolean;
  verified: WalletVerificationSource;
}

export interface WalletAppDescriptor {
  id: string;
  name: string;
  scheme: string;
  probeUrl: string;
  invoiceUrl: string;
  androidPackage?: string;
  supportsKeysendDeepLink?: boolean;
  verified: WalletVerificationSource;
}

export interface KeysendFallbackInfo {
  deepLinkUrl: string;
  zeusDeepLinkUrl: string;
  pubkey: string;
  sats: number;
  customKey?: string;
  customValue?: string;
  boostagramTlvKey: 7629169;
  boostagramJson: string;
  copyText: string;
}

export const BOOSTAGRAM_TLV_KEY = 7629169 as const;

const DECIMAL_TLV_KEY_RE = /^\+?\d+$/;
const HEX_TLV_KEY_RE = /^0x[0-9a-f]+$/i;
const HEX_RADIX = 16;

/** True when a record key names TLV 7629169 in any spelling a wallet reads as that number. */
function isBoostagramKey(customKey: string): boolean {
  const key = customKey.trim();
  if (DECIMAL_TLV_KEY_RE.test(key)) {
    return key.replace(/^\+/, '').replace(/^0+(?=\d)/, '') === String(BOOSTAGRAM_TLV_KEY);
  }
  return HEX_TLV_KEY_RE.test(key) && Number.parseInt(key.slice(2), HEX_RADIX) === BOOSTAGRAM_TLV_KEY;
}

/**
 * A recipient's custom record, unless it sits on the Boostagram key: there the Boostagram
 * wins and the record is dropped (a feed must not replace the listener's message and amount).
 */
function recipientCustomRecord(customKey?: string, customValue?: string): Pick<ValueRecipient, 'customKey' | 'customValue'> {
  if (customKey && isBoostagramKey(customKey)) return {};
  return {
    ...(customKey ? { customKey } : {}),
    ...(customValue ? { customValue } : {}),
  };
}

/**
 * The record a Zap sends with a recipient's payment. Every payment path and the Zap sheet read
 * it through here, so a block stored before a rule changed is held to today's rule.
 */
export function zapCustomRecord(
  recipient: Pick<ValueRecipient, 'customKey' | 'customValue'>
): Pick<ValueRecipient, 'customKey' | 'customValue'> {
  return recipientCustomRecord(recipient.customKey, recipient.customValue);
}

export const DEFAULT_ZAP_PRESET_SATS = [100, 500, 1000, 2500, 5000, 10000] as const;

const rawWalletEntries = lightningWalletsConfig.wallets as readonly WalletConfigEntry[];

/**
 * Non-wallet URL schemes queried by the app (shared with `plugins/withCloudBackup.js`).
 */
export const EXTRA_QUERY_SCHEMES: readonly string[] = Object.freeze(
  lightningWalletsConfig.extraQuerySchemes.map((scheme) => scheme.trim().toLowerCase())
);

/**
 * Supported Lightning wallet deep-link descriptors, built from `lightningWallets.json`.
 * The same file drives iOS `LSApplicationQueriesSchemes` and Android `<queries>`
 * via `plugins/withCloudBackup.js`.
 */
export const LIGHTNING_WALLETS: readonly WalletAppDescriptor[] = Object.freeze(
  rawWalletEntries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    scheme: entry.scheme,
    probeUrl: `${entry.scheme}:`,
    invoiceUrl: entry.invoiceUrl,
    ...(entry.androidPackage ? { androidPackage: entry.androidPackage } : {}),
    ...(entry.keysend ? { supportsKeysendDeepLink: true } : {}),
    verified: entry.verified,
  }))
);

/**
 * Deduplicated URL schemes queried on iOS and Android, built from `lightningWallets.json`.
 */
export const LIGHTNING_QUERY_SCHEMES: readonly string[] = Object.freeze(
  Array.from(
    new Set([
      ...LIGHTNING_WALLETS.map((wallet) => wallet.scheme.trim().toLowerCase()),
      ...EXTRA_QUERY_SCHEMES,
    ])
  )
);

const WALLET_INVOICE_TEMPLATES = new Map<string, string>(
  LIGHTNING_WALLETS.map((wallet) => [wallet.scheme.trim().toLowerCase(), wallet.invoiceUrl])
);

const LNURL_TIMEOUT_MS = 15_000;
// Verify checks repeat every few seconds, so one slow check must not stall the rest.
const LNURL_VERIFY_TIMEOUT_MS = 8_000;
const MAX_LNURL_RESPONSE_BYTES = 512 * 1024; // 512 KB guard

const LN_ADDRESS_BASIC_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const LN_USER_SAFE_RE = /^[a-zA-Z0-9._+-]{1,128}$/;
const NODE_PUBKEY_HEX_RE = /^[0-9a-fA-F]{66}$/;
const BECH32_LNURL_RE = /^lnurl1[02-9ac-hj-np-z]{6,}$/i;
// Strict BOLT #11 HRP + Bech32 data charset (excludes 1, b, i, o in data part)
const BOLT11_INVOICE_RE =
  /^(lnbcrt|lnbc|lntb)(?:([1-9]\d{0,18})([munp]?))?1([02-9ac-hj-np-z]{6,})$/i;

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function getAttr(node: unknown, attr: string): string {
  if (!node || typeof node !== 'object') return '';
  const obj = node as Record<string, unknown>;
  const direct = obj[`@_${attr}`] ?? obj[attr];
  if (typeof direct === 'string') return direct.trim();
  if (typeof direct === 'number' || typeof direct === 'boolean') return String(direct);

  // Case-insensitive attribute fallback (e.g. @_customkey / @_customKey)
  const targetPrefixed = `@_${attr}`.toLowerCase();
  const targetBare = attr.toLowerCase();
  for (const [k, v] of Object.entries(obj)) {
    const lk = k.toLowerCase();
    if (lk === targetPrefixed || lk === targetBare) {
      if (typeof v === 'string') return v.trim();
      if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    }
  }
  return '';
}

function getNodesByLocalName(
  node: Record<string, unknown>,
  localName: string
): unknown[] {
  const lowerTarget = localName.toLowerCase();
  const preferredKey = `podcast:${localName}`;
  const out: unknown[] = [];

  if (preferredKey in node) {
    out.push(...asArray(node[preferredKey]));
  }
  if (localName in node) {
    out.push(...asArray(node[localName]));
  }

  for (const [key, val] of Object.entries(node)) {
    if (key === preferredKey || key === localName || key.startsWith('@_')) {
      continue;
    }
    const lowerKey = key.toLowerCase();
    if (lowerKey === lowerTarget || lowerKey.endsWith(`:${lowerTarget}`)) {
      out.push(...asArray(val));
    }
  }
  return out;
}

function parseFeeFlag(raw: unknown): boolean {
  if (raw === true || raw === 1) return true;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    return lower === 'true' || lower === '1' || lower === 'yes';
  }
  return false;
}

function parseOptionalStringField(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw);
  }
  return undefined;
}

function normalizeRecipient(fields: {
  name?: unknown;
  type?: unknown;
  address?: unknown;
  split?: unknown;
  customKey?: unknown;
  customValue?: unknown;
  fee?: unknown;
}): ValueRecipient | null {
  const recipientTypeRaw =
    typeof fields.type === 'string' ? fields.type.trim().toLowerCase() : '';
  if (recipientTypeRaw !== 'node' && recipientTypeRaw !== 'lnaddress') {
    return null;
  }

  const address = typeof fields.address === 'string' ? fields.address.trim() : '';
  if (!address) return null;

  if (recipientTypeRaw === 'lnaddress' && !isValidLnAddress(address)) {
    return null;
  }
  if (recipientTypeRaw === 'node' && !isValidNodeAddress(address)) {
    return null;
  }

  const split =
    typeof fields.split === 'number'
      ? fields.split
      : Number.parseFloat(String(fields.split ?? '').trim());
  if (!Number.isFinite(split) || split <= 0) return null;

  const rawName = parseOptionalStringField(fields.name);
  const name = rawName || (recipientTypeRaw === 'lnaddress' ? address : 'Creator');
  const record = recipientCustomRecord(
    parseOptionalStringField(fields.customKey),
    parseOptionalStringField(fields.customValue)
  );
  const fee = parseFeeFlag(fields.fee) ? true : undefined;

  return {
    name,
    type: recipientTypeRaw,
    address,
    split,
    ...record,
    ...(fee ? { fee } : {}),
  };
}

function isSafePublicHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (!isPublicHostname(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Strictly validates a Lightning Address (`user@domain.tld`) for safe LUD-16 HTTPS resolution.
 */
export function isValidLnAddress(address: string): boolean {
  const trimmed = address.trim();
  if (!trimmed || !LN_ADDRESS_BASIC_RE.test(trimmed)) return false;
  const parts = trimmed.split('@');
  if (parts.length !== 2) return false;
  const [user, host] = parts;
  if (!user || !host) return false;
  if (user === '.' || user === '..' || !LN_USER_SAFE_RE.test(user)) return false;
  if (!isPublicHostname(host)) return false;
  return true;
}

/**
 * Validates a Podcasting 2.0 `node` address: 66-character hex pubkey or Bech32 `lnurl1...`.
 */
export function isValidNodeAddress(address: string): boolean {
  const trimmed = address.trim();
  if (!trimmed) return false;
  return NODE_PUBKEY_HEX_RE.test(trimmed) || BECH32_LNURL_RE.test(trimmed);
}

/**
 * Strictly validates a BOLT11 Lightning invoice (`lnbc...`, `lntb...`, `lnbcrt...`)
 * against the BOLT #11 HRP and Bech32 data charset (`02-9ac-hj-np-z`, single-case).
 */
export function isValidBolt11(bolt11: string): boolean {
  const cleaned = bolt11.trim().replace(/^lightning:/i, '');
  if (!cleaned) return false;
  if (cleaned !== cleaned.toLowerCase() && cleaned !== cleaned.toUpperCase()) {
    return false;
  }
  return BOLT11_INVOICE_RE.test(cleaned);
}

/**
 * Decodes the BOLT #11 human-readable amount into exact millisatoshis (`bigint`).
 * Returns `null` for invalid BOLT11 strings, amountless invoices, or invalid
 * sub-millisatoshi pico-BTC amounts (e.g. `15p`).
 */
export function decodeBolt11AmountMsat(bolt11: string): bigint | null {
  const cleaned = bolt11.trim().replace(/^lightning:/i, '');
  if (!isValidBolt11(cleaned)) return null;

  const match = cleaned.toLowerCase().match(BOLT11_INVOICE_RE);
  if (!match) return null;

  const digits = match[2];
  const multiplier = match[3] ?? '';
  if (!digits) return null; // Amountless invoice

  const value = BigInt(digits);
  if (value <= 0n) return null;

  switch (multiplier) {
    case '':
      // Whole BTC = 100,000,000 sats = 100,000,000,000 msat
      return value * 100_000_000_000n;
    case 'm':
      // milli-BTC (0.001 BTC) = 100,000,000 msat
      return value * 100_000_000n;
    case 'u':
      // micro-BTC (0.000001 BTC) = 100,000 msat
      return value * 100_000n;
    case 'n':
      // nano-BTC (0.000000001 BTC) = 100 msat
      return value * 100n;
    case 'p':
      // pico-BTC (0.1 msat): per BOLT #11, last digit must be 0
      if (value % 10n !== 0n) return null;
      return value / 10n;
    default:
      return null;
  }
}

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_CHECKSUM_WORDS = 6;
const BECH32_WORD_BASE = 32;
const BOLT11_SIGNATURE_WORDS = 104;
const BOLT11_TIMESTAMP_WORDS = 7;
const BOLT11_FIELD_HEADER_WORDS = 3; // 1 type word + 2 data-length words
const BOLT11_EXPIRY_FIELD_TYPE = 6; // `x`
const BOLT11_DEFAULT_EXPIRY_SEC = 3600;

function bech32WordsToNumber(words: readonly number[]): number {
  return words.reduce((value, word) => value * BECH32_WORD_BASE + word, 0);
}

function readBolt11TaggedField(fields: readonly number[], fieldType: number): number | undefined {
  let offset = BOLT11_TIMESTAMP_WORDS;
  while (offset + BOLT11_FIELD_HEADER_WORDS <= fields.length) {
    const length = bech32WordsToNumber(fields.slice(offset + 1, offset + BOLT11_FIELD_HEADER_WORDS));
    const start = offset + BOLT11_FIELD_HEADER_WORDS;
    if (start + length > fields.length) return undefined;
    if (fields[offset] === fieldType) {
      return bech32WordsToNumber(fields.slice(start, start + length));
    }
    offset = start + length;
  }
  return undefined;
}

/**
 * Decodes when a BOLT #11 invoice expires, in epoch milliseconds: its
 * timestamp plus its `x` expiry field (3600 s when absent, per the spec).
 * Returns `null` for invoices too malformed to read.
 */
export function decodeBolt11ExpiresAtMs(bolt11: string): number | null {
  const cleaned = bolt11.trim().replace(/^lightning:/i, '').toLowerCase();
  if (!isValidBolt11(cleaned)) return null;
  const dataPart = cleaned.slice(cleaned.lastIndexOf('1') + 1);
  const words = Array.from(dataPart, (char) => BECH32_CHARSET.indexOf(char));
  const fieldCount = words.length - BECH32_CHECKSUM_WORDS - BOLT11_SIGNATURE_WORDS;
  if (fieldCount < BOLT11_TIMESTAMP_WORDS) return null;
  const fields = words.slice(0, fieldCount);
  const timestampSec = bech32WordsToNumber(fields.slice(0, BOLT11_TIMESTAMP_WORDS));
  const expirySec =
    readBolt11TaggedField(fields, BOLT11_EXPIRY_FIELD_TYPE) ?? BOLT11_DEFAULT_EXPIRY_SEC;
  return (timestampSec + expirySec) * 1000;
}

/**
 * Parses Podcasting 2.0 `<podcast:value type="lightning">` and child
 * `<podcast:valueRecipient>` elements from `fast-xml-parser` output
 * (`attributeNamePrefix: '@_'`, `textNodeName: '#text'`).
 *
 * Tolerates custom/default XML namespace prefixes (`podcast:value`, `value`, `p:value`),
 * single object vs array elements, and case/type variations on attributes.
 * Accepts either a `<channel>` node or an `<item>` node.
 * Picks the first `type="lightning"` block with at least one valid recipient.
 */
export function parseValueBlockFromNode(
  node: Record<string, unknown>
): ValueBlock | undefined {
  if (!node || typeof node !== 'object') return undefined;

  const rawValues = getNodesByLocalName(node, 'value');
  if (rawValues.length === 0) return undefined;

  for (const rawValue of rawValues) {
    if (!rawValue || typeof rawValue !== 'object') continue;
    const valObj = rawValue as Record<string, unknown>;

    const valueType = getAttr(valObj, 'type').toLowerCase();
    if (valueType !== 'lightning') continue;

    const method = (getAttr(valObj, 'method') || 'keysend').toLowerCase();
    const suggestedRaw = getAttr(valObj, 'suggested');
    const parsedSuggested = suggestedRaw ? Number.parseFloat(suggestedRaw) : Number.NaN;
    const suggestedBtc =
      Number.isFinite(parsedSuggested) && parsedSuggested > 0
        ? parsedSuggested
        : undefined;

    const rawRecipients = getNodesByLocalName(valObj, 'valueRecipient');
    const recipients: ValueRecipient[] = [];

    for (const rawRecipient of rawRecipients) {
      if (!rawRecipient || typeof rawRecipient !== 'object') continue;
      const recipient = normalizeRecipient({
        name: getAttr(rawRecipient, 'name'),
        type: getAttr(rawRecipient, 'type'),
        address: getAttr(rawRecipient, 'address'),
        split: getAttr(rawRecipient, 'split'),
        customKey: getAttr(rawRecipient, 'customKey'),
        customValue: getAttr(rawRecipient, 'customValue'),
        fee: getAttr(rawRecipient, 'fee'),
      });
      if (recipient) {
        recipients.push(recipient);
      }
    }

    if (recipients.length > 0) {
      return {
        type: 'lightning',
        method,
        ...(suggestedBtc !== undefined ? { suggestedBtc } : {}),
        recipients,
      };
    }
  }

  return undefined;
}

/**
 * Converts a Podcast Index API v1.0 `feed.value` (or `episode.value`) JSON object
 * into a canonical `ValueBlock`.
 *
 * Supports both Podcast Index API shape (`{ model: { type, method, suggested }, destinations: [...] }`)
 * and flat `{ type, method, suggested, destinations | recipients: [...] }` shapes (single or array).
 */
export function parseValueBlockFromPodcastIndexJson(
  piValueObj: unknown
): ValueBlock | undefined {
  if (!piValueObj || typeof piValueObj !== 'object') return undefined;

  const candidates = asArray(piValueObj);
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const obj = candidate as Record<string, unknown>;
    const model =
      obj.model && typeof obj.model === 'object'
        ? (obj.model as Record<string, unknown>)
        : obj;

    const valueType =
      typeof model.type === 'string' ? model.type.trim().toLowerCase() : '';
    if (valueType !== 'lightning') continue;

    const method =
      typeof model.method === 'string' && model.method.trim()
        ? model.method.trim().toLowerCase()
        : 'keysend';

    const suggestedCandidate = model.suggested ?? model.suggestedBtc;
    const parsedSuggested =
      typeof suggestedCandidate === 'number'
        ? suggestedCandidate
        : typeof suggestedCandidate === 'string' && suggestedCandidate.trim()
          ? Number.parseFloat(suggestedCandidate.trim())
          : Number.NaN;
    const suggestedBtc =
      Number.isFinite(parsedSuggested) && parsedSuggested > 0
        ? parsedSuggested
        : undefined;

    const rawDestinations = asArray(
      (obj.destinations ?? obj.recipients) as unknown
    );
    const recipients: ValueRecipient[] = [];

    for (const rawDest of rawDestinations) {
      if (!rawDest || typeof rawDest !== 'object') continue;
      const dest = rawDest as Record<string, unknown>;
      const recipient = normalizeRecipient({
        name: dest.name,
        type: dest.type,
        address: dest.address,
        split: dest.split,
        customKey: dest.customKey ?? dest.customkey,
        customValue: dest.customValue ?? dest.customvalue,
        fee: dest.fee,
      });
      if (recipient) {
        recipients.push(recipient);
      }
    }

    if (recipients.length > 0) {
      return {
        type: 'lightning',
        method,
        ...(suggestedBtc !== undefined ? { suggestedBtc } : {}),
        recipients,
      };
    }
  }

  return undefined;
}

/**
 * Resolves the effective Podcasting 2.0 ValueBlock:
 * an episode-level `<podcast:value>` overrides the show-level `<podcast:value>`.
 */
export function resolveEffectiveValueBlock(
  episodeValue?: ValueBlock | null,
  podcastValue?: ValueBlock | null
): ValueBlock | undefined {
  if (episodeValue && episodeValue.recipients.length > 0) {
    return episodeValue;
  }
  if (podcastValue && podcastValue.recipients.length > 0) {
    return podcastValue;
  }
  return undefined;
}

/**
 * Calculates integer satoshi splits for a ValueBlock per the Podcasting 2.0 spec:
 *  1. `fee === true` recipients receive their `split%` of `totalSats` first.
 *     (If total fee splits >= 100%, fees share 100% of `totalSats` proportionally.)
 *  2. Remaining satoshis are distributed proportionally among non-fee recipients
 *     according to their `split` weights.
 *  3. Uses the Largest Remainder Method (Hamilton method) for exact integer rounding
 *     so the sum never exceeds `totalSats` and equals `totalSats` whenever non-fee
 *     recipients exist (or fee splits >= 100%).
 *  4. Filters out 0-sat allocations cleanly.
 */
export function calculateValueSplits(
  valueBlock: ValueBlock,
  totalSats: number
): ValueSplitAllocation[] {
  const cleanTotal = Math.floor(totalSats);
  if (
    !valueBlock ||
    !Array.isArray(valueBlock.recipients) ||
    !Number.isFinite(cleanTotal) ||
    cleanTotal <= 0
  ) {
    return [];
  }

  const validRecipients = valueBlock.recipients.filter(
    (r) => r && Number.isFinite(r.split) && r.split > 0
  );
  if (validRecipients.length === 0) return [];

  const feeRecipients = validRecipients.filter((r) => r.fee === true);
  const nonFeeRecipients = validRecipients.filter((r) => r.fee !== true);

  const feeSplitSum = feeRecipients.reduce((sum, r) => sum + r.split, 0);
  const nonFeeSplitSum = nonFeeRecipients.reduce((sum, r) => sum + r.split, 0);

  // Compute exact (floating-point) sat target for every recipient in original order
  const entries = validRecipients.map((recipient, index) => {
    let exactSats = 0;
    if (feeSplitSum >= 100) {
      exactSats =
        recipient.fee === true ? (cleanTotal * recipient.split) / feeSplitSum : 0;
    } else if (recipient.fee === true) {
      exactSats = (cleanTotal * recipient.split) / 100;
    } else if (nonFeeSplitSum > 0) {
      const remainingPool = (cleanTotal * (100 - feeSplitSum)) / 100;
      exactSats = (remainingPool * recipient.split) / nonFeeSplitSum;
    }

    const floored = Math.floor(exactSats);
    const remainder = exactSats - floored;

    return {
      index,
      recipient,
      exactSats,
      sats: floored,
      remainder,
    };
  });

  const targetBudget =
    nonFeeRecipients.length > 0 || feeSplitSum >= 100
      ? cleanTotal
      : Math.min(cleanTotal, Math.round((cleanTotal * feeSplitSum) / 100));

  let allocatedSum = entries.reduce((sum, e) => sum + e.sats, 0);

  // Guard against floating-point overshoot (should never happen with floor, kept defensive)
  if (allocatedSum > targetBudget) {
    const excess = allocatedSum - targetBudget;
    const sortedBySmallestRem = [...entries]
      .filter((e) => e.sats > 0)
      .sort((a, b) => a.remainder - b.remainder || b.index - a.index);
    for (let i = 0; i < excess && i < sortedBySmallestRem.length; i++) {
      sortedBySmallestRem[i].sats -= 1;
      allocatedSum -= 1;
    }
  }

  // Largest Remainder Method distribution
  const satsToDistribute = Math.max(0, targetBudget - allocatedSum);
  if (satsToDistribute > 0) {
    const ranked = [...entries]
      .filter((e) => e.exactSats > 0)
      .sort((a, b) => {
        const diff = b.remainder - a.remainder;
        if (Math.abs(diff) > 1e-12) return diff;
        if (b.exactSats !== a.exactSats) return b.exactSats - a.exactSats;
        return a.index - b.index;
      });

    for (let i = 0; i < satsToDistribute && i < ranked.length; i++) {
      ranked[i].sats += 1;
    }
  }

  return entries
    .filter((e) => e.sats > 0)
    .map((e) => ({
      recipient: e.recipient,
      sats: e.sats,
      percentage: Math.round((e.sats / cleanTotal) * 1000) / 10,
    }));
}

/**
 * Builds the canonical Podcasting 2.0 Boostagram TLV `7629169` JSON payload.
 */
export function buildBoostagramPayload(params: BoostagramParams): BoostagramPayload {
  const cleanSats = Number.isFinite(params.totalSats)
    ? Math.max(0, Math.floor(params.totalSats))
    : 0;
  const podcast = params.podcastTitle.trim();
  const url = params.feedUrl.trim();
  const access = params.feedAccess;
  const shareUrl = access && !access.isImportedMedia && !access.isPrivateFeed && !classifyFeedPrivacy(url, access);
  const episode = params.episodeTitle?.trim();
  const guid = params.episodeGuid?.trim();
  // A private item's link may serve as its GUID, including an access token in the path.
  const guidShape = guid && !shareUrl ? classifyFeedShape(guid) : null;
  const shareGuid = guid && !isRestoredCopyGuid(guid) && !identifierCarriesToken(guid) &&
    guidShape !== 'path-token' && guidShape !== 'private-path';
  const senderName = params.senderName?.trim().slice(0, 100);
  const message = params.message?.trim().slice(0, 500);
  const ts =
    typeof params.positionSec === 'number' && Number.isFinite(params.positionSec)
      ? Math.max(0, Math.floor(params.positionSec))
      : undefined;

  return {
    action: 'boost',
    app_name: 'Spruce',
    podcast,
    ...(shareUrl ? { url } : {}),
    ...(episode ? { episode } : {}),
    ...(shareGuid ? { guid } : {}),
    ...(ts !== undefined ? { ts } : {}),
    value_msat_total: cleanSats * 1000,
    ...(senderName ? { sender_name: senderName } : {}),
    ...(message ? { message } : {}),
  };
}

/**
 * Formats a concise human-readable Boostagram comment string suitable for
 * LNURL-pay (`comment` query param, truncated to `commentAllowed` by `requestLnurlPayInvoice`).
 */
export function formatBoostagramComment(params: {
  podcastTitle: string;
  episodeTitle?: string;
  senderName?: string;
  message?: string;
  positionSec?: number;
  zapTarget?: 'episode' | 'podcast';
}): string {
  const parts: string[] = [];
  const msg = params.message?.trim();
  const sender = params.senderName?.trim();
  const podcast = params.podcastTitle.trim();
  const episode = params.episodeTitle?.trim();

  if (msg) {
    parts.push(sender ? `${msg} — ${sender}` : msg);
  } else if (sender) {
    parts.push(`Boost from ${sender}`);
  }

  const contextParts: string[] = [];
  if (podcast) contextParts.push(podcast);
  if (episode) contextParts.push(episode);
  if (
    typeof params.positionSec === 'number' &&
    Number.isFinite(params.positionSec) &&
    params.positionSec > 0
  ) {
    const totalSec = Math.floor(params.positionSec);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
    contextParts.push(`@${stamp}`);
  }

  const label = params.zapTarget === 'podcast' ? 'Podcast Zap' : 'Episode Zap';
  if (contextParts.length > 0) {
    parts.push(`[${label}: ${contextParts.join(' • ')} via Spruce]`);
  } else {
    parts.push(`[${label} via Spruce]`);
  }

  return parts.join(' ');
}

/**
 * Converts a Lightning Address (`alice@example.com`) into its strict HTTPS
 * LNURL-pay endpoint (`https://example.com/.well-known/lnurlp/alice`).
 */
export function resolveLnAddressToLnurlpUrl(lnAddress: string): string {
  const trimmed = lnAddress.trim();
  if (!isValidLnAddress(trimmed)) {
    throw new Error(`Invalid Lightning Address: "${lnAddress}"`);
  }

  const [rawUser, rawHost] = trimmed.split('@');
  const user = rawUser.toLowerCase();
  const host = rawHost.toLowerCase();

  const urlStr = `https://${host}/.well-known/lnurlp/${encodeURIComponent(user)}`;
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(`Unable to build valid LNURL-pay URL for "${lnAddress}"`);
  }

  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== host) {
    throw new Error(`Unsafe LNURL-pay URL rejected for "${lnAddress}"`);
  }

  return parsed.toString();
}

async function fetchJsonWithGuard(
  url: string,
  signal?: AbortSignal,
  timeoutMs = LNURL_TIMEOUT_MS
): Promise<Record<string, unknown>> {
  if (!isSafePublicHttpsUrl(url)) {
    throw new Error('Blocked unsafe non-HTTPS or private network LNURL endpoint.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (signal?.aborted) {
    clearTimeout(timer);
    throw new Error('Invoice request was cancelled.');
  }
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });

    if (res.url && !isSafePublicHttpsUrl(res.url)) {
      throw new Error('Blocked unsafe redirect from LNURL endpoint.');
    }

    if (!res.ok) {
      throw new Error(`LNURL server returned HTTP ${res.status}`);
    }

    const contentLen = Number.parseInt(res.headers?.get('content-length') ?? '', 10);
    if (Number.isFinite(contentLen) && contentLen > MAX_LNURL_RESPONSE_BYTES) {
      throw new Error('LNURL response exceeded safety size limit.');
    }

    const text = await res.text();
    if (text.length > MAX_LNURL_RESPONSE_BYTES) {
      throw new Error('LNURL response exceeded safety size limit.');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('LNURL server returned invalid JSON.');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Unexpected LNURL JSON structure.');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (controller.signal.aborted && !signal?.aborted) {
      throw new Error('Lightning invoice request timed out. Please try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Resolves a Lightning Address to a live one-time BOLT11 invoice via LNURL-pay
 * (LUD-06 / LUD-12 / LUD-16 / LUD-21).
 */
export async function requestLnurlPayInvoice(
  lnAddress: string,
  sats: number,
  comment?: string,
  signal?: AbortSignal
): Promise<LnurlPayInvoiceResult> {
  const cleanSats = Math.floor(sats);
  if (!Number.isFinite(cleanSats) || cleanSats <= 0) {
    throw new Error('Zap amount must be at least 1 sat.');
  }

  const msat = cleanSats * 1000;
  const lnurlpUrl = resolveLnAddressToLnurlpUrl(lnAddress);

  // Step 1: Fetch LNURL-pay metadata
  const meta = await fetchJsonWithGuard(lnurlpUrl, signal);
  if (typeof meta.status === 'string' && meta.status.toUpperCase() === 'ERROR') {
    throw new Error(
      typeof meta.reason === 'string' && meta.reason.trim()
        ? meta.reason.trim()
        : `LNURL endpoint rejected ${lnAddress}.`
    );
  }

  if (typeof meta.tag === 'string' && meta.tag !== 'payRequest') {
    throw new Error(`Unsupported LNURL tag "${meta.tag}" for ${lnAddress}.`);
  }

  const callbackRaw = typeof meta.callback === 'string' ? meta.callback.trim() : '';
  if (!callbackRaw || !isSafePublicHttpsUrl(callbackRaw)) {
    throw new Error(`Invalid or non-HTTPS LNURL callback for ${lnAddress}.`);
  }

  const minSendable =
    typeof meta.minSendable === 'number'
      ? meta.minSendable
      : Number(meta.minSendable);
  const maxSendable =
    typeof meta.maxSendable === 'number'
      ? meta.maxSendable
      : Number(meta.maxSendable);

  if (!Number.isFinite(minSendable) || !Number.isFinite(maxSendable)) {
    throw new Error(`LNURL endpoint for ${lnAddress} omitted valid sendable bounds.`);
  }

  if (msat < minSendable || msat > maxSendable) {
    const minSats = Math.max(1, Math.ceil(minSendable / 1000));
    const maxSats = Math.floor(maxSendable / 1000);
    throw new Error(
      `${lnAddress} accepts between ${formatSats(minSats)} and ${formatSats(maxSats)} sats.`
    );
  }

  // Step 2: Build callback URL with amount + optional comment truncated to commentAllowed
  const callbackUrl = new URL(callbackRaw);
  callbackUrl.searchParams.set('amount', String(msat));

  const commentAllowed =
    typeof meta.commentAllowed === 'number' && Number.isFinite(meta.commentAllowed)
      ? Math.max(0, Math.floor(meta.commentAllowed))
      : 0;
  const trimmedComment = comment?.trim();
  if (trimmedComment && commentAllowed > 0) {
    const truncated = Array.from(trimmedComment).slice(0, commentAllowed).join('');
    callbackUrl.searchParams.set('comment', truncated);
  }

  // Step 3: Fetch live BOLT11 invoice
  const invoiceResp = await fetchJsonWithGuard(callbackUrl.toString(), signal);
  if (
    typeof invoiceResp.status === 'string' &&
    invoiceResp.status.toUpperCase() === 'ERROR'
  ) {
    throw new Error(
      typeof invoiceResp.reason === 'string' && invoiceResp.reason.trim()
        ? invoiceResp.reason.trim()
        : `Failed to generate invoice for ${lnAddress}.`
    );
  }

  const pr = typeof invoiceResp.pr === 'string' ? invoiceResp.pr.trim() : '';
  if (!isValidBolt11(pr)) {
    throw new Error(`Invalid BOLT11 Lightning invoice returned by ${lnAddress}.`);
  }

  const expectedMsat = BigInt(msat);
  const decodedMsat = decodeBolt11AmountMsat(pr);
  if (decodedMsat === null) {
    throw new Error(
      `Lightning invoice returned by ${lnAddress} is missing a valid amount.`
    );
  }
  if (decodedMsat !== expectedMsat) {
    throw new Error(
      `Lightning invoice amount mismatch from ${lnAddress}: expected ${msat} msat, received ${decodedMsat.toString()} msat.`
    );
  }

  const verifyRaw =
    typeof invoiceResp.verify === 'string' ? invoiceResp.verify.trim() : '';
  const verifyUrl =
    verifyRaw && isSafePublicHttpsUrl(verifyRaw) ? verifyRaw : undefined;

  return {
    bolt11: pr,
    ...(verifyUrl ? { verifyUrl } : {}),
  };
}

/**
 * A live invoice for one split recipient. A recipient an invoice cannot pay (`canPayByInvoice`)
 * is refused before any request, so its share never reaches the account without its record.
 */
export async function requestRecipientInvoice(
  recipient: ValueRecipient,
  sats: number,
  comment?: string,
  signal?: AbortSignal
): Promise<LnurlPayInvoiceResult> {
  if (!canPayByInvoice(recipient)) {
    throw new Error("Spruce can't pay this share with a Lightning invoice.");
  }
  return requestLnurlPayInvoice(recipient.address, sats, comment, signal);
}

/**
 * Reads an LNURL verify (LUD-21) response. Only a literal `settled: true`
 * proves payment; an error, a pending invoice or any other shape does not.
 */
export function isLnurlVerifySettled(body: Record<string, unknown>): boolean {
  const isError = typeof body.status === 'string' && body.status.toUpperCase() === 'ERROR';
  return !isError && body.settled === true;
}

/** Asks an LNURL verify URL (LUD-21) whether its invoice has been paid. */
export async function checkLnurlPaymentSettled(
  verifyUrl: string,
  signal?: AbortSignal
): Promise<boolean> {
  const body = await fetchJsonWithGuard(verifyUrl, signal, LNURL_VERIFY_TIMEOUT_MS);
  return isLnurlVerifySettled(body);
}

/**
 * Builds a safe mobile deep link to launch a Lightning wallet with a BOLT11 invoice.
 * Formats come from `src/engine/v4v/lightningWallets.json`:
 *  - `lightning` -> `lightning:<bolt11>`
 *  - `phoenix` -> `phoenix:lightning:<bolt11>`
 *  - `zeusln` -> `zeusln:lightning:<bolt11>`
 *  - `muun` -> `muun:<bolt11>`
 *  - `glow` -> `glow:<bolt11>`
 *  - `blink` -> `blink://<bolt11>`
 *  - `alby` -> `alby:lightning:<bolt11>`
 *  - `walletofsatoshi` -> `walletofsatoshi:lightning:<bolt11>`
 *  - `strike` -> `strike:lightning:<bolt11>`
 *  - `bluewallet` -> `bluewallet:lightning:<bolt11>`
 */
export function buildWalletDeepLink(scheme: string, bolt11: string): string {
  const cleanBolt11 = bolt11.trim().replace(/^lightning:/i, '');
  if (!isValidBolt11(cleanBolt11)) {
    throw new Error('Invalid BOLT11 invoice for wallet deep link.');
  }

  const normalizedScheme = scheme.trim().toLowerCase().replace(/:$/, '') || 'lightning';
  const template = WALLET_INVOICE_TEMPLATES.get(normalizedScheme);
  if (!template) {
    throw new Error(`Unsupported wallet URL scheme: "${scheme}"`);
  }

  return template.replace('{invoice}', () => cleanBolt11);
}

/**
 * True when a `type="node"` recipient can be paid through a one-tap wallet
 * deep link. A deep link carries only the pubkey, never TLV custom records.
 * A recipient with `customKey`/`customValue` is a podcaster on a shared node
 * (for example Alby or Fountain): without the record, the node owner gets
 * the sats instead of the podcaster.
 */
export function canOneTapKeysend(recipient: ValueRecipient): boolean {
  const record = zapCustomRecord(recipient);
  return recipient.type === 'node' && !record.customKey && !record.customValue;
}

type ZapRouteFields = Pick<ValueRecipient, 'type' | 'customKey' | 'customValue'>;

/**
 * True when Spruce may pay this recipient with a plain LNURL invoice: a Lightning address with
 * no custom record. An invoice cannot carry the record a share is routed by (a guest on a shared
 * account), so the account would get the sats without it. The share page applies the same rule
 * (`pagePaysByInvoice`, website/clip/clip-zap-math.js in the server repo).
 */
export function canPayByInvoice(recipient: ZapRouteFields): boolean {
  const record = zapCustomRecord(recipient);
  return recipient.type === 'lnaddress' && !record.customKey && !record.customValue;
}

/**
 * True when Spruce can pay this recipient at all: by invoice, or by keysend for a node (a node
 * with a record gets the copy flow). A Lightning address with a record has no such path.
 */
export function canZapRecipient(recipient: ZapRouteFields): boolean {
  return recipient.type === 'node' || canPayByInvoice(recipient);
}

/**
 * Builds a safe keysend deep link + human-readable copy payload (pubkey, sats,
 * customKey/customValue, Boostagram TLV `7629169`) for `type="node"` recipients.
 * Check `canOneTapKeysend` before offering the deep link.
 */
export function buildKeysendFallbackInfo(
  recipient: ValueRecipient,
  sats: number,
  boostagramJson: string
): KeysendFallbackInfo {
  const cleanSats = Number.isFinite(sats) ? Math.max(1, Math.floor(sats)) : 1;
  const address = recipient.address.trim();
  const isBech32Lnurl = BECH32_LNURL_RE.test(address);
  const pubkey = isBech32Lnurl ? address : address.toLowerCase();

  let deepLinkUrl: string;
  let zeusDeepLinkUrl: string;

  if (isBech32Lnurl) {
    deepLinkUrl = `lightning:${address}`;
    zeusDeepLinkUrl = `zeusln:lightning:${address}`;
  } else {
    // Zeus (AddressUtils.processBIP21Uri -> isValidLightningPubKey) and other
    // keysend wallets expect a bare 66-char hex pubkey after `lightning:` with
    // NO query string; appending `?amount=...` causes Zeus to reject the URI
    // and open to its blank home screen.
    deepLinkUrl = `lightning:${pubkey}`;
    zeusDeepLinkUrl = `zeusln:lightning:${pubkey}`;
  }

  // A block stored before feeds dropped such records may still carry one on the Boostagram key.
  const record = zapCustomRecord(recipient);
  const lines: string[] = [
    `Recipient: ${recipient.name}`,
    `Amount: ${formatSats(cleanSats)} sats`,
    isBech32Lnurl ? `LNURL: ${address}` : `Node Pubkey: ${pubkey}`,
  ];
  if (record.customKey) {
    lines.push(`Custom Key: ${record.customKey}`);
  }
  if (record.customValue) {
    lines.push(`Custom Value: ${record.customValue}`);
  }
  lines.push(`Boostagram TLV (${BOOSTAGRAM_TLV_KEY}): ${boostagramJson}`);

  return {
    deepLinkUrl,
    zeusDeepLinkUrl,
    pubkey,
    sats: cleanSats,
    ...record,
    boostagramTlvKey: BOOSTAGRAM_TLV_KEY,
    boostagramJson,
    copyText: lines.join('\n'),
  };
}

/**
 * Formats an integer satoshi amount with comma grouping (e.g. `1000` -> `"1,000"`).
 */
export function formatSats(sats: number): string {
  const n = Math.max(0, Math.floor(Number.isFinite(sats) ? sats : 0));
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

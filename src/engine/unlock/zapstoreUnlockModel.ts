/**
 * Pure Zapstore $2.99-in-sats Lightning Unlock model & API client.
 *
 * Zero React Native / Expo native imports so this module compiles and tests
 * cleanly in Node (`node --test`). Runtime SecureStore / FileSystem persistence
 * wraps this module in `src/engine/unlock/zapstoreUnlock.ts`.
 *
 * Security invariant: NO BTCPay Greenfield API keys ever exist in this app.
 * All BTCPay interactions go through the stateless proxy at
 * `https://spruceapp.fm/api/unlock/*`.
 */

export const UNLOCK_RECEIPT_STORAGE_KEY = 'pine_zapstore_unlock_receipt_v1';
export const DEFAULT_UNLOCK_API_URL = 'https://spruceapp.fm/api/unlock';
export const UNLOCK_PRICE_USD = 2.99;
export const UNLOCK_POLL_INTERVAL_MS = 3_000;
export const UNLOCK_FETCH_TIMEOUT_MS = 12_000;

export type DistributionChannel = 'appstore' | 'playstore' | 'zapstore' | 'direct';

export type UnlockInvoiceStatus =
  | 'New'
  | 'Processing'
  | 'Settled'
  | 'Expired'
  | 'Invalid';

/**
 * Clean serializable unlock receipt persisted in SecureStore and safe to include
 * in iCloud / Google Cloud Backup snapshots (contains no private keys or API secrets).
 */
export interface UnlockReceipt {
  invoiceId: string;
  paidAt: number;
  amountSats: number;
  signature: string;
}

export interface UnlockServerHealth {
  ok: boolean;
  configured: boolean;
  btcpayUrl: string | null;
  priceUsd: number;
}

export interface UnlockInvoice {
  invoiceId: string;
  bolt11: string;
  amountSats: number;
  priceUsd: number;
  expiresAt: string;
  expiresAtMs: number;
  checkoutLink: string | null;
}

export interface UnlockStatusResult {
  status: UnlockInvoiceStatus;
  unlocked: boolean;
  receipt?: UnlockReceipt;
  error?: string;
}

export interface UnlockRestoreResult {
  status: UnlockInvoiceStatus;
  unlocked: boolean;
  restoredVia?: 'receipt' | 'btcpay';
  receipt?: UnlockReceipt;
  error?: string;
}

export interface UnlockStorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

export type UnlockApiErrorCode =
  | 'NOT_CONFIGURED'
  | 'RATE_LIMITED'
  | 'NETWORK'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'SERVER_ERROR';

export class UnlockApiError extends Error {
  readonly code: UnlockApiErrorCode;
  readonly statusCode?: number;
  readonly retryAfterSec?: number;

  constructor(
    code: UnlockApiErrorCode,
    message: string,
    opts?: { statusCode?: number; retryAfterSec?: number }
  ) {
    super(message);
    this.name = 'UnlockApiError';
    this.code = code;
    this.statusCode = opts?.statusCode;
    this.retryAfterSec = opts?.retryAfterSec;
  }
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

const INVOICE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const HEX_64_RE = /^[a-f0-9]{64}$/i;
const BOLT11_RE = /^ln(bc|tb|bcrt)[a-z0-9]+$/i;
const MIN_VALID_PAID_AT_MS = 1_700_000_000_000; // Nov 2023

const VALID_STATUS_MAP: Record<string, UnlockInvoiceStatus> = {
  new: 'New',
  processing: 'Processing',
  settled: 'Settled',
  expired: 'Expired',
  invalid: 'Invalid',
};

/**
 * Resolves the active distribution channel.
 *
 * - `'appstore'`, `'playstore'`, `'direct'` (and unset default): paid upfront -> unlocked out of the box.
 * - `'zapstore'`: FOSS Android distribution requiring one-time $2.99-in-sats Lightning unlock.
 */
export function getDistributionChannel(
  envOverride?: string,
  platformOs?: string
): DistributionChannel {
  // Literal access ensures Expo Metro inlines EXPO_PUBLIC_DISTRIBUTION_CHANNEL at build time.
  const raw =
    envOverride !== undefined
      ? envOverride
      : typeof process !== 'undefined' && process.env
        ? process.env.EXPO_PUBLIC_DISTRIBUTION_CHANNEL
        : undefined;

  const normalized = (raw ?? '').trim().toLowerCase();
  if (normalized === 'zapstore') return 'zapstore';
  if (normalized === 'playstore') return 'playstore';
  if (normalized === 'appstore') return 'appstore';
  if (normalized === 'direct') return 'direct';

  return platformOs === 'ios' ? 'appstore' : 'direct';
}

export function isPaidUpfrontChannel(channel?: DistributionChannel): boolean {
  const resolved = channel ?? getDistributionChannel();
  return resolved !== 'zapstore';
}

export function isZapstoreUnlockRequired(
  receipt?: UnlockReceipt | null,
  channel?: DistributionChannel
): boolean {
  const resolved = channel ?? getDistributionChannel();
  if (resolved !== 'zapstore') return false;
  return !isValidUnlockReceipt(receipt);
}

export function isAppUnlocked(
  receipt?: UnlockReceipt | null,
  channel?: DistributionChannel
): boolean {
  return !isZapstoreUnlockRequired(receipt, channel);
}

export function getDistributionChannelLabel(
  channel?: DistributionChannel
): string {
  const resolved = channel ?? getDistributionChannel();
  switch (resolved) {
    case 'appstore':
      return 'App Store (Paid App)';
    case 'playstore':
      return 'Google Play (Paid App)';
    case 'zapstore':
      return 'Zapstore (Lightning Unlock)';
    case 'direct':
    default:
      return 'Direct Build (Unlocked)';
  }
}

/**
 * Validates and returns the Unlock API base URL (default: https://spruceapp.fm/api/unlock).
 */
export function getUnlockApiUrl(envOverride?: string): string {
  // Literal access ensures Expo Metro inlines EXPO_PUBLIC_UNLOCK_API_URL at build time.
  const raw =
    envOverride !== undefined
      ? envOverride
      : typeof process !== 'undefined' && process.env
        ? process.env.EXPO_PUBLIC_UNLOCK_API_URL
        : undefined;

  const candidate = (raw ?? '').trim();
  if (!candidate) return DEFAULT_UNLOCK_API_URL;

  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password) return DEFAULT_UNLOCK_API_URL;
    const isHttps = parsed.protocol === 'https:';
    const isLocalHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '10.0.2.2');
    if (!isHttps && !isLocalHttp) return DEFAULT_UNLOCK_API_URL;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return DEFAULT_UNLOCK_API_URL;
  }
}

export function isValidInvoiceId(value: unknown): value is string {
  return typeof value === 'string' && INVOICE_ID_RE.test(value);
}

export function isValidBolt11Invoice(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const cleaned = value.trim().replace(/^lightning:/i, '');
  return BOLT11_RE.test(cleaned);
}

export function normalizeUnlockInvoiceStatus(raw: unknown): UnlockInvoiceStatus {
  if (typeof raw !== 'string') return 'Invalid';
  return VALID_STATUS_MAP[raw.trim().toLowerCase()] ?? 'Invalid';
}

export function isValidUnlockReceipt(value: unknown): value is UnlockReceipt {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (!isValidInvoiceId(obj.invoiceId)) return false;
  if (
    typeof obj.paidAt !== 'number' ||
    !Number.isInteger(obj.paidAt) ||
    obj.paidAt < MIN_VALID_PAID_AT_MS
  ) {
    return false;
  }
  if (
    typeof obj.amountSats !== 'number' ||
    !Number.isInteger(obj.amountSats) ||
    obj.amountSats < 0
  ) {
    return false;
  }
  if (typeof obj.signature !== 'string' || !HEX_64_RE.test(obj.signature)) {
    return false;
  }
  return true;
}

/**
 * Normalizes a receipt object from either local storage (`paidAt`) or the
 * unlock-server API response (`issuedAt`).
 */
export function normalizeUnlockReceipt(raw: unknown): UnlockReceipt | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const invoiceId = typeof obj.invoiceId === 'string' ? obj.invoiceId.trim() : '';
  const rawTime = obj.paidAt ?? obj.issuedAt;
  const paidAt =
    typeof rawTime === 'number' && Number.isFinite(rawTime)
      ? Math.trunc(rawTime)
      : NaN;
  const rawSats = obj.amountSats;
  const amountSats =
    typeof rawSats === 'number' && Number.isFinite(rawSats) && rawSats >= 0
      ? Math.trunc(rawSats)
      : 0;
  const signature =
    typeof obj.signature === 'string' ? obj.signature.trim().toLowerCase() : '';

  const candidate: UnlockReceipt = {
    invoiceId,
    paidAt,
    amountSats,
    signature,
  };
  return isValidUnlockReceipt(candidate) ? candidate : null;
}

export function serializeUnlockReceipt(receipt: UnlockReceipt): string {
  if (!isValidUnlockReceipt(receipt)) {
    throw new Error('Cannot serialize invalid unlock receipt.');
  }
  return JSON.stringify({
    invoiceId: receipt.invoiceId,
    paidAt: receipt.paidAt,
    amountSats: receipt.amountSats,
    signature: receipt.signature.toLowerCase(),
  });
}

export function formatReceiptCode(receipt: UnlockReceipt): string {
  if (!isValidUnlockReceipt(receipt)) {
    throw new Error('Cannot format invalid unlock receipt.');
  }
  return `PINE1.${receipt.invoiceId}.${receipt.paidAt}.${receipt.signature.toLowerCase()}`;
}

export function parseReceiptCode(raw: string): UnlockReceipt | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('PINE1.')) return null;
  const parts = trimmed.split('.');
  if (parts.length !== 4) return null;
  const [, invoiceId, paidAtStr, signature] = parts;
  if (!isValidInvoiceId(invoiceId)) return null;
  if (!/^\d{13,15}$/.test(paidAtStr)) return null;
  const paidAt = Number(paidAtStr);
  if (!Number.isSafeInteger(paidAt)) return null;
  return normalizeUnlockReceipt({
    invoiceId,
    paidAt,
    amountSats: 0,
    signature,
  });
}

export function parseUnlockReceipt(
  raw: string | null | undefined
): UnlockReceipt | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('PINE1.')) {
    return parseReceiptCode(trimmed);
  }
  try {
    const parsed = JSON.parse(trimmed);
    return normalizeUnlockReceipt(parsed);
  } catch {
    return null;
  }
}

export type ParsedRestoreInput =
  | { kind: 'receipt'; receipt: UnlockReceipt }
  | { kind: 'invoiceId'; invoiceId: string };

/**
 * Parses user input in "Restore Previous Unlock":
 *   1. Compact `PINE1.<invoiceId>.<paidAt>.<signature>` receipt code
 *   2. Serialized JSON `UnlockReceipt`
 *   3. BTCPay Checkout URL (`https://.../i/<invoiceId>`)
 *   4. Bare BTCPay Invoice ID
 */
export function parseRestoreInput(raw: string): ParsedRestoreInput | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const parsedReceipt = parseUnlockReceipt(trimmed);
  if (parsedReceipt) {
    return { kind: 'receipt', receipt: parsedReceipt };
  }

  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    try {
      const url = new URL(trimmed);
      const match = url.pathname.match(/\/i\/([A-Za-z0-9_-]{8,128})(?:\/|$)/);
      if (match && isValidInvoiceId(match[1])) {
        return { kind: 'invoiceId', invoiceId: match[1] };
      }
      const queryId = url.searchParams.get('id');
      if (queryId && isValidInvoiceId(queryId)) {
        return { kind: 'invoiceId', invoiceId: queryId };
      }
    } catch {
      return null;
    }
    return null;
  }

  if (isValidInvoiceId(trimmed)) {
    return { kind: 'invoiceId', invoiceId: trimmed };
  }

  return null;
}

export function buildLightningPaymentUri(bolt11: string): string {
  const cleaned = bolt11.trim().replace(/^lightning:/i, '');
  if (!BOLT11_RE.test(cleaned)) {
    throw new Error('Invalid BOLT11 Lightning invoice.');
  }
  return `lightning:${cleaned}`;
}

export function formatSatsAmount(sats: number): string {
  const safe = Math.max(0, Math.round(sats));
  return `${safe.toLocaleString('en-US')} sats`;
}

export function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function truncateMiddle(
  value: string,
  head = 18,
  tail = 12
): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function parseUnlockInvoiceResponse(raw: unknown): UnlockInvoice {
  if (!raw || typeof raw !== 'object') {
    throw new UnlockApiError('SERVER_ERROR', 'Unexpected invoice response from server.');
  }
  const obj = raw as Record<string, unknown>;
  if (!isValidInvoiceId(obj.invoiceId)) {
    throw new UnlockApiError('SERVER_ERROR', 'Server returned an invalid invoice ID.');
  }
  if (!isValidBolt11Invoice(obj.bolt11)) {
    throw new UnlockApiError(
      'SERVER_ERROR',
      'Server returned an invalid Lightning BOLT11 invoice.'
    );
  }
  const bolt11 = obj.bolt11.trim().replace(/^lightning:/i, '');
  const amountSats = Number(obj.amountSats);
  if (!Number.isFinite(amountSats) || amountSats <= 0) {
    throw new UnlockApiError(
      'SERVER_ERROR',
      'Server returned an invalid satoshi amount.'
    );
  }

  const rawPriceUsd = Number(obj.priceUsd);
  const priceUsd =
    Number.isFinite(rawPriceUsd) && rawPriceUsd > 0 ? rawPriceUsd : UNLOCK_PRICE_USD;

  let expiresAtMs: number;
  if (typeof obj.expiresAtMs === 'number' && Number.isFinite(obj.expiresAtMs)) {
    expiresAtMs = Math.trunc(obj.expiresAtMs);
  } else if (typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt)) {
    expiresAtMs =
      obj.expiresAt > 1e12
        ? Math.trunc(obj.expiresAt)
        : Math.trunc(obj.expiresAt * 1000);
  } else if (typeof obj.expiresAt === 'string' && obj.expiresAt.trim()) {
    const parsed = Date.parse(obj.expiresAt);
    expiresAtMs = Number.isFinite(parsed)
      ? Math.trunc(parsed)
      : Date.now() + 15 * 60_000;
  } else {
    expiresAtMs = Date.now() + 15 * 60_000;
  }

  let checkoutLink: string | null = null;
  if (typeof obj.checkoutLink === 'string' && obj.checkoutLink.trim()) {
    try {
      const u = new URL(obj.checkoutLink.trim());
      if (u.protocol === 'https:') {
        checkoutLink = u.toString();
      }
    } catch {
      checkoutLink = null;
    }
  }

  return {
    invoiceId: obj.invoiceId,
    bolt11,
    amountSats: Math.round(amountSats),
    priceUsd,
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
    checkoutLink,
  };
}

export async function loadUnlockReceiptFromStorage(
  storage: UnlockStorageAdapter
): Promise<UnlockReceipt | null> {
  try {
    const raw = await storage.getItem(UNLOCK_RECEIPT_STORAGE_KEY);
    return parseUnlockReceipt(raw);
  } catch {
    return null;
  }
}

export async function saveUnlockReceiptToStorage(
  storage: UnlockStorageAdapter,
  receipt: UnlockReceipt
): Promise<void> {
  const serialized = serializeUnlockReceipt(receipt);
  await storage.setItem(UNLOCK_RECEIPT_STORAGE_KEY, serialized);
}

export async function clearUnlockReceiptFromStorage(
  storage: UnlockStorageAdapter
): Promise<void> {
  await storage.deleteItem(UNLOCK_RECEIPT_STORAGE_KEY);
}

async function fetchJsonWithTimeout(
  url: string,
  init: { method?: string; body?: string; headers?: Record<string, string> },
  fetchImpl?: FetchLike
): Promise<{
  ok: boolean;
  status: number;
  json: Record<string, unknown> | null;
  retryAfterSec?: number;
}> {
  const fn: FetchLike = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  if (typeof fn !== 'function') {
    throw new UnlockApiError('NETWORK', 'Network fetch is unavailable.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UNLOCK_FETCH_TIMEOUT_MS);

  try {
    const res = await fn(url, {
      method: init.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
      body: init.body,
      signal: controller.signal,
    });

    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        json = null;
      }
    }

    const retryHeader = res.headers?.get('retry-after');
    const retryAfterSec = retryHeader ? Number(retryHeader) : undefined;

    return {
      ok: res.ok,
      status: res.status,
      json,
      retryAfterSec:
        retryAfterSec && Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
    };
  } catch (err) {
    if (err instanceof UnlockApiError) throw err;
    const isAbort =
      err instanceof Error &&
      (err.name === 'AbortError' || err.message.toLowerCase().includes('abort'));
    throw new UnlockApiError(
      'NETWORK',
      isAbort
        ? 'Request timed out. Check your internet connection and try again.'
        : 'Could not reach spruceapp.fm unlock server. Check your internet connection.'
    );
  } finally {
    clearTimeout(timer);
  }
}

function throwForErrorResponse(
  status: number,
  json: Record<string, unknown> | null,
  fallbackMsg: string,
  retryAfterSec?: number
): never {
  const serverMessage =
    typeof json?.error === 'string' && json.error.trim()
      ? json.error.trim()
      : fallbackMsg;

  if (status === 503 || json?.configured === false) {
    throw new UnlockApiError('NOT_CONFIGURED', serverMessage, { statusCode: status });
  }
  if (status === 429) {
    throw new UnlockApiError('RATE_LIMITED', serverMessage, {
      statusCode: status,
      retryAfterSec,
    });
  }
  if (status === 404) {
    throw new UnlockApiError('NOT_FOUND', serverMessage, { statusCode: status });
  }
  if (status === 400) {
    throw new UnlockApiError('INVALID_INPUT', serverMessage, { statusCode: status });
  }
  throw new UnlockApiError('SERVER_ERROR', serverMessage, { statusCode: status });
}

export async function checkUnlockServerHealth(
  apiBaseUrl?: string,
  fetchImpl?: FetchLike
): Promise<UnlockServerHealth> {
  const base = getUnlockApiUrl(apiBaseUrl);
  const res = await fetchJsonWithTimeout(`${base}/health`, { method: 'GET' }, fetchImpl);
  if (!res.ok || !res.json) {
    throwForErrorResponse(
      res.status,
      res.json,
      'Could not check unlock server status.',
      res.retryAfterSec
    );
  }
  const rawPrice = Number(res.json.priceUsd);
  return {
    ok: Boolean(res.json.ok),
    configured: Boolean(res.json.configured),
    btcpayUrl: typeof res.json.btcpayUrl === 'string' ? res.json.btcpayUrl : null,
    priceUsd: Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : UNLOCK_PRICE_USD,
  };
}

export async function requestUnlockInvoice(
  apiBaseUrl?: string,
  fetchImpl?: FetchLike
): Promise<UnlockInvoice> {
  const base = getUnlockApiUrl(apiBaseUrl);
  const res = await fetchJsonWithTimeout(
    `${base}/invoice`,
    { method: 'POST', body: '{}' },
    fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForErrorResponse(
      res.status,
      res.json,
      'Could not create a Lightning unlock invoice right now.',
      res.retryAfterSec
    );
  }
  return parseUnlockInvoiceResponse(res.json);
}

export async function pollUnlockInvoiceStatus(
  invoiceId: string,
  apiBaseUrl?: string,
  fetchImpl?: FetchLike
): Promise<UnlockStatusResult> {
  if (!isValidInvoiceId(invoiceId)) {
    throw new UnlockApiError('INVALID_INPUT', 'Invalid invoice ID.');
  }
  const base = getUnlockApiUrl(apiBaseUrl);
  const res = await fetchJsonWithTimeout(
    `${base}/status/${encodeURIComponent(invoiceId)}`,
    { method: 'GET' },
    fetchImpl
  );
  if (!res.ok) {
    if (res.status === 404) {
      return {
        status: 'Invalid',
        unlocked: false,
        error:
          typeof res.json?.error === 'string'
            ? res.json.error
            : 'Invoice was not found.',
      };
    }
    throwForErrorResponse(
      res.status,
      res.json,
      'Could not check payment status right now.',
      res.retryAfterSec
    );
  }

  const status = normalizeUnlockInvoiceStatus(res.json?.status);
  const receipt = normalizeUnlockReceipt(res.json?.receipt);
  const unlocked = Boolean(res.json?.unlocked && status === 'Settled' && receipt);

  return {
    status,
    unlocked,
    receipt: unlocked && receipt ? receipt : undefined,
    error: typeof res.json?.error === 'string' ? res.json.error : undefined,
  };
}

export async function restoreUnlockPurchase(
  input: string | UnlockReceipt,
  apiBaseUrl?: string,
  fetchImpl?: FetchLike
): Promise<UnlockRestoreResult> {
  let payload: Record<string, unknown>;
  if (typeof input === 'string') {
    const parsed = parseRestoreInput(input);
    if (!parsed) {
      throw new UnlockApiError(
        'INVALID_INPUT',
        'Enter a valid BTCPay Invoice ID or PINE1 receipt code.'
      );
    }
    payload =
      parsed.kind === 'receipt'
        ? {
            invoiceId: parsed.receipt.invoiceId,
            receipt: {
              invoiceId: parsed.receipt.invoiceId,
              issuedAt: parsed.receipt.paidAt,
              amountSats: parsed.receipt.amountSats,
              signature: parsed.receipt.signature,
            },
          }
        : { invoiceId: parsed.invoiceId };
  } else {
    if (!isValidUnlockReceipt(input)) {
      throw new UnlockApiError('INVALID_INPUT', 'Invalid unlock receipt.');
    }
    payload = {
      invoiceId: input.invoiceId,
      receipt: {
        invoiceId: input.invoiceId,
        issuedAt: input.paidAt,
        amountSats: input.amountSats,
        signature: input.signature,
      },
    };
  }

  const base = getUnlockApiUrl(apiBaseUrl);
  const res = await fetchJsonWithTimeout(
    `${base}/restore`,
    { method: 'POST', body: JSON.stringify(payload) },
    fetchImpl
  );

  if (!res.ok) {
    if (res.status === 404) {
      return {
        status: 'Invalid',
        unlocked: false,
        error:
          typeof res.json?.error === 'string'
            ? res.json.error
            : 'Invoice not found. Check your Invoice ID or Receipt Code.',
      };
    }
    throwForErrorResponse(
      res.status,
      res.json,
      'Could not restore your unlock right now.',
      res.retryAfterSec
    );
  }

  const status = normalizeUnlockInvoiceStatus(res.json?.status);
  const receipt = normalizeUnlockReceipt(res.json?.receipt);
  const unlocked = Boolean(res.json?.unlocked && status === 'Settled' && receipt);
  const restoredVia =
    res.json?.restoredVia === 'receipt' || res.json?.restoredVia === 'btcpay'
      ? res.json.restoredVia
      : undefined;

  return {
    status,
    unlocked,
    restoredVia,
    receipt: unlocked && receipt ? receipt : undefined,
    error: typeof res.json?.error === 'string' ? res.json.error : undefined,
  };
}

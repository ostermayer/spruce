import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import {
  buildLightningPaymentUri,
  checkUnlockServerHealth,
  clearUnlockReceiptFromStorage,
  DEFAULT_UNLOCK_API_URL,
  FetchLike,
  formatCountdown,
  formatReceiptCode,
  formatSatsAmount,
  getDistributionChannel,
  getDistributionChannelLabel,
  getUnlockApiUrl,
  isAppUnlocked,
  isPaidUpfrontChannel,
  isValidUnlockReceipt,
  isZapstoreUnlockRequired,
  loadUnlockReceiptFromStorage,
  parseReceiptCode,
  parseRestoreInput,
  parseUnlockInvoiceResponse,
  parseUnlockReceipt,
  pollUnlockInvoiceStatus,
  requestUnlockInvoice,
  restoreUnlockPurchase,
  saveUnlockReceiptToStorage,
  serializeUnlockReceipt,
  truncateMiddle,
  UNLOCK_PRICE_USD,
  UnlockApiError,
  UnlockReceipt,
  UnlockStorageAdapter,
} from '../unlock/zapstoreUnlockModel';

// Load zero-dependency ESM unlock-server directly (Node 22+ native require(esm))
interface UnlockServerModule {
  DEFAULT_BTCPAY_URL: string;
  DEFAULT_PRICE_USD: number;
  parseBtcAmountToSats(value: unknown): number | null;
  decodeBolt11AmountSats(bolt11: string): number | null;
  extractLightningPayment(
    paymentMethods: unknown
  ): { bolt11: string; amountSats: number; paymentMethodId: string } | null;
  signUnlockReceipt(
    input: { invoiceId: string; issuedAt?: number; amountSats?: number },
    secret: string
  ): { invoiceId: string; issuedAt: number; amountSats: number; signature: string };
  verifyUnlockReceipt(
    receipt: unknown,
    secret: string,
    nowMs?: number
  ): boolean;
  parseCompactReceiptCode(
    raw: string
  ): { invoiceId: string; issuedAt: number; amountSats: number; signature: string } | null;
  validateBtcpayUrl(rawUrl: string, allowLocalHttp?: boolean): string | null;
  normalizeBtcpayStatus(rawStatus: unknown): string;
  validateSettledUnlockInvoice(
    invoiceJson: unknown,
    priceUsd?: number
  ): { ok: boolean; reason: string | null };
  RateLimiter: new (maxEntries?: number) => {
    check(
      bucket: string,
      ip: string,
      limit: number,
      windowMs: number,
      nowMs?: number
    ): { allowed: boolean; remaining: number; retryAfterSec: number };
    buckets: Map<string, unknown>;
  };
  loadConfigFromEnv(env: Record<string, string | undefined>): Record<string, unknown>;
  createUnlockHandler(
    config: Record<string, unknown>,
    deps?: Record<string, unknown>
  ): (req: unknown, res: unknown) => Promise<void>;
}

const serverModulePath = path.resolve(process.cwd(), 'unlock-server/server.mjs');
const unlockServerModOrNull: UnlockServerModule | null = fs.existsSync(serverModulePath)
  ? // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require(serverModulePath) as UnlockServerModule)
  : null;
const unlockServerMod = unlockServerModOrNull as UnlockServerModule;

// Strictly valid Bech32 charset in data part (no 1/b/i/o after separator '1')
const SAMPLE_BOLT11 =
  'lnbc31500n1pj9qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7l';
const SAMPLE_INVOICE_ID = 'PineInv8wXyZ12345678';
const SAMPLE_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SAMPLE_API_KEY = 'btcpay_greenfield_test_api_key_secret_do_not_leak';
const SAMPLE_STORE_ID = 'PineStoreId1234567890';
const SAMPLE_PAID_AT = 1_764_704_000_000;
const TEST_API_BASE = 'https://spruceapp.fm/api/unlock';

function makeMemoryStorage(): UnlockStorageAdapter & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async getItem(key: string) {
      return store.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      store.set(key, value);
    },
    async deleteItem(key: string) {
      store.delete(key);
    },
  };
}

function makeSignedReceipt(overrides?: Partial<UnlockReceipt>): UnlockReceipt {
  const invoiceId = overrides?.invoiceId ?? SAMPLE_INVOICE_ID;
  const paidAt = overrides?.paidAt ?? SAMPLE_PAID_AT;
  const amountSats = overrides?.amountSats ?? 3150;
  if (unlockServerModOrNull) {
    const signed = unlockServerModOrNull.signUnlockReceipt(
      { invoiceId, issuedAt: paidAt, amountSats },
      SAMPLE_SECRET
    );
    return {
      invoiceId: signed.invoiceId,
      paidAt: signed.issuedAt,
      amountSats: signed.amountSats,
      signature: overrides?.signature ?? signed.signature,
    };
  }
  const fallbackSig = crypto
    .createHmac('sha256', SAMPLE_SECRET)
    .update(`pine-unlock-v1:${invoiceId}:${paidAt}:${amountSats}`)
    .digest('hex');
  return {
    invoiceId,
    paidAt,
    amountSats,
    signature: overrides?.signature ?? fallbackSig,
  };
}

/**
 * In-process HTTP bridge that drives `unlock-server/server.mjs` directly without
 * opening loopback TCP sockets (keeps tests deterministic and sandbox-safe).
 */
function createInProcessFetch(
  configOverrides: Record<string, unknown>,
  deps: Record<string, unknown> = {}
): FetchLike {
  const baseConfig = unlockServerMod.loadConfigFromEnv({
    BTCPAY_URL: 'https://btcpay.example.test',
    BTCPAY_STORE_ID: SAMPLE_STORE_ID,
    BTCPAY_API_KEY: SAMPLE_API_KEY,
    PINE_RECEIPT_SECRET: SAMPLE_SECRET,
    UNLOCK_PRICE_USD: '2.99',
    TRUST_PROXY: '1',
  });
  const handler = unlockServerMod.createUnlockHandler(
    { ...baseConfig, ...configOverrides },
    { logger: { error: () => {}, log: () => {} }, ...deps }
  );

  return async (input, init) => {
    const parsedUrl = new URL(input);
    const reqHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(init?.headers ?? {})) {
      reqHeaders[k.toLowerCase()] = v;
    }

    const bodyBuf = init?.body ? Buffer.from(init.body, 'utf8') : null;
    const reqStream = Readable.from(bodyBuf ? [bodyBuf] : []);
    const mockReq = Object.assign(reqStream, {
      method: init?.method ?? 'GET',
      url: `${parsedUrl.pathname}${parsedUrl.search}`,
      headers: reqHeaders,
      socket: { remoteAddress: '127.0.0.1' },
    });

    let statusCode = 200;
    const resHeaders = new Map<string, string>();
    let responseBody = '';

    await new Promise<void>((resolve, reject) => {
      const mockRes = {
        headersSent: false,
        writeHead(code: number, headers: Record<string, string | number>) {
          statusCode = code;
          this.headersSent = true;
          for (const [k, v] of Object.entries(headers || {})) {
            resHeaders.set(k.toLowerCase(), String(v));
          }
          return this;
        },
        end(chunk?: string | Buffer) {
          if (chunk !== undefined) {
            responseBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
          }
          resolve();
        },
      };

      handler(mockReq, mockRes).catch(reject);
    });

    return {
      ok: statusCode >= 200 && statusCode < 300,
      status: statusCode,
      headers: {
        get(name: string) {
          return resHeaders.get(name.toLowerCase()) ?? null;
        },
      },
      text: async () => responseBody,
    };
  };
}

describe('Zapstore Unlock: channel gating & URL config', () => {
  it('treats appstore, playstore, direct, and unset defaults as unlocked upfront', () => {
    assert.equal(getDistributionChannel('appstore'), 'appstore');
    assert.equal(getDistributionChannel('playstore'), 'playstore');
    assert.equal(getDistributionChannel('direct'), 'direct');
    assert.equal(getDistributionChannel('', 'ios'), 'appstore');
    assert.equal(getDistributionChannel('', 'android'), 'direct');
    assert.equal(getDistributionChannel('unknown', 'ios'), 'appstore');

    for (const ch of ['appstore', 'playstore', 'direct'] as const) {
      assert.equal(isPaidUpfrontChannel(ch), true);
      assert.equal(isZapstoreUnlockRequired(null, ch), false);
      assert.equal(isAppUnlocked(null, ch), true);
    }
  });

  it('requires a valid receipt exclusively on zapstore builds', () => {
    assert.equal(getDistributionChannel('ZAPSTORE'), 'zapstore');
    assert.equal(isPaidUpfrontChannel('zapstore'), false);
    assert.equal(isZapstoreUnlockRequired(null, 'zapstore'), true);
    assert.equal(isAppUnlocked(null, 'zapstore'), false);

    // Tampered / malformed receipt remains locked
    assert.equal(
      isZapstoreUnlockRequired(
        { invoiceId: 'bad', paidAt: 1, amountSats: 100, signature: 'not-hex' },
        'zapstore'
      ),
      true
    );

    const validReceipt = makeSignedReceipt();
    assert.equal(isZapstoreUnlockRequired(validReceipt, 'zapstore'), false);
    assert.equal(isAppUnlocked(validReceipt, 'zapstore'), true);
    assert.equal(
      getDistributionChannelLabel('zapstore'),
      'Zapstore (Lightning Unlock)'
    );
  });

  it('validates EXPO_PUBLIC_UNLOCK_API_URL safely', () => {
    assert.equal(getUnlockApiUrl(''), DEFAULT_UNLOCK_API_URL);
    assert.equal(
      getUnlockApiUrl('https://spruceapp.fm/api/unlock///'),
      'https://spruceapp.fm/api/unlock'
    );
    assert.equal(
      getUnlockApiUrl('http://127.0.0.1:3847/api/unlock'),
      'http://127.0.0.1:3847/api/unlock'
    );
    // Rejects remote non-HTTPS or credential-bearing URLs
    assert.equal(
      getUnlockApiUrl('http://evil.example.com/api/unlock'),
      DEFAULT_UNLOCK_API_URL
    );
    assert.equal(
      getUnlockApiUrl('https://user:pass@spruceapp.fm/api/unlock'),
      DEFAULT_UNLOCK_API_URL
    );
  });
});

describe('Zapstore Unlock: receipt serialization, restore parsing & storage', () => {
  it('round-trips UnlockReceipt JSON and compact PINE1 receipt codes', () => {
    const receipt = makeSignedReceipt();
    assert.equal(isValidUnlockReceipt(receipt), true);

    const json = serializeUnlockReceipt(receipt);
    const parsedJson = parseUnlockReceipt(json);
    assert.deepEqual(parsedJson, receipt);

    const code = formatReceiptCode(receipt);
    assert.ok(code.startsWith(`PINE1.${receipt.invoiceId}.${receipt.paidAt}.`));
    const parsedCode = parseReceiptCode(code);
    assert.ok(parsedCode);
    assert.equal(parsedCode.invoiceId, receipt.invoiceId);
    assert.equal(parsedCode.paidAt, receipt.paidAt);
    assert.equal(parsedCode.signature, receipt.signature);

    const parsedViaGeneric = parseUnlockReceipt(code);
    assert.deepEqual(parsedViaGeneric, parsedCode);
  });

  it('parses all restore input forms and rejects invalid/traversal inputs', () => {
    const receipt = makeSignedReceipt();
    const code = formatReceiptCode(receipt);

    const fromCode = parseRestoreInput(code);
    assert.equal(fromCode?.kind, 'receipt');

    const fromJson = parseRestoreInput(serializeUnlockReceipt(receipt));
    assert.equal(fromJson?.kind, 'receipt');

    const fromCheckoutUrl = parseRestoreInput(
      `https://btcpay.example.test/i/${SAMPLE_INVOICE_ID}`
    );
    assert.deepEqual(fromCheckoutUrl, {
      kind: 'invoiceId',
      invoiceId: SAMPLE_INVOICE_ID,
    });

    const fromBareId = parseRestoreInput(SAMPLE_INVOICE_ID);
    assert.deepEqual(fromBareId, {
      kind: 'invoiceId',
      invoiceId: SAMPLE_INVOICE_ID,
    });

    // Reject path traversal & garbage
    assert.equal(parseRestoreInput('../../etc/passwd'), null);
    assert.equal(parseRestoreInput('short'), null);
    assert.equal(parseRestoreInput('   '), null);
    assert.equal(parseRestoreInput('inv?admin=true'), null);
  });

  it('persists, loads, and clears receipts via UnlockStorageAdapter', async () => {
    const storage = makeMemoryStorage();
    const receipt = makeSignedReceipt();

    assert.equal(await loadUnlockReceiptFromStorage(storage), null);
    await saveUnlockReceiptToStorage(storage, receipt);
    assert.deepEqual(await loadUnlockReceiptFromStorage(storage), receipt);

    await clearUnlockReceiptFromStorage(storage);
    assert.equal(await loadUnlockReceiptFromStorage(storage), null);
  });

  it('parses UnlockInvoice payloads and formats display helpers', () => {
    const futureMs = Date.now() + 900_000;
    const inv = parseUnlockInvoiceResponse({
      invoiceId: SAMPLE_INVOICE_ID,
      bolt11: `lightning:${SAMPLE_BOLT11}`,
      amountSats: 3150,
      priceUsd: 2.99,
      expiresAt: new Date(futureMs).toISOString(),
      expiresAtMs: futureMs,
      checkoutLink: `https://btcpay.example.test/i/${SAMPLE_INVOICE_ID}`,
    });

    assert.equal(inv.bolt11, SAMPLE_BOLT11);
    assert.equal(inv.amountSats, 3150);
    assert.equal(inv.priceUsd, UNLOCK_PRICE_USD);
    assert.equal(inv.checkoutLink, `https://btcpay.example.test/i/${SAMPLE_INVOICE_ID}`);
    assert.equal(buildLightningPaymentUri(inv.bolt11), `lightning:${SAMPLE_BOLT11}`);
    assert.equal(formatSatsAmount(3150), '3,150 sats');
    assert.equal(formatCountdown(92_000), '1:32');
    assert.equal(formatCountdown(-5000), '0:00');
    assert.equal(
      truncateMiddle('abcdefghijklmnopqrstuvwxyz0123456789', 8, 6),
      'abcdefgh…456789'
    );

    // Strips insecure non-HTTPS checkoutLink
    const invNoLink = parseUnlockInvoiceResponse({
      invoiceId: SAMPLE_INVOICE_ID,
      bolt11: SAMPLE_BOLT11,
      amountSats: 3150,
      priceUsd: 2.99,
      expiresAt: futureMs,
      checkoutLink: 'javascript:alert(1)',
    });
    assert.equal(invNoLink.checkoutLink, null);
  });
});

describe(
  'Unlock Server: BTCPay v2.4.7 parsing, HMAC & rate limiting',
  { skip: !unlockServerModOrNull },
  () => {
  it('converts BTC decimal strings to exact satoshis without float drift', () => {
    assert.equal(unlockServerMod.parseBtcAmountToSats('0.00003150'), 3150);
    assert.equal(unlockServerMod.parseBtcAmountToSats('0.00000001'), 1);
    assert.equal(unlockServerMod.parseBtcAmountToSats('0.000031506'), 3151);
    assert.equal(unlockServerMod.parseBtcAmountToSats('1.25'), 125_000_000);
    assert.equal(unlockServerMod.parseBtcAmountToSats('-0.01'), null);
    assert.equal(unlockServerMod.parseBtcAmountToSats('NaN'), null);
  });

  it('decodes BOLT11 amounts across m, u, n, and p multipliers', () => {
    assert.equal(unlockServerMod.decodeBolt11AmountSats(SAMPLE_BOLT11), 3150);
    assert.equal(unlockServerMod.decodeBolt11AmountSats('lnbc10u1p3testxyz'), 1000);
    assert.equal(unlockServerMod.decodeBolt11AmountSats('lnbc1m1p3testxyz'), 100_000);
    assert.equal(
      unlockServerMod.decodeBolt11AmountSats('lnbc31500000p1p3testxyz'),
      3150
    );
  });

  it('extracts BTC-LN (BTCPay 2.x) and BTC-LightningNetwork (v1) payment methods', () => {
    const v2 = unlockServerMod.extractLightningPayment([
      {
        paymentMethodId: 'BTC-CHAIN',
        destination: 'bc1qexampleaddress',
        amount: '0.00003150',
      },
      {
        paymentMethodId: 'BTC-LN',
        destination: SAMPLE_BOLT11,
        amount: '0.00003150',
        due: '0.00003150',
      },
    ]);
    assert.deepEqual(v2, {
      bolt11: SAMPLE_BOLT11,
      amountSats: 3150,
      paymentMethodId: 'BTC-LN',
    });

    const v1 = unlockServerMod.extractLightningPayment([
      {
        paymentMethod: 'BTC-LightningNetwork',
        destination: `lightning:${SAMPLE_BOLT11}`,
        due: '0.00003200',
      },
    ]);
    assert.deepEqual(v1, {
      bolt11: SAMPLE_BOLT11,
      amountSats: 3200,
      paymentMethodId: 'BTC-LightningNetwork',
    });

    // Settled invoice where `amount` is absent and `due` is "0" must NOT short-circuit `??`
    const settledWithZeroDue = unlockServerMod.extractLightningPayment([
      {
        paymentMethodId: 'BTC-LN',
        destination: SAMPLE_BOLT11,
        due: '0',
        totalPaid: '0.00003150',
      },
    ]);
    assert.deepEqual(settledWithZeroDue, {
      bolt11: SAMPLE_BOLT11,
      amountSats: 3150,
      paymentMethodId: 'BTC-LN',
    });

    // Settled invoice with due "0" and no totalPaid falls back to BOLT11 amount decoding
    const settledFallbackBolt11 = unlockServerMod.extractLightningPayment([
      {
        paymentMethodId: 'BTC-LN',
        destination: SAMPLE_BOLT11,
        amount: '0',
        due: '0',
      },
    ]);
    assert.deepEqual(settledFallbackBolt11, {
      bolt11: SAMPLE_BOLT11,
      amountSats: 3150,
      paymentMethodId: 'BTC-LN',
    });
  });

  it('validates settled invoice price, currency, and app/channel metadata strictly', () => {
    assert.equal(
      unlockServerMod.validateSettledUnlockInvoice(
        {
          status: 'Settled',
          additionalStatus: 'None',
          currency: 'USD',
          amount: '2.99',
          metadata: { app: 'pine-podcast-player', channel: 'zapstore' },
        },
        2.99
      ).ok,
      true
    );

    // Reject missing metadata or missing/mismatched channel
    assert.equal(
      unlockServerMod.validateSettledUnlockInvoice(
        {
          status: 'Settled',
          currency: 'USD',
          amount: '2.99',
        },
        2.99
      ).ok,
      false
    );
    assert.equal(
      unlockServerMod.validateSettledUnlockInvoice(
        {
          status: 'Settled',
          currency: 'USD',
          amount: '2.99',
          metadata: { app: 'pine-podcast-player', channel: 'other' },
        },
        2.99
      ).ok,
      false
    );
    assert.equal(
      unlockServerMod.validateSettledUnlockInvoice(
        {
          status: 'Settled',
          currency: 'USD',
          amount: '2.99',
          metadata: { app: 'pine-podcast-player' },
        },
        2.99
      ).ok,
      false
    );

    // Reject $0.01 settled invoice
    assert.equal(
      unlockServerMod.validateSettledUnlockInvoice(
        {
          status: 'Settled',
          currency: 'USD',
          amount: '0.01',
          metadata: { app: 'pine-podcast-player', channel: 'zapstore' },
        },
        2.99
      ).ok,
      false
    );

    // Reject wrong currency
    assert.equal(
      unlockServerMod.validateSettledUnlockInvoice(
        {
          status: 'Settled',
          currency: 'EUR',
          amount: '2.99',
          metadata: { app: 'pine-podcast-player', channel: 'zapstore' },
        },
        2.99
      ).ok,
      false
    );

    // Reject different app metadata
    assert.equal(
      unlockServerMod.validateSettledUnlockInvoice(
        {
          status: 'Settled',
          currency: 'USD',
          amount: '2.99',
          metadata: { app: 'other-app', channel: 'zapstore' },
        },
        2.99
      ).ok,
      false
    );
  });

  it('rejects .env.example REPLACE_WITH_* placeholder values as configured=false', () => {
    const exampleCfg = unlockServerMod.loadConfigFromEnv({
      BTCPAY_URL: 'https://btcpay.example.test',
      BTCPAY_STORE_ID: 'REPLACE_WITH_PINE_STORE_ID',
      BTCPAY_API_KEY: 'REPLACE_WITH_GREENFIELD_API_KEY',
      PINE_RECEIPT_SECRET: 'REPLACE_WITH_64_HEX_CHAR_SECRET',
    });
    assert.equal(exampleCfg.configured, false);

    // Even if only ONE secret is still a placeholder or short, configured must stay false
    const partialCfg = unlockServerMod.loadConfigFromEnv({
      BTCPAY_URL: 'https://btcpay.example.test',
      BTCPAY_STORE_ID: SAMPLE_STORE_ID,
      BTCPAY_API_KEY: SAMPLE_API_KEY,
      PINE_RECEIPT_SECRET: 'REPLACE_WITH_64_HEX_CHAR_SECRET',
    });
    assert.equal(partialCfg.configured, false);

    const shortSecretCfg = unlockServerMod.loadConfigFromEnv({
      BTCPAY_URL: 'https://btcpay.example.test',
      BTCPAY_STORE_ID: SAMPLE_STORE_ID,
      BTCPAY_API_KEY: SAMPLE_API_KEY,
      PINE_RECEIPT_SECRET: 'too_short_secret_123',
    });
    assert.equal(shortSecretCfg.configured, false);

    const validCfg = unlockServerMod.loadConfigFromEnv({
      BTCPAY_URL: 'https://btcpay.example.test',
      BTCPAY_STORE_ID: SAMPLE_STORE_ID,
      BTCPAY_API_KEY: SAMPLE_API_KEY,
      PINE_RECEIPT_SECRET: SAMPLE_SECRET,
    });
    assert.equal(validCfg.configured, true);
  });

  it('signs and verifies HMAC-SHA256 receipts in constant time', () => {
    const receipt = unlockServerMod.signUnlockReceipt(
      { invoiceId: SAMPLE_INVOICE_ID, issuedAt: SAMPLE_PAID_AT, amountSats: 3150 },
      SAMPLE_SECRET
    );
    assert.equal(
      unlockServerMod.verifyUnlockReceipt(receipt, SAMPLE_SECRET, SAMPLE_PAID_AT + 1000),
      true
    );
    // Tampered fields fail verification
    assert.equal(
      unlockServerMod.verifyUnlockReceipt(
        { ...receipt, invoiceId: 'DifferentInv12345' },
        SAMPLE_SECRET,
        SAMPLE_PAID_AT + 1000
      ),
      false
    );
    assert.equal(
      unlockServerMod.verifyUnlockReceipt(
        { ...receipt, issuedAt: SAMPLE_PAID_AT + 1 },
        SAMPLE_SECRET,
        SAMPLE_PAID_AT + 1000
      ),
      false
    );
    assert.equal(
      unlockServerMod.verifyUnlockReceipt(
        { ...receipt, signature: 'f'.repeat(64) },
        SAMPLE_SECRET,
        SAMPLE_PAID_AT + 1000
      ),
      false
    );
    assert.equal(
      unlockServerMod.verifyUnlockReceipt(
        receipt,
        'wrong_secret_0123456789abcdef',
        SAMPLE_PAID_AT + 1000
      ),
      false
    );
  });

  it('enforces bounded-memory per-IP rate limiting', () => {
    const limiter = new unlockServerMod.RateLimiter(3);
    const t0 = 1_764_704_000_000;
    assert.equal(limiter.check('invoice', '1.1.1.1', 2, 60_000, t0).allowed, true);
    assert.equal(limiter.check('invoice', '1.1.1.1', 2, 60_000, t0 + 100).allowed, true);
    const blocked = limiter.check('invoice', '1.1.1.1', 2, 60_000, t0 + 200);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSec >= 59);

    // Resets after window
    assert.equal(
      limiter.check('invoice', '1.1.1.1', 2, 60_000, t0 + 60_001).allowed,
      true
    );

    // Respects maxEntries bound
    limiter.check('invoice', '2.2.2.2', 2, 60_000, t0 + 60_002);
    limiter.check('invoice', '3.3.3.3', 2, 60_000, t0 + 60_003);
    limiter.check('invoice', '4.4.4.4', 2, 60_000, t0 + 60_004);
    assert.ok(limiter.buckets.size <= 3);
  });

  it('validates BTCPay base URLs strictly', () => {
    assert.equal(
      unlockServerMod.validateBtcpayUrl('https://btcpay.example.test/'),
      'https://btcpay.example.test'
    );
    assert.equal(unlockServerMod.validateBtcpayUrl('http://btcpay.example.test'), null);
    assert.equal(
      unlockServerMod.validateBtcpayUrl('https://admin:pass@btcpay.example.test'),
      null
    );
  });
});

describe(
  'Unlock Server <-> Mobile Client end-to-end HTTP integration',
  { skip: !unlockServerModOrNull },
  () => {
  it('returns configured=false and 503 NOT_CONFIGURED before BTCPay store setup', async () => {
    const fetchImpl = createInProcessFetch({
      configured: false,
      storeId: '',
      apiKey: '',
      receiptSecret: '',
    });

    const health = await checkUnlockServerHealth(TEST_API_BASE, fetchImpl);
    assert.equal(health.ok, true);
    assert.equal(health.configured, false);
    assert.equal(health.btcpayUrl, 'https://btcpay.example.test');
    assert.equal(health.priceUsd, 2.99);

    await assert.rejects(
      () => requestUnlockInvoice(TEST_API_BASE, fetchImpl),
      (err: unknown) =>
        err instanceof UnlockApiError && err.code === 'NOT_CONFIGURED'
    );
  });

  it('runs complete create -> poll -> settle -> offline/BTCPay restore lifecycle', async () => {
    let btcpayStatus = 'New';
    const btcpayCalls: Array<{ url: string; method: string; auth: string | null }> = [];

    const mockBtcpayFetch = async (
      url: string,
      init?: {
        method?: string;
        redirect?: string;
        headers?: Record<string, string>;
        body?: string;
      }
    ) => {
      const method = init?.method ?? 'GET';
      const auth = init?.headers?.Authorization ?? null;
      btcpayCalls.push({ url, method, auth });

      // Assert Greenfield token auth is always used (never Basic auth) and redirects are blocked
      assert.equal(auth, `token ${SAMPLE_API_KEY}`);
      assert.equal(init?.redirect, 'error');

      if (
        method === 'POST' &&
        url === `https://btcpay.example.test/api/v1/stores/${SAMPLE_STORE_ID}/invoices`
      ) {
        const payload = JSON.parse(init?.body ?? '{}');
        assert.equal(payload.amount, '2.99');
        assert.equal(payload.currency, 'USD');
        assert.deepEqual(payload.checkout.paymentMethods, ['BTC-LN']);
        assert.equal(payload.checkout.defaultPaymentMethod, 'BTC-LN');
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              id: SAMPLE_INVOICE_ID,
              status: 'New',
              createdTime: Math.floor(SAMPLE_PAID_AT / 1000),
              expirationTime: Math.floor((SAMPLE_PAID_AT + 900_000) / 1000),
              checkoutLink: `https://btcpay.example.test/i/${SAMPLE_INVOICE_ID}`,
            }),
        };
      }

      if (
        method === 'GET' &&
        url ===
          `https://btcpay.example.test/api/v1/stores/${SAMPLE_STORE_ID}/invoices/${SAMPLE_INVOICE_ID}/payment-methods`
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify([
              {
                paymentMethodId: 'BTC-LN',
                destination: SAMPLE_BOLT11,
                amount: btcpayStatus === 'Settled' ? undefined : '0.00003150',
                due: btcpayStatus === 'Settled' ? '0' : '0.00003150',
                totalPaid: btcpayStatus === 'Settled' ? '0.00003150' : '0',
              },
            ]),
        };
      }

      if (
        method === 'GET' &&
        url ===
          `https://btcpay.example.test/api/v1/stores/${SAMPLE_STORE_ID}/invoices/${SAMPLE_INVOICE_ID}`
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              id: SAMPLE_INVOICE_ID,
              status: btcpayStatus,
              additionalStatus: 'None',
              amount: '2.99',
              currency: 'USD',
              metadata: { app: 'pine-podcast-player', channel: 'zapstore' },
              createdTime: Math.floor(SAMPLE_PAID_AT / 1000),
            }),
        };
      }

      if (
        method === 'GET' &&
        url ===
          `https://btcpay.example.test/api/v1/stores/${SAMPLE_STORE_ID}/invoices/CheapTestInv12345`
      ) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              id: 'CheapTestInv12345',
              status: 'Settled',
              additionalStatus: 'None',
              amount: '0.01',
              currency: 'USD',
              metadata: { app: 'pine-podcast-player', channel: 'zapstore' },
              createdTime: Math.floor(SAMPLE_PAID_AT / 1000),
            }),
        };
      }

      return { ok: false, status: 404, text: async () => '{}' };
    };

    const fetchImpl = createInProcessFetch(
      {},
      { fetchImpl: mockBtcpayFetch, nowFn: () => SAMPLE_PAID_AT + 5_000 }
    );

    // 1. Health leaks zero secrets
    const rawHealthRes = await fetchImpl(`${TEST_API_BASE}/health`, { method: 'GET' });
    const rawHealthText = await rawHealthRes.text();
    assert.equal(rawHealthRes.status, 200);
    assert.equal(rawHealthText.includes(SAMPLE_API_KEY), false);
    assert.equal(rawHealthText.includes(SAMPLE_STORE_ID), false);
    assert.equal(rawHealthText.includes(SAMPLE_SECRET), false);

    // 2. Create invoice
    const invoice = await requestUnlockInvoice(TEST_API_BASE, fetchImpl);
    assert.equal(invoice.invoiceId, SAMPLE_INVOICE_ID);
    assert.equal(invoice.bolt11, SAMPLE_BOLT11);
    assert.equal(invoice.amountSats, 3150);
    assert.equal(invoice.priceUsd, 2.99);
    assert.equal(
      invoice.checkoutLink,
      `https://btcpay.example.test/i/${SAMPLE_INVOICE_ID}`
    );

    // 3. Poll while New -> Processing -> Settled
    const s1 = await pollUnlockInvoiceStatus(
      invoice.invoiceId,
      TEST_API_BASE,
      fetchImpl
    );
    assert.equal(s1.status, 'New');
    assert.equal(s1.unlocked, false);
    assert.equal(s1.receipt, undefined);

    btcpayStatus = 'Processing';
    const s2 = await pollUnlockInvoiceStatus(
      invoice.invoiceId,
      TEST_API_BASE,
      fetchImpl
    );
    assert.equal(s2.status, 'Processing');
    assert.equal(s2.unlocked, false);

    btcpayStatus = 'Settled';
    const s3 = await pollUnlockInvoiceStatus(
      invoice.invoiceId,
      TEST_API_BASE,
      fetchImpl
    );
    assert.equal(s3.status, 'Settled');
    assert.equal(s3.unlocked, true);
    assert.ok(s3.receipt);
    assert.equal(s3.receipt.invoiceId, SAMPLE_INVOICE_ID);
    assert.equal(s3.receipt.amountSats, 3150);

    // 4. Restore via compact PINE1 receipt code succeeds offline (no BTCPay call!)
    const callsBeforeReceiptRestore = btcpayCalls.length;
    const restoredByCode = await restoreUnlockPurchase(
      formatReceiptCode(s3.receipt),
      TEST_API_BASE,
      fetchImpl
    );
    assert.equal(restoredByCode.unlocked, true);
    assert.equal(restoredByCode.restoredVia, 'receipt');
    assert.equal(btcpayCalls.length, callsBeforeReceiptRestore);

    // 5. Restore via bare Invoice ID queries BTCPay and re-issues signed receipt
    const restoredById = await restoreUnlockPurchase(
      SAMPLE_INVOICE_ID,
      TEST_API_BASE,
      fetchImpl
    );
    assert.equal(restoredById.unlocked, true);
    assert.equal(restoredById.restoredVia, 'btcpay');
    assert.equal(restoredById.receipt?.signature, s3.receipt.signature);

    // 6. Tampered receipt against unsettled invoice is rejected
    btcpayStatus = 'Expired';
    const tampered = await restoreUnlockPurchase(
      { ...s3.receipt, signature: '0'.repeat(64) },
      TEST_API_BASE,
      fetchImpl
    );
    assert.equal(tampered.unlocked, false);
    assert.equal(tampered.status, 'Expired');

    // 7. Underpriced ($0.01) settled invoice is rejected on both /status and /restore
    const cheapStatus = await pollUnlockInvoiceStatus(
      'CheapTestInv12345',
      TEST_API_BASE,
      fetchImpl
    );
    assert.equal(cheapStatus.unlocked, false);
    assert.equal(cheapStatus.status, 'Invalid');

    const cheapRestore = await restoreUnlockPurchase(
      'CheapTestInv12345',
      TEST_API_BASE,
      fetchImpl
    );
    assert.equal(cheapRestore.unlocked, false);
    assert.equal(cheapRestore.status, 'Invalid');
  });

  it('blocks SSRF/traversal, oversized payloads, and spoofed XFF rate-limit bypasses', async () => {
    let btcpayFetchCount = 0;
    const countingFetch = async () => {
      btcpayFetchCount += 1;
      return { ok: false, status: 500, text: async () => '{}' };
    };

    const fetchImpl = createInProcessFetch(
      {},
      { fetchImpl: countingFetch, nowFn: () => SAMPLE_PAID_AT + 10_000 }
    );

    // Encoded slash / path traversal rejected before hitting BTCPay
    const r1 = await fetchImpl(`${TEST_API_BASE}/status/..%2F..%2Fadmin`, {
      method: 'GET',
    });
    assert.equal(r1.status, 400);

    const r2 = await fetchImpl(`${TEST_API_BASE}/status/bad$id!`, {
      method: 'GET',
    });
    assert.equal(r2.status, 400);

    // Oversized body rejected with 413
    const huge = JSON.stringify({ invoiceId: 'a'.repeat(10_000) });
    const r3 = await fetchImpl(`${TEST_API_BASE}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: huge,
    });
    assert.equal(r3.status, 413);

    // Zero outbound BTCPay calls were triggered by malicious requests
    assert.equal(btcpayFetchCount, 0);

    // Rate limit ignores spoofed leading X-Forwarded-For IP (uses rightmost Caddy IP)
    for (let i = 0; i < 10; i++) {
      const res = await fetchImpl(`${TEST_API_BASE}/invoice`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `198.51.100.${i}, 203.0.113.99`,
        },
        body: '{}',
      });
      assert.notEqual(res.status, 429);
    }
    const eleventh = await fetchImpl(`${TEST_API_BASE}/invoice`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.250, 203.0.113.99',
      },
      body: '{}',
    });
    assert.equal(eleventh.status, 429);
    assert.ok(eleventh.headers?.get('retry-after'));
  });
});

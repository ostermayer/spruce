import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

import {
  APP_STORE_COPY,
  WalletUnreadError,
  APP_STORE_CREDIT_PRODUCT_IDS,
  APP_STORE_PRIVACY_TEXT,
  APP_STORE_UNAVAILABLE_TEXT,
  APP_STORE_KEY_CHANGE_WAIT_TEXT,
  appStorePackCreditLabel,
  appStorePackEstimate,
  AppStoreCreditorDeps,
  AppStoreProduct,
  AppStorePurchaseResult,
  AppStoreTransaction,
  createAppStoreCreditor,
  isAppStoreCreditProduct,
  isOfferedAppStoreCreditProduct,
  nominalCreditUsd,
  noticeForCreditOutcome,
  noticeForPurchaseStatus,
  orderAppStoreProducts,
  outcomeForCreditError,
  storeCopyFor,
  storeLabelsFor,
  StoreProvider,
} from '../notes/appStorePurchases';
import {
  exchangeIapTopupApi,
  isRefundedTopupError,
  NotesApiError,
  NotesFetchLike,
  pollTopupInvoiceStatusApi,
} from '../notes/notesModel';
import {
  AppStoreKit,
  AppStoreService,
  createAppStoreService,
} from '../notes/appStoreService';
import {
  createReportedFinishes,
  REPORTED_FINISHES_KEPT,
  ReportedFinishesStore,
} from '../notes/reportedFinishes';

const KEY_A = `pine_${'a'.repeat(64)}`;
const KEY_B = `pine_${'b'.repeat(64)}`;
const [SMALL, MEDIUM, LARGE] = APP_STORE_CREDIT_PRODUCT_IDS;

function product(id: string, price: number, displayName = id): AppStoreProduct {
  return { id, displayName, description: '', displayPrice: `${price}`, price };
}

function transaction(
  transactionId = '2000000123456789',
  productId: string = MEDIUM
): AppStoreTransaction {
  return { transactionId, productId, jws: `jws-${transactionId}` };
}

function apiError(statusCode: number): NotesApiError {
  return new NotesApiError('SERVER_ERROR', 'Server said no.', { statusCode });
}

interface Recorder {
  deps: AppStoreCreditorDeps;
  exchanges: string[];
  applied: { creditKey: string; balanceMicros: number }[];
  finished: string[];
}

function recorder(overrides: Partial<AppStoreCreditorDeps> = {}): Recorder {
  const rec: Recorder = { exchanges: [], applied: [], finished: [], deps: undefined as never };
  rec.deps = {
    activeWalletKey: () => KEY_A,
    exchange: async (_key, tx) => {
      rec.exchanges.push(tx.transactionId);
      return { balanceMicros: 10_000_000 };
    },
    applyBalance: async (creditKey, balance) => {
      rec.applied.push({ creditKey, balanceMicros: balance.balanceMicros });
    },
    finish: async (transactionId) => {
      rec.finished.push(transactionId);
      return true;
    },
    ...overrides,
  };
  return rec;
}

function fetchAnswering(status: number, body: unknown, seen?: { url: string; init?: unknown }[]) {
  const fetchImpl: NotesFetchLike = async (url, init) => {
    seen?.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
    };
  };
  return fetchImpl;
}

/** The runtime's exchange, against a fake server answer. */
function serverExchange(fetchImpl: NotesFetchLike): AppStoreCreditorDeps['exchange'] {
  return (creditKey, tx) =>
    exchangeIapTopupApi({
      creditKey,
      platform: 'ios',
      productId: tx.productId,
      receipt: tx.jws,
      amountUsd: nominalCreditUsd(tx.productId),
      apiBaseUrl: 'https://notes.example.test/api/notes',
      fetchImpl,
    });
}

describe('App Store packs: catalog', () => {
  it('offers the original packs, each crediting its face value (ADR-045)', () => {
    assert.deepEqual(APP_STORE_CREDIT_PRODUCT_IDS, [
      'com.spruceapp.player.credits.small',
      'com.spruceapp.player.credits.medium',
      'com.spruceapp.player.credits.large',
    ]);
    assert.equal(nominalCreditUsd(SMALL), 5);
    assert.equal(nominalCreditUsd(MEDIUM), 10);
    assert.equal(nominalCreditUsd(LARGE), 25);
    assert.equal(nominalCreditUsd('com.example.other'), 0);

    for (const id of APP_STORE_CREDIT_PRODUCT_IDS) {
      assert.equal(isOfferedAppStoreCreditProduct(id), true);
      assert.equal(isAppStoreCreditProduct(id), true);
    }
    // The net-of-cut v2 packs were never created in the stores: never offered, never credited.
    for (const size of ['small', 'medium', 'large']) {
      const id = `com.spruceapp.player.credits.v2.${size}`;
      assert.equal(isOfferedAppStoreCreditProduct(id), false);
      assert.equal(isAppStoreCreditProduct(id), false);
    }
  });

  it('orders packs cheapest first, whatever order StoreKit returns', () => {
    const ordered = orderAppStoreProducts([
      product(LARGE, 24.99),
      product(SMALL, 4.99),
      product(MEDIUM, 9.99),
    ]);
    assert.deepEqual(
      ordered.map((p) => p.id),
      [SMALL, MEDIUM, LARGE]
    );
  });

  it('keeps the catalog order for equal prices', () => {
    const ordered = orderAppStoreProducts([product(LARGE, 0), product(MEDIUM, 0), product(SMALL, 0)]);
    assert.deepEqual(
      ordered.map((p) => p.id),
      [SMALL, MEDIUM, LARGE]
    );
  });

  it('drops unknown products, the never-created v2 packs, and duplicates', () => {
    const ordered = orderAppStoreProducts([
      product('com.example.coins', 0.99),
      product('com.spruceapp.player.credits.v2.small', 4.99, 'Never Created'),
      product(MEDIUM, 9.99, 'Medium Credit Pack'),
      product(MEDIUM, 9.99, 'Duplicate'),
    ]);
    assert.deepEqual(
      ordered.map((p) => p.id),
      [MEDIUM]
    );
    assert.deepEqual(
      ordered.map((p) => p.displayName),
      ['Medium Credit Pack']
    );
  });

  it('never names an amount of money or mentions store cuts, margins, or fees in its own copy', () => {
    const labels = [
      ...Object.values(storeLabelsFor('app_store')),
      ...Object.values(storeLabelsFor('google_play')),
    ];
    const texts = [
      ...Object.values(APP_STORE_COPY).map((n) => n.text),
      ...Object.values(storeCopyFor('google_play')).map((n) => n.text),
      APP_STORE_PRIVACY_TEXT,
      APP_STORE_UNAVAILABLE_TEXT,
      APP_STORE_KEY_CHANGE_WAIT_TEXT,
    ];
    for (const text of texts) assert.doesNotMatch(text, /[$€£¥]|\d/);
    for (const text of [...texts, ...labels]) {
      assert.doesNotMatch(text, /\b(cut|commission|margin|fee|fees|30%|percent)\b/i);
    }
  });
});

describe('App Store packs: outcome of the credit call', () => {
  it('finishes a purchase another Recovery Key already claimed (409)', () => {
    assert.deepEqual(outcomeForCreditError(apiError(409)), {
      action: 'finish',
      result: 'claimed_elsewhere',
    });
  });

  it('keeps the transaction for every other failure, so StoreKit replays it', () => {
    const failures: unknown[] = [
      apiError(400),
      apiError(500),
      apiError(502),
      apiError(503),
      new NotesApiError('NOT_CONFIGURED', 'Not yet.', { statusCode: 501 }),
      new NotesApiError('RATE_LIMITED', 'Slow down.', { statusCode: 429 }),
      new NotesApiError('UNAUTHORIZED', 'Who?', { statusCode: 401 }),
      new NotesApiError('NETWORK', 'Offline.'),
      new Error('wallet could not be created'),
      undefined,
    ];
    for (const err of failures) {
      assert.deepEqual(outcomeForCreditError(err), { action: 'keep', result: 'retry_later' });
    }
  });

  it('tells the user what happened in plain words', () => {
    assert.equal(
      noticeForCreditOutcome({ action: 'keep', result: 'retry_later' })?.text,
      'Your purchase went through. Your credits will appear soon.'
    );
    assert.match(
      noticeForCreditOutcome({ action: 'finish', result: 'claimed_elsewhere' })?.text ?? '',
      /another Recovery Key/
    );
    assert.equal(noticeForCreditOutcome({ action: 'finish', result: 'credited' })?.tone, 'success');
    assert.equal(noticeForCreditOutcome({ action: 'keep', result: 'needs_key' }), null);
    assert.equal(
      noticeForPurchaseStatus('pending')?.text,
      'Waiting for approval. Credits arrive when the purchase is approved.'
    );
    assert.equal(noticeForPurchaseStatus('cancelled'), null);
    assert.equal(noticeForPurchaseStatus('unverified')?.tone, 'warning');
    assert.equal(noticeForPurchaseStatus('failed')?.tone, 'warning');
  });
});

describe('App Store packs: crediting against the server', () => {
  it('200: sends the signed transaction, applies the balance, then finishes', async () => {
    const seen: { url: string; init?: unknown }[] = [];
    const rec = recorder({
      exchange: serverExchange(
        fetchAnswering(200, { credited: true, balanceMicros: 12_500_000, balanceUsd: 12.5 }, seen)
      ),
    });
    const outcome = await createAppStoreCreditor(rec.deps).credit(transaction('42', LARGE));

    assert.deepEqual(outcome, { action: 'finish', result: 'credited' });
    assert.deepEqual(rec.applied, [{ creditKey: KEY_A, balanceMicros: 12_500_000 }]);
    assert.deepEqual(rec.finished, ['42']);
    assert.equal(seen[0].url, 'https://notes.example.test/api/notes/topup/iap');
    const init = seen[0].init as { method: string; headers: Record<string, string>; body: string };
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, `Bearer ${KEY_A}`);
    assert.deepEqual(JSON.parse(init.body), {
      platform: 'ios',
      productId: LARGE,
      receipt: 'jws-42',
      amountUsd: 25,
    });
  });

  it('409 TOPUP_ALREADY_CLAIMED: finishes without touching this wallet', async () => {
    const rec = recorder({
      exchange: serverExchange(fetchAnswering(409, { error: 'TOPUP_ALREADY_CLAIMED' })),
    });
    const outcome = await createAppStoreCreditor(rec.deps).credit(transaction('43'));
    assert.deepEqual(outcome, { action: 'finish', result: 'claimed_elsewhere' });
    assert.deepEqual(rec.applied, []);
    assert.deepEqual(rec.finished, ['43']);
  });

  it('400 IAP_VERIFICATION_FAILED: finishes as rejected without touching this wallet (1.0.3 review round 2: Neon F1, DeepSeek F2, Astra F2, GLM F2)', async () => {
    const rec = recorder({
      exchange: serverExchange(fetchAnswering(400, { error: 'IAP_VERIFICATION_FAILED' })),
    });
    const outcome = await createAppStoreCreditor(rec.deps).credit(transaction('43b'));
    assert.deepEqual(outcome, { action: 'finish', result: 'rejected' });
    assert.deepEqual(rec.applied, []);
    assert.deepEqual(rec.finished, ['43b']);
    assert.deepEqual(noticeForCreditOutcome(outcome, 'app_store'), APP_STORE_COPY.unverified);
    assert.deepEqual(
      noticeForCreditOutcome(outcome, 'google_play'),
      storeCopyFor('google_play').unverified
    );
  });

  it('400 IAP_UNKNOWN_PRODUCT: keeps the paid transaction unfinished and says so (1.0.3 review: Astra F1, GLM F2)', async () => {
    const rec = recorder({
      exchange: serverExchange(fetchAnswering(400, { error: 'IAP_UNKNOWN_PRODUCT' })),
    });
    const outcome = await createAppStoreCreditor(rec.deps).credit(transaction('43c'));
    assert.deepEqual(outcome, { action: 'keep', result: 'unknown_product' });
    assert.deepEqual(rec.applied, []);
    assert.deepEqual(rec.finished, []);
    assert.deepEqual(noticeForCreditOutcome(outcome, 'app_store'), APP_STORE_COPY.notCreditedYet);
    assert.deepEqual(
      noticeForCreditOutcome(outcome, 'google_play'),
      storeCopyFor('google_play').notCreditedYet
    );
    assert.match(APP_STORE_COPY.notCreditedYet.text, /saved/);
  });

  it('a pack a server does not sell yet stays unfinished until a server credits it (1.0.3 review: Astra F1, GLM F2)', async () => {
    let answer = { status: 400, body: { error: 'IAP_UNKNOWN_PRODUCT' } as unknown };
    const rec = recorder({
      exchange: (creditKey, tx) =>
        serverExchange(fetchAnswering(answer.status, answer.body))(creditKey, tx),
    });
    const creditor = createAppStoreCreditor(rec.deps);
    const tx = transaction('unknown-pack', SMALL);
    assert.deepEqual(await creditor.credit(tx), { action: 'keep', result: 'unknown_product' });
    assert.deepEqual(rec.finished, []);

    answer = { status: 200, body: { credited: true, balanceMicros: 3_450_000, amountMicros: 3_450_000 } };
    assert.deepEqual(await creditor.credit(tx), { action: 'finish', result: 'credited' });
    assert.deepEqual(rec.finished, ['unknown-pack']);
    assert.deepEqual(rec.applied, [{ creditKey: KEY_A, balanceMicros: 3_450_000 }]);
  });

  for (const [status, error] of [
    [400, 'INVALID_INPUT'],
    [501, 'IAP_NOT_CONFIGURED'],
    [500, 'INTERNAL'],
    [503, 'UNAVAILABLE'],
    [503, 'IAP_VERIFIER_UNAVAILABLE'],
  ] as const) {
    it(`${status} ${error}: keeps the transaction unfinished`, async () => {
      const rec = recorder({ exchange: serverExchange(fetchAnswering(status, { error })) });
      const outcome = await createAppStoreCreditor(rec.deps).credit(transaction());
      assert.deepEqual(outcome, { action: 'keep', result: 'retry_later' });
      assert.deepEqual(rec.applied, []);
      assert.deepEqual(rec.finished, []);
    });
  }

  it('network failure: keeps the transaction unfinished', async () => {
    const offline: NotesFetchLike = async () => {
      throw new TypeError('Network request failed');
    };
    const rec = recorder({ exchange: serverExchange(offline) });
    const outcome = await createAppStoreCreditor(rec.deps).credit(transaction());
    assert.deepEqual(outcome, { action: 'keep', result: 'retry_later' });
    assert.deepEqual(rec.finished, []);
  });

  it('no Recovery Key on the device: keeps it and sends nothing', async () => {
    const rec = recorder({ activeWalletKey: () => undefined });
    const outcome = await createAppStoreCreditor(rec.deps).credit(transaction());
    assert.deepEqual(outcome, { action: 'keep', result: 'needs_key' });
    assert.deepEqual(rec.exchanges, []);
    assert.deepEqual(rec.finished, []);
  });

  it('a key switched mid-call: finishes, says where the credits went, shows no balance', async () => {
    let activeKey = KEY_A;
    const sentTo: string[] = [];
    const rec = recorder({
      activeWalletKey: () => activeKey,
      exchange: async (key) => {
        sentTo.push(key);
        activeKey = KEY_B;
        return { balanceMicros: 5_000_000 };
      },
    });
    const outcome = await createAppStoreCreditor(rec.deps).credit(transaction('44'));
    assert.deepEqual(sentTo, [KEY_A]);
    assert.deepEqual(outcome, { action: 'finish', result: 'credited_other_key' });
    assert.deepEqual(rec.applied, []);
    assert.deepEqual(rec.finished, ['44']);
    assert.equal(
      noticeForCreditOutcome(outcome)?.text,
      'These credits went to your previous Recovery Key. Restore that key to use them.'
    );
  });

  it('a failed local save still finishes a credited purchase', async () => {
    const rec = recorder({
      applyBalance: async () => {
        throw new Error('disk full');
      },
    });
    const outcome = await createAppStoreCreditor(rec.deps).credit(transaction('45'));
    assert.deepEqual(outcome, { action: 'finish', result: 'credited' });
    assert.deepEqual(rec.finished, ['45']);
  });

  it('a failed finish keeps the outcome, and the next delivery posts and finishes again', async () => {
    const finishAnswers = [false, true];
    const rec = recorder();
    rec.deps.finish = async (transactionId) => {
      rec.finished.push(transactionId);
      return finishAnswers.shift() ?? true;
    };
    const creditor = createAppStoreCreditor(rec.deps);
    const first = await creditor.credit(transaction('46'));
    assert.deepEqual(first, { action: 'finish', result: 'credited' });
    await creditor.credit(transaction('46'));
    await creditor.credit(transaction('46'));
    assert.deepEqual(rec.exchanges, ['46', '46'], 'retried once, then settled');
    assert.deepEqual(rec.finished, ['46', '46']);
  });

  it('a key that changes off the chain during the finish is reported as the other key', async () => {
    let activeKey = KEY_A;
    const reports: string[] = [];
    const rec = recorder({
      activeWalletKey: () => activeKey,
      finish: async () => {
        activeKey = KEY_B;
        return true;
      },
      report: (_tx, outcome) => reports.push(outcome.result),
    });
    const outcome = await createAppStoreCreditor(rec.deps).credit(transaction('48'));
    assert.deepEqual(outcome, { action: 'finish', result: 'credited_other_key' });
    assert.deepEqual(reports, ['credited_other_key']);
  });

  it('finishes and reports before a queued key change runs', async () => {
    const order: string[] = [];
    const finishing = deferred<boolean>();
    const rec = recorder({
      finish: () => {
        order.push('finish');
        return finishing.promise;
      },
      report: (_tx, outcome) => order.push(`report ${outcome.result}`),
    });
    const creditor = createAppStoreCreditor(rec.deps);
    const credited = creditor.credit(transaction('49'));
    await settle();
    const change = creditor.runExclusive(async () => {
      order.push('key change');
    });
    await settle();
    finishing.resolve(true);
    await Promise.all([credited, change]);
    assert.deepEqual(order, ['finish', 'report credited', 'key change']);
  });

  it('overlapping deliveries share one report', async () => {
    const reports: string[] = [];
    const rec = recorder({
      exchange: async () => Promise.reject(apiError(503)),
      report: (tx) => reports.push(tx.transactionId),
    });
    const creditor = createAppStoreCreditor(rec.deps);
    await Promise.all([creditor.credit(transaction('50')), creditor.credit(transaction('50'))]);
    assert.deepEqual(reports, ['50']);
  });

  it('a finish that throws counts as failed', async () => {
    const rec = recorder({ finish: async () => Promise.reject(new Error('gone')) });
    const creditor = createAppStoreCreditor(rec.deps);
    assert.equal((await creditor.credit(transaction('47'))).result, 'credited');
    await creditor.credit(transaction('47'));
    assert.deepEqual(rec.exchanges, ['47', '47']);
  });
});

describe('App Store packs: one attempt per transaction', () => {
  it('overlapping deliveries of one transaction share one server call', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rec = recorder();
    const exchange = rec.deps.exchange;
    rec.deps.exchange = async (key, tx) => {
      await gate;
      return exchange(key, tx);
    };
    const creditor = createAppStoreCreditor(rec.deps);

    const fromPurchase = creditor.credit(transaction('50'));
    const fromUpdates = creditor.credit(transaction('50'));
    const otherTransaction = creditor.credit(transaction('51'));
    release();
    const outcomes = await Promise.all([fromPurchase, fromUpdates, otherTransaction]);

    assert.equal(outcomes[0], outcomes[1]);
    assert.deepEqual(rec.exchanges.sort(), ['50', '51']);
    assert.deepEqual(rec.finished.sort(), ['50', '51']);
  });

  it('a finished transaction is never sent again', async () => {
    const rec = recorder();
    const creditor = createAppStoreCreditor(rec.deps);
    await creditor.credit(transaction('60'));
    const again = await creditor.credit(transaction('60'));
    assert.deepEqual(again, { action: 'finish', result: 'credited' });
    assert.deepEqual(rec.exchanges, ['60']);
    assert.deepEqual(rec.finished, ['60']);
  });

  it('a kept transaction is tried again on the next delivery', async () => {
    let failNext = true;
    const rec = recorder();
    const exchange = rec.deps.exchange;
    rec.deps.exchange = async (key, tx) => {
      if (failNext) {
        failNext = false;
        rec.exchanges.push(tx.transactionId);
        throw apiError(503);
      }
      return exchange(key, tx);
    };
    const creditor = createAppStoreCreditor(rec.deps);

    assert.equal((await creditor.credit(transaction('70'))).action, 'keep');
    assert.equal((await creditor.credit(transaction('70'))).action, 'finish');
    assert.deepEqual(rec.exchanges, ['70', '70']);
    assert.deepEqual(rec.finished, ['70']);
  });
});

/** A promise the test resolves by hand. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('App Store packs: credits and key changes run in order', () => {
  it('a slow older answer never overwrites a newer balance', async () => {
    // The fake server credits at the moment it receives a request; the first answer is slow.
    let serverBalance = 0;
    const firstAnswer = deferred();
    let calls = 0;
    const rec = recorder({
      exchange: async (_key, tx) => {
        serverBalance += 5_000_000;
        const balanceMicros = serverBalance;
        rec.exchanges.push(tx.transactionId);
        if (++calls === 1) await firstAnswer.promise;
        return { balanceMicros };
      },
    });
    const creditor = createAppStoreCreditor(rec.deps);

    const first = creditor.credit(transaction('80'));
    const second = creditor.credit(transaction('81'));
    await settle();
    assert.deepEqual(rec.exchanges, ['80'], 'the second waits for the first answer');
    firstAnswer.resolve();
    await Promise.all([first, second]);

    assert.deepEqual(
      rec.applied.map((a) => a.balanceMicros),
      [5_000_000, 10_000_000]
    );
  });

  it('reports a credit in progress until it settles', async () => {
    const answer = deferred();
    const rec = recorder();
    const exchange = rec.deps.exchange;
    rec.deps.exchange = async (key, tx) => {
      await answer.promise;
      return exchange(key, tx);
    };
    const creditor = createAppStoreCreditor(rec.deps);
    assert.equal(creditor.isCrediting(), false);

    const attempt = creditor.credit(transaction('90'));
    assert.equal(creditor.isCrediting(), true);
    answer.resolve();
    await attempt;
    assert.equal(creditor.isCrediting(), false);
  });

  it('a key change waits for the credit in progress', async () => {
    const answer = deferred();
    let activeKey = KEY_A;
    const order: string[] = [];
    const rec = recorder({
      activeWalletKey: () => activeKey,
      exchange: async () => {
        await answer.promise;
        order.push('credited A');
        return { balanceMicros: 5_000_000 };
      },
    });
    const creditor = createAppStoreCreditor(rec.deps);

    const attempt = creditor.credit(transaction('91'));
    const restore = creditor.runExclusive(async () => {
      order.push('restored B');
      activeKey = KEY_B;
    });
    await settle();
    assert.deepEqual(order, []);
    answer.resolve();
    const [outcome] = await Promise.all([attempt, restore]);

    assert.deepEqual(order, ['credited A', 'restored B']);
    assert.deepEqual(outcome, { action: 'finish', result: 'credited' });
    assert.deepEqual(rec.applied, [{ creditKey: KEY_A, balanceMicros: 5_000_000 }]);
  });

  it('a credit that arrives during a key change goes to the new key', async () => {
    const change = deferred();
    let activeKey = KEY_A;
    const sentTo: string[] = [];
    const rec = recorder({
      activeWalletKey: () => activeKey,
      exchange: async (key) => {
        sentTo.push(key);
        return { balanceMicros: 5_000_000 };
      },
    });
    const creditor = createAppStoreCreditor(rec.deps);

    const restore = creditor.runExclusive(async () => {
      await change.promise;
      activeKey = KEY_B;
    });
    const attempt = creditor.credit(transaction('92'));
    await settle();
    assert.deepEqual(sentTo, []);
    change.resolve();
    const [, outcome] = await Promise.all([restore, attempt]);

    assert.deepEqual(sentTo, [KEY_B]);
    assert.deepEqual(outcome, { action: 'finish', result: 'credited' });
  });

  it('a failed key change does not block later credits', async () => {
    const rec = recorder();
    const creditor = createAppStoreCreditor(rec.deps);
    await assert.rejects(
      creditor.runExclusive(async () => {
        throw new Error('recovery key not recognized');
      })
    );
    assert.equal((await creditor.credit(transaction('93'))).result, 'credited');
  });
});

describe('App Store packs: what a pack buys', () => {
  it('names the credit in US dollars, unmistakable beside a local store price (1.0.3 review: Neon F2, Carbon F4)', () => {
    assert.equal(appStorePackCreditLabel(SMALL), 'US$5.00 credit');
    assert.equal(appStorePackCreditLabel(MEDIUM), 'US$10.00 credit');
    assert.equal(appStorePackCreditLabel(LARGE), 'US$25.00 credit');
    assert.equal(appStorePackCreditLabel('com.example.coins'), null);
  });

  it('estimates hours of notes from the pack credit amount', () => {
    assert.equal(appStorePackEstimate(SMALL, 0.028), 'About 178 hours of notes');
    assert.equal(appStorePackEstimate(LARGE, 0.028), 'About 892 hours of notes');
  });

  it('falls back to the default rate and never says less than one hour', () => {
    assert.equal(appStorePackEstimate(SMALL, 0), 'About 54 hours of notes');
    assert.equal(appStorePackEstimate(SMALL, Number.NaN), 'About 54 hours of notes');
    assert.equal(appStorePackEstimate(SMALL, 50), 'About 1 hour of notes');
  });

  it('names hours, never money, and nothing for an unknown product', () => {
    for (const id of APP_STORE_CREDIT_PRODUCT_IDS) {
      assert.doesNotMatch(appStorePackEstimate(id, 0.028) ?? '', /[$€£¥]/);
    }
    assert.equal(appStorePackEstimate('com.example.coins', 0.028), null);
  });
});

const KEY_NEW = `pine_${'c'.repeat(64)}`;

/** Lets queued promise chains run to the end. */
async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) await settle();
}

interface ServiceHarness {
  service: AppStoreService;
  walletKey: string | undefined;
  keysCreated: number;
  unfinished: AppStoreTransaction[];
  exchanges: { key: string; id: string }[];
  finished: string[];
  announced: string[];
  /** Answers `finishTransaction`; true by default. */
  finishAnswer: (id: string) => boolean;
  finishGate: Promise<void>;
  /** What a failing query rejects with. */
  queryError: Error;
  /** Held by the store before it answers with the purchases it listed. */
  queryGate: Promise<unknown>;
  /** The startup that reads the wallet. */
  ready: () => Promise<void>;
  /** Held by `ensureWalletKey` before it makes a key. */
  keyGate: Promise<void>;
  /** App Store purchase sheets opened. */
  sheetsOpened: number;
  exchangeGate: Promise<void>;
  exchangeFails: boolean;
  loadProducts: () => Promise<AppStoreProduct[]>;
  purchaseResult: AppStoreTransaction | null;
  update?: (transaction: AppStoreTransaction) => void;
  /** Replay passes started: each asks StoreKit for its unfinished transactions once. */
  passes: number;
  /** The store cannot be asked for its unfinished transactions. */
  queryFails: boolean;
  /** False: the device has no store app, or payments are off. */
  storePresent: boolean;
  /** Runs as each pass asks StoreKit, after `passes` counts it. */
  onPass?: () => void;
  /** Optional hook called when a transaction is credited (e.g. SQLite top-up log). */
  onCredited?: (transaction: AppStoreTransaction) => void | Promise<void>;
}

/** Reported finishes kept in memory, as the notes database keeps them across launches. */
interface MemoryFinishes {
  store: ReportedFinishesStore;
  /** What is saved now. */
  ids: string[];
  saves: number;
}

function memoryFinishes(initial: string[] = []): MemoryFinishes {
  const memory: MemoryFinishes = { ids: [...initial], saves: 0, store: undefined as never };
  memory.store = {
    load: async () => [...memory.ids],
    save: async (ids) => {
      memory.saves += 1;
      memory.ids = [...ids];
    },
  };
  return memory;
}

/** The service with a fake StoreKit and wallet; key creation reports itself like notesService. */
/** Long enough for every gate a test opens by itself. */
const TEST_STORE_TIMEOUT_MS = 150;

function serviceHarness(
  walletKey?: string,
  finishedIds: ReportedFinishesStore = memoryFinishes().store,
  enabled = true
): ServiceHarness {
  const h = {
    walletKey,
    keysCreated: 0,
    unfinished: [],
    exchanges: [],
    finished: [],
    announced: [],
    finishAnswer: () => true,
    finishGate: Promise.resolve(),
    keyGate: Promise.resolve(),
    sheetsOpened: 0,
    exchangeGate: Promise.resolve(),
    exchangeFails: false,
    loadProducts: async () => [product(SMALL, 4.99)],
    purchaseResult: null,
    passes: 0,
    queryFails: false,
    queryError: new Error('The store did not answer.'),
    queryGate: Promise.resolve(),
    ready: async () => {},
    storePresent: true,
  } as unknown as ServiceHarness;
  const storeKit: AppStoreKit = {
    isStoreKitAvailable: () => h.storePresent,
    loadProducts: () => h.loadProducts(),
    purchase: async () => {
      h.sheetsOpened += 1;
      return h.purchaseResult
        ? { status: 'purchased', ...h.purchaseResult }
        : { status: 'cancelled' };
    },
    finishTransaction: async (id) => {
      await h.finishGate;
      h.finished.push(id);
      const ok = h.finishAnswer(id);
      if (ok) h.unfinished = h.unfinished.filter((t) => t.transactionId !== id);
      return ok;
    },
    unfinishedTransactions: async () => {
      h.passes += 1;
      h.onPass?.();
      if (h.queryFails) throw h.queryError;
      const listed = [...h.unfinished];
      await h.queryGate;
      return listed;
    },
    addTransactionUpdateListener: (listener) => {
      h.update = listener;
      return null;
    },
  };
  h.service = createAppStoreService({
    enabled,
    storeKit,
    wallet: {
      ready: () => h.ready(),
      ensureWalletKey: async () => {
        await h.keyGate;
        if (!h.walletKey) {
          h.walletKey = KEY_NEW;
          h.keysCreated += 1;
          h.service.onKeyChanged();
        }
        return h.walletKey;
      },
      activeWalletKey: () => h.walletKey,
      applyBalance: async () => {},
    },
    exchange: async (key, tx) => {
      await h.exchangeGate;
      h.exchanges.push({ key, id: tx.transactionId });
      if (h.exchangeFails) throw apiError(503);
      return { balanceMicros: 5_000_000 };
    },
    announce: (text) => h.announced.push(text),
    finishedIds,
    onCredited: (tx) => h.onCredited?.(tx),
    storeTimeoutMs: TEST_STORE_TIMEOUT_MS,
  });
  return h;
}

const creditedText = APP_STORE_COPY.credited.text;

describe('App Store packs: purchases waiting for a Recovery Key', () => {
  it('no key: the launch replay keeps the purchase, sends nothing and creates no key', async () => {
    const h = serviceHarness();
    h.unfinished = [transaction('100')];
    h.service.start();
    await h.service.replay();

    assert.deepEqual(h.exchanges, []);
    assert.deepEqual(h.finished, []);
    assert.equal(h.keysCreated, 0);
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, ['100']);
  });

  it('a purchase on Transaction.updates with no key waits too', async () => {
    const h = serviceHarness();
    h.service.start();
    h.unfinished = [transaction('101')];
    h.update?.(transaction('101'));
    await drain();
    assert.deepEqual(h.exchanges, []);
    assert.equal(h.keysCreated, 0);
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, ['101']);
  });

  it('a restored key gets the waiting purchase', async () => {
    const h = serviceHarness();
    h.unfinished = [transaction('102')];
    await h.service.replay();

    h.walletKey = KEY_B;
    h.service.onKeyChanged();
    await h.service.replay();

    assert.deepEqual(h.exchanges, [{ key: KEY_B, id: '102' }]);
    assert.deepEqual(h.finished, ['102']);
    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, []);
  });

  it('Add to a New Key creates one key and credits the waiting purchase', async () => {
    const h = serviceHarness();
    h.unfinished = [transaction('103')];
    h.service.open();
    await h.service.replay();
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, ['103']);

    await h.service.addWaitingPurchasesToNewKey();
    await drain();

    assert.equal(h.keysCreated, 1);
    assert.deepEqual(h.exchanges, [{ key: KEY_NEW, id: '103' }]);
    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.deepEqual(h.announced, [creditedText]);
  });

  /** A Lightning payment that needs only its key. */
  const lightning = (h: ServiceHarness) => h.service.prepareOtherPayment(async (key) => key);

  it('a Lightning payment makes no key while a store purchase waits for one', async () => {
    const h = serviceHarness();
    h.unfinished = [transaction('107')];
    // Not reported yet: the check asks the store itself.
    assert.deepEqual(await lightning(h), { blocked: 'purchase_waiting' });
    assert.equal(h.keysCreated, 0);
    assert.deepEqual(h.exchanges, []);

    h.walletKey = KEY_B;
    h.service.onKeyChanged();
    await h.service.replay();
    assert.deepEqual(await lightning(h), { blocked: null, payment: KEY_B });
    assert.deepEqual(h.exchanges, [{ key: KEY_B, id: '107' }]);
  });

  it('a Lightning payment with nothing waiting creates the key', async () => {
    const h = serviceHarness();
    assert.deepEqual(await lightning(h), { blocked: null, payment: KEY_NEW });
    assert.equal(h.keysCreated, 1);
  });

  it('a failed store query keeps the waiting purchase, and no payment makes a key (build 14: Astra F2)', async () => {
    const h = serviceHarness();
    h.unfinished = [transaction('108')];
    await h.service.replay();
    h.queryFails = true;
    assert.equal(await h.service.replay(), 'no_answer');
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, ['108'], 'still known to wait');
    assert.deepEqual(await lightning(h), { blocked: 'purchase_waiting' });
    await h.service.purchase(SMALL);
    assert.deepEqual([h.keysCreated, h.sheetsOpened], [0, 0]);
    assert.deepEqual(h.exchanges, []);
  });

  it('a store that never answered blocks a new key, says so, and stops blocking once it answers (build 14: Astra F2)', async () => {
    const h = serviceHarness();
    h.queryFails = true;
    h.service.open();
    assert.deepEqual(await lightning(h), { blocked: 'store_unreachable' });
    await h.service.purchase(SMALL);
    assert.deepEqual([h.keysCreated, h.sheetsOpened], [0, 0]);
    assert.equal(h.service.state.getState().notice?.text, APP_STORE_COPY.storeUnreachable.text);

    // The way on: restore a key (nothing to ask the store then), or try again.
    h.walletKey = KEY_B;
    assert.deepEqual(await lightning(h), { blocked: null, payment: KEY_B });
    h.walletKey = undefined;
    h.queryFails = false;
    assert.deepEqual(await lightning(h), { blocked: null, payment: KEY_NEW });
  });

  it('a device without the store still pays with Lightning on a new key', async () => {
    const h = serviceHarness();
    h.queryFails = true;
    h.storePresent = false;
    assert.deepEqual(await lightning(h), { blocked: null, payment: KEY_NEW });
  });

  it('an install without store billing never asks the store for a Lightning payment', async () => {
    const h = serviceHarness(undefined, undefined, false);
    h.queryFails = true;
    assert.deepEqual(await lightning(h), { blocked: null, payment: KEY_NEW });
    assert.equal(h.passes, 0);
  });

  for (const pay of ['a Lightning payment', 'a store purchase'] as const) {
    /** What the payment came to: its block, or null when it went ahead. */
    const start = async (h: ServiceHarness) => {
      if (pay === 'a Lightning payment') return (await lightning(h)).blocked;
      await h.service.purchase(SMALL);
      return h.sheetsOpened > 0 ? null : 'purchase_waiting';
    };

    it(`a purchase delivered while ${pay} waits its turn blocks the key (review round 1: Neon F2, Carbon F3)`, async () => {
      const h = serviceHarness();
      h.service.start();
      await drain();
      const turn = deferred();
      const change = h.service.afterCredits(() => turn.promise);
      const paying = start(h);
      await drain();
      // Its credit queues on the chain behind the payment.
      h.unfinished = [transaction('109')];
      h.update?.(transaction('109'));
      turn.resolve();
      await change;
      assert.equal(await paying, 'purchase_waiting');
      assert.equal(h.keysCreated, 0);
      assert.deepEqual(h.exchanges, []);
      assert.deepEqual(h.service.state.getState().awaitingKeyIds, ['109']);
    });

    it(`a key removed while ${pay} waits its turn has the store asked first (review round 1: Neon F2, Carbon F3)`, async () => {
      const h = serviceHarness(KEY_A);
      const turn = deferred();
      const change = h.service.afterCredits(async () => {
        await turn.promise;
        h.walletKey = undefined;
        h.unfinished = [transaction('110')];
      });
      const paying = start(h);
      await drain();
      turn.resolve();
      await change;
      assert.equal(await paying, 'purchase_waiting');
      assert.equal(h.keysCreated, 0);
      assert.deepEqual(h.exchanges, []);
    });

    it(`${pay} reads the key only after startup did (review round 1: Carbon F7)`, async () => {
      const h = serviceHarness();
      const started = deferred();
      h.ready = async () => {
        await started.promise;
        h.walletKey = KEY_A;
      };
      h.queryFails = true;
      const paying = start(h);
      await drain();
      assert.equal(h.passes, 0);
      started.resolve();
      assert.equal(await paying, null);
      assert.equal(h.keysCreated, 0);
    });
  }

  it('a wallet that could not be read stops every payment and says so (review round 1: Carbon F1)', async () => {
    const h = serviceHarness();
    h.service.open();
    h.ready = () => Promise.reject(new WalletUnreadError());
    await assert.rejects(lightning(h), { name: 'WalletUnreadError' });
    await h.service.purchase(SMALL);
    assert.deepEqual([h.keysCreated, h.sheetsOpened], [0, 0]);
    assert.equal(h.service.state.getState().notice?.text, APP_STORE_COPY.walletUnread.text);
  });

  it('billing this device can never use counts as no store, unless a purchase waits (review round 1: Neon F3, Carbon F4)', async () => {
    const unavailable = Object.assign(new Error('BILLING_UNAVAILABLE'), { code: 'ERR_BILLING_UNAVAILABLE' });
    const h = serviceHarness();
    h.unfinished = [transaction('111')];
    await h.service.replay();
    h.queryFails = true;
    h.queryError = unavailable;
    assert.deepEqual(await lightning(h), { blocked: 'purchase_waiting' });

    const fresh = serviceHarness();
    fresh.queryFails = true;
    fresh.queryError = Object.assign(new Error('down'), { code: 'ERR_BILLING_CONNECT' });
    assert.deepEqual(await lightning(fresh), { blocked: 'store_unreachable' }, 'a passing failure still blocks');
    fresh.queryError = unavailable;
    assert.deepEqual(await lightning(fresh), { blocked: null, payment: KEY_NEW });
  });

  it('a store that never answers a query blocks for its time limit only (review round 1: Carbon F8)', { timeout: 5_000 }, async () => {
    const h = serviceHarness();
    const late = deferred();
    h.queryGate = late.promise;
    assert.deepEqual(await lightning(h), { blocked: 'store_unreachable' });
    // A purchase delivered meanwhile stays when the old, empty answer comes at last.
    h.service.start();
    h.update?.(transaction('112'));
    await drain();
    late.resolve();
    await drain();
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, ['112']);
  });

  it('a waiting purchase delivered again during a replay stays, whatever the older list says (review round 2: K3.1 F3)', async () => {
    const h = serviceHarness();
    h.service.start();
    h.unfinished = [transaction('114')];
    await h.service.replay();
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, ['114']);
    const answer = deferred();
    h.queryGate = answer.promise;
    h.unfinished = [];
    const replayed = h.service.replay();
    await drain();
    h.update?.(transaction('114'));
    await drain();
    answer.resolve();
    await replayed;
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, ['114']);
    // The next list is newer than that delivery.
    await h.service.replay();
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, []);
  });

  it('a finish that never answers frees the chain, is sent again, and credits once (review round 1: Carbon F8)', { timeout: 5_000 }, async () => {
    const h = serviceHarness(KEY_A);
    const late = deferred();
    h.finishGate = late.promise;
    h.unfinished = [transaction('113')];
    await h.service.replay();
    assert.equal(await h.service.afterCredits(async () => 'changed'), 'changed');
    h.finishGate = Promise.resolve();
    await h.service.replay();
    assert.deepEqual(h.finished, ['113']);
    late.resolve();
    await drain();
    await h.service.replay();
    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.deepEqual(h.unfinished, []);
  });

  it('a key change waits until a Lightning payment is prepared (build 14: Astra F1)', async () => {
    const h = serviceHarness(KEY_A);
    const saved = deferred();
    const order: string[] = [];
    const quote = h.service.prepareOtherPayment(async (key) => {
      await saved.promise;
      order.push(`saved on ${key === KEY_A ? 'A' : 'another key'}`);
    });
    await drain();
    const change = h.service.afterCredits(async () => {
      order.push('key change');
    });
    await drain();
    assert.deepEqual(order, []);
    saved.resolve();
    await Promise.all([quote, change]);
    assert.deepEqual(order, ['saved on A', 'key change']);
  });

  it('a payment that fails to prepare lets the next key change run', async () => {
    const h = serviceHarness(KEY_A);
    await assert.rejects(h.service.prepareOtherPayment(() => Promise.reject(new Error('timed out'))), /timed out/);
    assert.equal(await h.service.afterCredits(async () => 'changed'), 'changed');
  });

  it('a purchase delivered during a replay keeps waiting after it', async () => {
    const h = serviceHarness();
    h.service.start();
    h.unfinished = [transaction('105')];
    const replayed = h.service.replay();
    h.unfinished = [transaction('105'), transaction('106')];
    h.update?.(transaction('106'));
    await replayed;
    await drain();
    assert.deepEqual([...h.service.state.getState().awaitingKeyIds].sort(), ['105', '106']);
  });

  it('skips products that are not credit packs and never finishes them', async () => {
    const h = serviceHarness(KEY_A);
    h.unfinished = [transaction('104', 'com.example.subscription')];
    await h.service.replay();
    assert.deepEqual(h.exchanges, []);
    assert.deepEqual(h.finished, []);
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, []);
  });
});

describe('App Store packs: one credited event per purchase', () => {
  it('a failed finish is retried once and reported once', async () => {
    const h = serviceHarness(KEY_A);
    const finishAnswers = [false, true];
    h.finishAnswer = () => finishAnswers.shift() ?? true;
    h.unfinished = [transaction('110')];
    h.service.open();

    await h.service.replay();
    await h.service.replay();
    await h.service.replay();

    assert.deepEqual(
      h.exchanges.map((e) => e.id),
      ['110', '110']
    );
    assert.deepEqual(h.finished, ['110', '110']);
    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.deepEqual(h.announced, [creditedText]);
  });

  it('overlapping deliveries of one purchase report one credit', async () => {
    const h = serviceHarness(KEY_A);
    const gate = deferred();
    h.exchangeGate = gate.promise;
    const tx = transaction('111', SMALL);
    h.purchaseResult = tx;
    h.unfinished = [tx];
    h.service.start();
    h.service.open();

    const bought = h.service.purchase(SMALL);
    await settle();
    h.update?.(tx);
    const replayed = h.service.replay();
    gate.resolve();
    await Promise.all([bought, replayed]);
    await drain();

    assert.equal(h.exchanges.length, 1);
    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.deepEqual(h.announced, [creditedText]);
  });

  it('an Ask to Buy approval while the sheet is open reports one credit', async () => {
    const h = serviceHarness(KEY_A);
    h.service.start();
    await drain();
    h.service.open();
    await drain();

    h.unfinished = [transaction('112')];
    h.update?.(transaction('112'));
    await drain();

    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.equal(h.service.state.getState().notice?.text, creditedText);
    assert.deepEqual(h.announced, [creditedText]);
  });

  it('a credit while the sheet is closed counts, but shows and announces nothing', async () => {
    const h = serviceHarness(KEY_A);
    h.unfinished = [transaction('113')];
    await h.service.replay();
    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.equal(h.service.state.getState().notice, null);
    assert.deepEqual(h.announced, []);
  });
});

describe('App Store packs: the sheet', () => {
  it('a message lives only while the sheet is open', async () => {
    const h = serviceHarness(KEY_A);
    h.exchangeFails = true;
    h.unfinished = [transaction('120')];
    await h.service.replay();
    assert.equal(h.service.state.getState().notice, null, 'nothing set while closed');

    const close = h.service.open();
    await h.service.replay();
    assert.equal(h.service.state.getState().notice?.text, APP_STORE_COPY.retryLater.text);
    assert.ok(h.announced.every((text) => text === APP_STORE_COPY.retryLater.text));

    close();
    assert.equal(h.service.state.getState().notice, null);
  });

  it('a key change clears the message', async () => {
    const h = serviceHarness(KEY_A);
    h.exchangeFails = true;
    h.unfinished = [transaction('121')];
    h.service.open();
    await h.service.replay();
    assert.notEqual(h.service.state.getState().notice, null);

    h.walletKey = undefined;
    h.service.onKeyChanged();
    assert.equal(h.service.state.getState().notice, null);
  });

  it('an older product load that fails late never hides the packs a newer one found', async () => {
    const h = serviceHarness(KEY_A);
    let failFirstLoad: (err: Error) => void = () => {};
    const firstLoad = new Promise<AppStoreProduct[]>((_, reject) => {
      failFirstLoad = reject;
    });
    let loads = 0;
    h.loadProducts = () => (++loads === 1 ? firstLoad : Promise.resolve([product(SMALL, 4.99)]));

    const closeFirst = h.service.open();
    closeFirst();
    h.service.open();
    await drain();
    assert.equal(h.service.state.getState().catalog, 'ready');

    failFirstLoad(new Error('App Store offline'));
    await drain();
    assert.equal(h.service.state.getState().catalog, 'ready');
    assert.equal(h.service.state.getState().products.length, 1);
  });

  it('a purchase counts as in flight until its credit settles', async () => {
    const h = serviceHarness(KEY_A);
    const gate = deferred();
    h.exchangeGate = gate.promise;
    h.purchaseResult = transaction('122', SMALL);
    h.service.open();

    const bought = h.service.purchase(SMALL);
    assert.equal(h.service.isPurchaseInFlight(), true);
    gate.resolve();
    await bought;
    assert.equal(h.service.isPurchaseInFlight(), false);
  });
});

describe('App Store packs: new keys and restores take turns', () => {
  it('Add Credit waits for a restore in progress, then buys with the restored key', async () => {
    const h = serviceHarness();
    const restoring = deferred();
    h.purchaseResult = transaction('130', SMALL);
    const restore = h.service.afterCredits(async () => {
      await restoring.promise;
      h.walletKey = KEY_B;
      h.service.onKeyChanged();
    });
    const bought = h.service.purchase(SMALL);
    await drain();
    assert.equal(h.keysCreated, 0);
    assert.equal(h.sheetsOpened, 0, 'no payment before the restore ends');

    restoring.resolve();
    await Promise.all([restore, bought]);
    await drain();
    assert.equal(h.keysCreated, 0);
    assert.deepEqual(h.exchanges, [{ key: KEY_B, id: '130' }]);
  });

  it('a restore waits for a key being made, and then replaces it', async () => {
    const h = serviceHarness();
    const making = deferred();
    h.keyGate = making.promise;
    const adding = h.service.addWaitingPurchasesToNewKey();
    const seen: (string | undefined)[] = [];
    const restore = h.service.afterCredits(async () => {
      seen.push(h.walletKey);
      h.walletKey = KEY_B;
    });
    await drain();
    assert.deepEqual(seen, [], 'the restore has not started');

    making.resolve();
    await Promise.all([adding, restore]);
    assert.deepEqual(seen, [KEY_NEW]);
    assert.equal(h.walletKey, KEY_B);
  });

  it('a purchase and Add to a New Key never run together', async () => {
    const h = serviceHarness();
    const making = deferred();
    h.keyGate = making.promise;
    const adding = h.service.addWaitingPurchasesToNewKey();
    await h.service.purchase(SMALL);
    assert.equal(h.sheetsOpened, 0);
    assert.deepEqual(h.service.state.getState().busy, { action: 'new_key' });

    making.resolve();
    await adding;
    await h.service.addWaitingPurchasesToNewKey();
    assert.equal(h.keysCreated, 1);
    assert.equal(h.service.state.getState().busy, null);
  });

  it('with no key and a purchase waiting, Add Credit makes no key and opens no sheet', async () => {
    const h = serviceHarness();
    h.unfinished = [transaction('140')];
    h.purchaseResult = transaction('141', SMALL);
    h.service.open();

    await h.service.purchase(SMALL);
    await drain();
    assert.equal(h.keysCreated, 0);
    assert.equal(h.sheetsOpened, 0);
    assert.deepEqual(h.exchanges, []);
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, ['140']);
  });
});

describe('App Store packs: reports and replays after round 3', () => {
  it('a key change queued during the finish sees the credit already reported', async () => {
    const h = serviceHarness(KEY_A);
    h.service.open();
    await drain();
    const finishing = deferred();
    h.finishGate = finishing.promise;
    h.unfinished = [transaction('150')];
    const replayed = h.service.replay();
    await drain();

    let creditedBeforeChange = -1;
    const change = h.service.afterCredits(async () => {
      creditedBeforeChange = h.service.state.getState().creditedCount;
      h.walletKey = KEY_B;
      h.service.onKeyChanged();
    });
    finishing.resolve();
    await Promise.all([replayed, change]);
    await drain();
    assert.equal(creditedBeforeChange, 1);
    assert.deepEqual(h.announced, [creditedText]);
  });

  it('removing the key shows a kept purchase as waiting at once, and sends nothing', async () => {
    const h = serviceHarness(KEY_A);
    h.exchangeFails = true;
    h.unfinished = [transaction('160')];
    h.service.open();
    await drain();
    assert.equal(h.exchanges.length, 1);

    h.walletKey = undefined;
    h.service.onKeyChanged();
    await drain();
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, ['160']);
    assert.equal(h.exchanges.length, 1);
  });

  it('overlapping deliveries that fail show one message', async () => {
    const h = serviceHarness(KEY_A);
    h.service.start();
    h.service.open();
    await drain();
    const gate = deferred();
    h.exchangeGate = gate.promise;
    h.exchangeFails = true;
    const tx = transaction('170');
    h.unfinished = [tx];

    h.update?.(tx);
    const replayed = h.service.replay();
    await settle();
    gate.resolve();
    await replayed;
    await drain();
    assert.equal(h.exchanges.length, 1);
    assert.deepEqual(h.announced, [APP_STORE_COPY.retryLater.text]);
  });

  it('Add to a New Key posts each waiting purchase once', async () => {
    const h = serviceHarness();
    h.exchangeFails = true;
    h.unfinished = [transaction('171')];
    h.service.open();
    await drain();

    await h.service.addWaitingPurchasesToNewKey();
    await drain();
    assert.deepEqual(h.exchanges, [{ key: KEY_NEW, id: '171' }]);
  });

  it('Add to a New Key stays busy until the waiting purchase is credited', async () => {
    const h = serviceHarness();
    h.unfinished = [transaction('172')];
    h.service.open();
    await drain();
    const crediting = deferred();
    h.exchangeGate = crediting.promise;
    const creditedWhenIdle: number[] = [];
    h.service.state.subscribe((next, prev) => {
      if (prev.busy && !next.busy) creditedWhenIdle.push(next.creditedCount);
    });

    const adding = h.service.addWaitingPurchasesToNewKey();
    await drain();
    assert.equal(h.keysCreated, 1);
    assert.deepEqual(h.service.state.getState().busy, { action: 'new_key' });

    crediting.resolve();
    await adding;
    assert.deepEqual(creditedWhenIdle, [1], 'busy clears only after the credit');
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, []);
  });

  it('a credited purchase whose finish failed never waits for a key', async () => {
    const h = serviceHarness(KEY_A);
    h.finishAnswer = () => false;
    h.unfinished = [transaction('173')];
    h.service.open();
    await drain();
    assert.equal(h.service.state.getState().creditedCount, 1);

    h.walletKey = undefined;
    h.service.onKeyChanged();
    await drain();
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, []);
    assert.equal(h.exchanges.length, 1, 'nothing sent without a key');
  });

  it('a credited purchase whose finish failed is never announced again, whatever a later delivery says', async () => {
    const h = serviceHarness(KEY_A);
    h.finishAnswer = () => false;
    h.unfinished = [transaction('174')];
    h.service.open();
    await drain();
    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.deepEqual(h.announced, [creditedText]);

    // Offline on the retried delivery, then the key removed: still unfinished both times.
    h.exchangeFails = true;
    await h.service.replay();
    h.walletKey = undefined;
    h.service.onKeyChanged();
    await drain();
    assert.equal(h.exchanges.length, 2, 'the offline retry was sent');
    assert.deepEqual(h.announced, [creditedText]);
    assert.equal(h.service.state.getState().notice, null);
    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.deepEqual(h.service.state.getState().awaitingKeyIds, []);
  });

  it('a replay asked for just as the last pass ends still gets a pass of its own', async () => {
    // The ask lands on each microtask in turn around the end of the replay: wherever it lands,
    // a pass starts after it. A pass would otherwise be lost between the loop and its cleanup.
    const MICROTASKS_SCANNED = 40;
    for (let delay = 0; delay < MICROTASKS_SCANNED; delay += 1) {
      const h = serviceHarness(KEY_A);
      let passesWhenAsked = -1;
      h.onPass = () => {
        if (h.passes !== 1) return;
        let later = Promise.resolve();
        for (let i = 0; i < delay; i += 1) later = later.then(() => {});
        later.then(() => {
          passesWhenAsked = h.passes;
          h.service.replay().catch(() => {});
        });
      };
      await h.service.replay();
      await drain();
      assert.ok(passesWhenAsked >= 1, `asked after ${delay} microtasks`);
      assert.ok(h.passes > passesWhenAsked, `asked after ${delay} microtasks: no pass ran after it`);
    }
  });

  it('one sheet closing leaves another open sheet its messages', async () => {
    const h = serviceHarness(KEY_A);
    h.exchangeFails = true;
    const closeA = h.service.open();
    const closeB = h.service.open();
    await drain();
    closeA();
    closeA();

    h.unfinished = [transaction('180')];
    await h.service.replay();
    assert.equal(h.service.state.getState().notice?.text, APP_STORE_COPY.retryLater.text);
    closeB();
    assert.equal(h.service.state.getState().notice, null);
  });
});

describe('App Store packs: a refunded purchase', () => {
  const refundedText = 'This purchase was refunded, so no credits were added.';

  it('409 TOPUP_REFUNDED finishes with its own outcome and message', async () => {
    const rec = recorder({ exchange: serverExchange(fetchAnswering(409, { error: 'TOPUP_REFUNDED' })) });
    const outcome = await createAppStoreCreditor(rec.deps).credit(transaction('190'));
    assert.deepEqual(outcome, { action: 'finish', result: 'refunded' });
    assert.deepEqual(rec.applied, []);
    assert.deepEqual(rec.finished, ['190']);
    assert.deepEqual(noticeForCreditOutcome(outcome), { tone: 'warning', text: refundedText });
    assert.doesNotMatch(refundedText, /Recovery Key/);
  });

  it('only a 409 with the refunded code reads as refunded', () => {
    const refunded = new NotesApiError('SERVER_ERROR', 'x', { statusCode: 409, serverCode: 'TOPUP_REFUNDED' });
    const claimed = new NotesApiError('SERVER_ERROR', 'x', { statusCode: 409, serverCode: 'TOPUP_ALREADY_CLAIMED' });
    const otherStatus = new NotesApiError('SERVER_ERROR', 'x', { statusCode: 500, serverCode: 'TOPUP_REFUNDED' });
    assert.equal(isRefundedTopupError(refunded), true);
    assert.equal(isRefundedTopupError(claimed), false);
    assert.equal(isRefundedTopupError(otherStatus), false);
    assert.deepEqual(outcomeForCreditError(claimed), { action: 'finish', result: 'claimed_elsewhere' });
    assert.deepEqual(outcomeForCreditError(otherStatus), { action: 'keep', result: 'retry_later' });
  });

  it('the Lightning status route answers a refunded top-up the same way', async () => {
    const answer = pollTopupInvoiceStatusApi({
      invoiceId: 'Abc123Invoice',
      apiBaseUrl: 'https://notes.example.test/api/notes',
      fetchImpl: fetchAnswering(409, { error: 'TOPUP_REFUNDED' }),
    });
    await assert.rejects(answer, (err) => isRefundedTopupError(err));
  });

  it('the service finishes it, counts no credit and says it was refunded', async () => {
    const h = serviceHarness(KEY_A);
    h.service.open();
    h.unfinished = [transaction('191')];
    const refunded = new NotesApiError('SERVER_ERROR', 'x', { statusCode: 409, serverCode: 'TOPUP_REFUNDED' });
    h.exchangeGate = Promise.reject(refunded);
    h.exchangeGate.catch(() => {});
    await h.service.replay();
    assert.deepEqual(h.finished, ['191']);
    assert.equal(h.service.state.getState().creditedCount, 0);
    assert.deepEqual(h.announced, [refundedText]);
  });
});

describe('App Store packs: reported finishes survive a restart', () => {
  it('a purchase reported before the restart is credited again but never counted or announced', async () => {
    const saved = memoryFinishes();
    const before = serviceHarness(KEY_A, saved.store);
    before.finishAnswer = () => false;
    before.unfinished = [transaction('200')];
    before.service.open();
    await before.service.replay();
    await drain();
    assert.deepEqual(before.announced, [creditedText]);
    assert.deepEqual(saved.ids, ['200']);

    // The app restarts: StoreKit still lists the purchase whose finish failed.
    const after = serviceHarness(KEY_A, saved.store);
    after.unfinished = [transaction('200')];
    after.service.open();
    await after.service.replay();
    assert.deepEqual(after.finished, ['200']);
    assert.equal(after.service.state.getState().creditedCount, 0);
    assert.deepEqual(after.announced, []);
  });

  it('loads the reported ids before the first replay reports anything', async () => {
    const gate = deferred<string[]>();
    const store: ReportedFinishesStore = { load: () => gate.promise, save: async () => {} };
    const h = serviceHarness(KEY_A, store);
    h.unfinished = [transaction('201')];
    h.service.open();
    const replayed = h.service.replay();
    await drain();
    assert.deepEqual(h.exchanges, [], 'nothing is sent before the ids are known');
    gate.resolve(['201']);
    await replayed;
    assert.deepEqual(h.finished, ['201']);
    assert.deepEqual(h.announced, []);
  });

  it('a store that cannot load or save never blocks a credit', async () => {
    const broken: ReportedFinishesStore = {
      load: async () => {
        throw new Error('database is locked');
      },
      save: async () => {
        throw new Error('disk full');
      },
    };
    const h = serviceHarness(KEY_A, broken);
    h.unfinished = [transaction('202')];
    h.service.open();
    await h.service.replay();
    await drain();
    assert.deepEqual(h.finished, ['202']);
    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.deepEqual(h.announced, [creditedText]);
  });

  it('keeps only the newest ids, oldest first, and reads back only strings', async () => {
    const tooMany = Array.from({ length: REPORTED_FINISHES_KEPT + 3 }, (_, i) => `old-${i}`);
    const memory = memoryFinishes();
    memory.store.load = async () => [...tooMany, 7, '', null] as unknown as string[];
    const finishes = createReportedFinishes(memory.store);
    await finishes.ready();
    assert.equal(finishes.has('old-0'), false, 'trimmed on load');
    assert.equal(finishes.has(`old-${REPORTED_FINISHES_KEPT + 2}`), true);

    finishes.add('new-1');
    finishes.add('new-2');
    await drain();
    assert.equal(memory.ids.length, REPORTED_FINISHES_KEPT);
    assert.deepEqual(memory.ids.slice(-2), ['new-1', 'new-2']);
    assert.equal(memory.ids[0], 'old-5');
    assert.equal(finishes.has('old-4'), false);
  });

  it('an id added before the load ends is kept with the loaded ones', async () => {
    const gate = deferred<string[]>();
    const memory = memoryFinishes();
    memory.store.load = () => gate.promise;
    const finishes = createReportedFinishes(memory.store);
    finishes.add('early');
    gate.resolve(['saved-1']);
    await finishes.ready();
    await drain();
    assert.deepEqual(memory.ids, ['saved-1', 'early']);
  });

  it('awaits onCredited (SQLite top-up log) before incrementing creditedCount', async () => {
    const h = serviceHarness(KEY_A);
    const dbGate = deferred();
    let topupCommitted = false;
    let sawCommittedOnIncrement = false;

    h.onCredited = async () => {
      await dbGate.promise;
      topupCommitted = true;
    };
    h.service.state.subscribe((next, prev) => {
      if (next.creditedCount > prev.creditedCount) {
        sawCommittedOnIncrement = topupCommitted;
      }
    });

    h.purchaseResult = transaction('210', SMALL);
    h.service.open();
    const bought = h.service.purchase(SMALL);
    await drain();

    assert.equal(h.finished.includes('210'), true);
    assert.equal(h.service.state.getState().creditedCount, 0, 'creditedCount waits for onCredited');
    assert.notEqual(h.service.state.getState().busy, null, 'purchase stays busy until onCredited finishes');

    dbGate.resolve();
    await bought;
    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.equal(h.service.state.getState().busy, null);
    assert.equal(sawCommittedOnIncrement, true, 'subscriber sees committed top-up row immediately');
    assert.deepEqual(h.announced, [creditedText]);
  });

  it('a failing onCredited still increments creditedCount and announces success', async () => {
    const h = serviceHarness(KEY_A);
    h.onCredited = async () => {
      throw new Error('SQLite write failed');
    };
    h.unfinished = [transaction('211')];
    h.service.open();
    await h.service.replay();

    assert.equal(h.service.state.getState().creditedCount, 1);
    assert.deepEqual(h.announced, [creditedText]);
  });
});

describe('Google Play Billing: copy, labels, policy gating, and service flow', () => {
  it('storeCopyFor and storeLabelsFor return crisp Google Play copy with zero Apple/App Store mentions', () => {
    const gpCopy = storeCopyFor('google_play');
    const gpLabels = storeLabelsFor('google_play');
    assert.equal(gpLabels.storeName, 'Google Play');
    assert.equal(gpLabels.payWithHeading, 'Pay with Google Play');
    assert.equal(gpLabels.unavailableText, 'Google Play purchases are not available right now.');
    assert.equal(
      gpLabels.privacyText,
      'Google Play purchases are private. Spruce never sees your name or card.'
    );
    assert.equal(
      gpLabels.keyChangeWaitText,
      'Wait until your Google Play purchase finishes, then try again.'
    );
    assert.equal(gpLabels.inProgressAlertTitle, 'Google Play Purchase in Progress');
    assert.equal(
      gpLabels.awaitingKeyText,
      'A Google Play purchase is waiting for its credits. Restore your Recovery Key to add them to it, or add them to a new key.'
    );
    assert.equal(
      gpCopy.unverified.text,
      "Google Play couldn't verify this purchase, so no credits were added."
    );
    assert.equal(
      noticeForPurchaseStatus('unverified', 'google_play')?.text,
      "Google Play couldn't verify this purchase, so no credits were added."
    );

    const allGpStrings = [
      ...Object.values(gpCopy).map((n) => n.text),
      ...Object.values(gpLabels),
    ];
    for (const text of allGpStrings) {
      assert.doesNotMatch(text, /apple|app store/i, `unexpected Apple copy in Google Play text: ${text}`);
      assert.doesNotMatch(text, /[$€£¥]|\d/, `unexpected currency/digits in Google Play text: ${text}`);
    }

    const iosCopy = storeCopyFor('app_store');
    const iosLabels = storeLabelsFor('app_store');
    assert.equal(iosCopy, APP_STORE_COPY);
    assert.equal(iosLabels.storeName, 'App Store');
    assert.equal(iosLabels.payWithHeading, 'Pay with the App Store');
    assert.equal(iosLabels.inProgressAlertTitle, 'App Store Purchase in Progress');
    for (const text of [...Object.values(iosCopy).map((n) => n.text), ...Object.values(iosLabels)]) {
      assert.doesNotMatch(text, /google play/i, `unexpected Google Play copy in iOS text: ${text}`);
    }
  });

  it('runs the full Google Play purchase -> server credit -> consume -> replay -> refund -> claimed-elsewhere lifecycle', async () => {
    const provider: StoreProvider = 'google_play';
    let walletKey: string | undefined = KEY_A;
    let unfinished: AppStoreTransaction[] = [];
    const listenerRef: { current: ((tx: AppStoreTransaction) => void) | null } = { current: null };
    let nextPurchaseResult: AppStorePurchaseResult = { status: 'cancelled' };
    const seenRequests: { url: string; init?: unknown }[] = [];
    // The production `/topup/iap` answer: the pack's own credit (`amountMicros`) on top of an
    // earlier $1 balance, so the credited amount and the balance differ (1.0.3 review: Astra F15).
    let serverResponder: () => { status: number; body: unknown } = () => ({
      status: 200,
      body: {
        credited: true,
        amountUsd: 5,
        amountMicros: 5_000_000,
        balanceMicros: 6_000_000,
        balanceUsd: 6,
      },
    });
    const applied: { key: string; micros: number }[] = [];
    const consumed: string[] = [];
    const creditedLog: { id: string; creditedMicros?: number }[] = [];
    const announced: string[] = [];

    const playKit: AppStoreKit = {
      isStoreKitAvailable: () => true,
      loadProducts: async () => [
        product(LARGE, 24.99, 'Large Credit Pack'),
        product(SMALL, 4.99, 'Small Credit Pack'),
        product(MEDIUM, 9.99, 'Medium Credit Pack'),
      ],
      purchase: async () => nextPurchaseResult,
      finishTransaction: async (txId) => {
        consumed.push(txId);
        unfinished = unfinished.filter((t) => t.transactionId !== txId);
        return true;
      },
      unfinishedTransactions: async () => [...unfinished],
      addTransactionUpdateListener: (listener) => {
        listenerRef.current = listener;
        return null;
      },
    };

    const service = createAppStoreService({
      enabled: true,
      provider,
      storeKit: playKit,
      wallet: {
        ready: async () => {},
        ensureWalletKey: async () => {
          if (!walletKey) walletKey = KEY_NEW;
          return walletKey;
        },
        activeWalletKey: () => walletKey,
        applyBalance: async (creditKey, balance) => {
          applied.push({ key: creditKey, micros: balance.balanceMicros });
        },
      },
      exchange: (creditKey, tx) => {
        const answer = serverResponder();
        return exchangeIapTopupApi({
          creditKey,
          platform: 'android',
          productId: tx.productId,
          receipt: tx.jws,
          amountUsd: nominalCreditUsd(tx.productId),
          apiBaseUrl: 'https://notes.example.test/api/notes',
          fetchImpl: fetchAnswering(answer.status, answer.body, seenRequests),
        });
      },
      announce: (text) => announced.push(text),
      finishedIds: memoryFinishes().store,
      onCredited: (tx, balance) => {
        creditedLog.push({ id: tx.transactionId, creditedMicros: balance?.creditedMicros });
      },
    });

    assert.equal(service.provider, 'google_play');
    assert.equal(serviceHarness(KEY_A).service.provider, 'app_store');

    service.start();
    const close = service.open();
    await drain();

    assert.equal(service.state.getState().catalog, 'ready');
    assert.deepEqual(
      service.state.getState().products.map((p) => p.id),
      [SMALL, MEDIUM, LARGE]
    );

    // 1. Unverified purchase uses Google Play copy (never mentions Apple)
    nextPurchaseResult = { status: 'unverified' };
    await service.purchase(SMALL);
    assert.equal(
      service.state.getState().notice?.text,
      "Google Play couldn't verify this purchase, so no credits were added."
    );

    // 2. Successful purchase -> android server verification -> consume -> log
    const gpaTx: AppStoreTransaction = {
      transactionId: 'GPA.3311-2233-4455-66778',
      productId: SMALL,
      jws: 'gp-purchase-token-small-1',
    };
    nextPurchaseResult = { status: 'purchased', ...gpaTx };
    await service.purchase(SMALL);

    assert.equal(seenRequests.length, 1);
    const body = JSON.parse((seenRequests[0].init as { body: string }).body);
    assert.deepEqual(body, {
      platform: 'android',
      productId: SMALL,
      receipt: 'gp-purchase-token-small-1',
      amountUsd: 5,
    });
    assert.deepEqual(applied, [{ key: KEY_A, micros: 6_000_000 }]);
    assert.deepEqual(consumed, ['GPA.3311-2233-4455-66778']);
    assert.deepEqual(creditedLog, [{ id: 'GPA.3311-2233-4455-66778', creditedMicros: 5_000_000 }]);
    assert.equal(service.state.getState().creditedCount, 1);
    assert.equal(service.state.getState().notice?.text, 'Credits added.');

    // 3. Transient 503 keeps purchase unconsumed; replay after recovery credits & consumes
    const retryTx: AppStoreTransaction = {
      transactionId: 'GPA.3311-2233-4455-99999',
      productId: MEDIUM,
      jws: 'gp-purchase-token-medium-2',
    };
    unfinished = [retryTx];
    serverResponder = () => ({ status: 503, body: { error: 'IAP_VERIFIER_UNAVAILABLE' } });
    await service.replay();
    assert.equal(consumed.includes(retryTx.transactionId), false);
    assert.equal(service.state.getState().creditedCount, 1);
    assert.equal(
      service.state.getState().notice?.text,
      'Your purchase went through. Your credits will appear soon.'
    );

    serverResponder = () => ({
      status: 200,
      body: { credited: true, balanceMicros: 15_000_000, balanceUsd: 15 },
    });
    await service.replay();
    assert.equal(consumed.includes(retryTx.transactionId), true);
    assert.equal(service.state.getState().creditedCount, 2);

    // 4. Delayed pending approval delivered via listener
    const delayedTx: AppStoreTransaction = {
      transactionId: 'gp_deadbeef0123456789abcdef01234567',
      productId: LARGE,
      jws: 'gp-purchase-token-large-3',
    };
    unfinished = [delayedTx];
    listenerRef.current?.(delayedTx);
    await drain();
    assert.equal(consumed.includes(delayedTx.transactionId), true);
    assert.equal(service.state.getState().creditedCount, 3);

    // 5. Refund (409 TOPUP_REFUNDED) consumes without crediting
    const refundedTx: AppStoreTransaction = {
      transactionId: 'GPA.3311-0000-0000-00001',
      productId: SMALL,
      jws: 'gp-purchase-token-refunded',
    };
    unfinished = [refundedTx];
    serverResponder = () => ({ status: 409, body: { error: 'TOPUP_REFUNDED' } });
    await service.replay();
    assert.equal(consumed.includes(refundedTx.transactionId), true);
    assert.equal(service.state.getState().creditedCount, 3);
    assert.equal(
      service.state.getState().notice?.text,
      'This purchase was refunded, so no credits were added.'
    );

    // 6. Claimed elsewhere (409 TOPUP_ALREADY_CLAIMED) consumes without crediting
    const claimedTx: AppStoreTransaction = {
      transactionId: 'GPA.3311-0000-0000-00002',
      productId: SMALL,
      jws: 'gp-purchase-token-claimed',
    };
    unfinished = [claimedTx];
    serverResponder = () => ({ status: 409, body: { error: 'TOPUP_ALREADY_CLAIMED' } });
    await service.replay();
    assert.equal(consumed.includes(claimedTx.transactionId), true);
    assert.equal(service.state.getState().creditedCount, 3);
    assert.equal(
      service.state.getState().notice?.text,
      'This purchase was already added to another Recovery Key. Restore that key to use these credits.'
    );

    // 7. Permanent rejection (400 IAP_VERIFICATION_FAILED) consumes and shows Google Play unverified notice
    const rejectedTx: AppStoreTransaction = {
      transactionId: 'GPA.3311-0000-0000-00003',
      productId: SMALL,
      jws: 'gp-purchase-token-expired-test',
    };
    unfinished = [rejectedTx];
    serverResponder = () => ({ status: 400, body: { error: 'IAP_VERIFICATION_FAILED' } });
    await service.replay();
    assert.equal(consumed.includes(rejectedTx.transactionId), true);
    assert.equal(service.state.getState().creditedCount, 3);
    assert.equal(
      service.state.getState().notice?.text,
      "Google Play couldn't verify this purchase, so no credits were added."
    );

    // 8. A pack the server does not sell yet (400 IAP_UNKNOWN_PRODUCT) is never consumed
    //    (1.0.3 review: Astra F1).
    const unsoldTx: AppStoreTransaction = {
      transactionId: 'GPA.3311-0000-0000-00004',
      productId: SMALL,
      jws: 'gp-purchase-token-unsold-pack',
    };
    unfinished = [unsoldTx];
    serverResponder = () => ({ status: 400, body: { error: 'IAP_UNKNOWN_PRODUCT' } });
    await service.replay();
    assert.equal(consumed.includes(unsoldTx.transactionId), false);
    assert.equal(service.state.getState().creditedCount, 3);
    assert.equal(
      service.state.getState().notice?.text,
      storeCopyFor('google_play').notCreditedYet.text
    );

    for (const msg of announced) {
      assert.doesNotMatch(msg, /apple|app store/i);
    }

    close();
  });

  it('disabled Google Play service (e.g. de-Googled GrapheneOS sideload) is a complete no-op', async () => {
    let calls = 0;
    const service = createAppStoreService({
      enabled: false,
      provider: 'google_play',
      storeKit: {
        isStoreKitAvailable: () => {
          calls += 1;
          return false;
        },
        loadProducts: async () => {
          calls += 1;
          return [];
        },
        purchase: async () => {
          calls += 1;
          return { status: 'cancelled' };
        },
        finishTransaction: async () => {
          calls += 1;
          return false;
        },
        unfinishedTransactions: async () => {
          calls += 1;
          return [];
        },
        addTransactionUpdateListener: () => {
          calls += 1;
          return null;
        },
      },
      wallet: {
        ready: async () => {},
        ensureWalletKey: async () => KEY_A,
        activeWalletKey: () => KEY_A,
        applyBalance: async () => {},
      },
      exchange: async () => ({ balanceMicros: 0 }),
      announce: () => {},
      finishedIds: memoryFinishes().store,
    });

    assert.equal(service.enabled, false);
    assert.equal(service.provider, 'google_play');
    service.start();
    const close = service.open();
    await service.purchase(SMALL);
    await service.replay();
    service.onKeyChanged();
    close();
    assert.equal(calls, 0);
  });

  it('offers only the Spruce packs, never another product, and finishes an unfinished purchase', async () => {
    const h = serviceHarness(KEY_A);
    h.loadProducts = async () => [
      product('com.spruceapp.player.credits.v2.small', 4.99, 'Never Created'),
      product(SMALL, 4.99, 'Small Credit Pack'),
      product(MEDIUM, 9.99, 'Medium Credit Pack'),
      product(LARGE, 24.99, 'Large Credit Pack'),
    ];
    h.unfinished = [
      {
        transactionId: 'unfinished-tx-1',
        productId: SMALL,
        jws: 'unfinished-jws',
      },
    ];

    const close = h.service.open();
    await drain();

    assert.deepEqual(
      h.service.state.getState().products.map((p) => p.id),
      [SMALL, MEDIUM, LARGE]
    );
    assert.deepEqual(h.exchanges, [{ key: KEY_A, id: 'unfinished-tx-1' }]);
    assert.deepEqual(h.finished, ['unfinished-tx-1']);
    assert.equal(h.service.state.getState().creditedCount, 1);
    close();
  });
});

describe('store modules: a failed query is never an empty list (build 14: Astra F2)', () => {
  const MODULES = [
    { file: 'spruce-play-billing', platform: 'android' },
    { file: 'spruce-storekit', platform: 'ios' },
  ];

  /** The real JS side of a store module over `native`; null when the app has no such module. */
  function loadStoreModule(file: string, platform: string, native: object | null): AppStoreKit {
    const source = fs.readFileSync(path.join(process.cwd(), 'modules', file, 'index.ts'), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const mocks: Record<string, unknown> = {
      'react-native': { Platform: { OS: platform } },
      'expo-modules-core': { requireOptionalNativeModule: () => native },
    };
    const exported = {};
    new Function('exports', 'require', outputText)(exported, (name: string) => mocks[name]);
    return exported as AppStoreKit;
  }

  for (const { file, platform } of MODULES) {
    it(`${file} rejects when the store fails, and lists nothing without the native module`, async () => {
      const failing = loadStoreModule(file, platform, {
        unfinishedTransactions: () => Promise.reject(new Error('ERR_QUERY_PURCHASES')),
      });
      await assert.rejects(failing.unfinishedTransactions(), /ERR_QUERY_PURCHASES/);
      const garbled = loadStoreModule(file, platform, { unfinishedTransactions: async () => null });
      await assert.rejects(garbled.unfinishedTransactions());
      const raw = { transactionId: 't1', productId: SMALL, jws: 'j1' };
      const working = loadStoreModule(file, platform, { unfinishedTransactions: async () => [raw, {}] });
      assert.deepEqual(await working.unfinishedTransactions(), [raw]);
      assert.deepEqual(await loadStoreModule(file, platform, null).unfinishedTransactions(), []);
    });
  }

  it('the Play module names the two answers that mean no billing at all (review round 1: Neon F3)', () => {
    const kotlin = fs.readFileSync(
      path.join(
        process.cwd(),
        'modules/spruce-play-billing/android/src/main/java/com/spruceapp/playbilling/SprucePlayBillingModule.kt'
      ),
      'utf8'
    );
    assert.match(kotlin, /BILLING_UNAVAILABLE,\s+BillingClient\.BillingResponseCode\.FEATURE_NOT_SUPPORTED -> BILLING_UNAVAILABLE_CODE/);
    assert.match(kotlin, /BILLING_UNAVAILABLE_CODE = "ERR_BILLING_UNAVAILABLE"/);
    for (const code of ['ERR_BILLING_CONNECT', 'ERR_QUERY_PURCHASES']) {
      assert.ok(kotlin.includes(`billingErrorCode("${code}"`), code);
    }
  });
});

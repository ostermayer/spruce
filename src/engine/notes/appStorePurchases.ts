/**
 * App Store credit packs (iOS, Apple guideline 3.1.1). Pure rules, tested in Node.
 *
 * A pack is a StoreKit consumable. The notes server verifies Apple's signed transaction and
 * credits the same anonymous wallet Lightning top-ups use. A transaction is finished only once
 * the server has credited it (or another wallet already has, or Apple refunded it), so a paid
 * purchase that is not credited yet stays unfinished and StoreKit hands it back later.
 */
import { DEFAULT_NOTES_PRICING, isRefundedTopupError, NotesApiError } from './notesModel';

export const APP_STORE_CREDIT_PRODUCT_IDS = [
  'com.spruceapp.player.credits.small',
  'com.spruceapp.player.credits.medium',
  'com.spruceapp.player.credits.large',
] as const;

/**
 * Credit per pack in USD, as the server maps the product ids. The app sends it only because
 * `exchangeIapTopupApi` takes an amount (the server ignores it) and turns it into hours of
 * notes for the pack card. Never shown as money: App Review guideline 1.1.6.
 */
const NOMINAL_CREDIT_USD: Readonly<Record<string, number>> = {
  'com.spruceapp.player.credits.small': 5,
  'com.spruceapp.player.credits.medium': 10,
  'com.spruceapp.player.credits.large': 25,
};

/**
 * The conflicts `/topup/iap` returns: `TOPUP_REFUNDED` (Apple refunded the purchase) or
 * `TOPUP_ALREADY_CLAIMED` (another wallet holds it). Neither will ever credit this wallet.
 */
const CONFLICT_STATUS = 409;

export interface AppStoreProduct {
  id: string;
  displayName: string;
  description: string;
  displayPrice: string;
  price: number;
}

export interface AppStoreTransaction {
  transactionId: string;
  productId: string;
  jws: string;
}

/** What the App Store sheet returned. Only `purchased` carries a verified transaction. */
export type AppStorePurchaseResult =
  | ({ status: 'purchased' } & AppStoreTransaction)
  | { status: 'cancelled' }
  | { status: 'pending' }
  | { status: 'unverified' };

export type AppStoreCreditOutcome =
  /** The server credited this wallet (or had already): finish. */
  | { action: 'finish'; result: 'credited' }
  /** Credited, but the device switched to another Recovery Key meanwhile: finish. */
  | { action: 'finish'; result: 'credited_other_key' }
  /** Another Recovery Key already holds this purchase: finish, crediting nothing here. */
  | { action: 'finish'; result: 'claimed_elsewhere' }
  /** Apple refunded this purchase: finish, crediting nothing. */
  | { action: 'finish'; result: 'refunded' }
  /** Not credited yet (offline, server error, not configured): keep, StoreKit replays it. */
  | { action: 'keep'; result: 'retry_later' }
  /** The device has no Recovery Key: keep, until the user restores one or adds a new one. */
  | { action: 'keep'; result: 'needs_key' };

export type AppStoreNoticeTone = 'success' | 'info' | 'warning';

export interface AppStoreNotice {
  tone: AppStoreNoticeTone;
  text: string;
}

export const APP_STORE_COPY = {
  credited: { tone: 'success', text: 'Credits added.' },
  creditedOtherKey: {
    tone: 'warning',
    text: 'These credits went to your previous Recovery Key. Restore that key to use them.',
  },
  claimedElsewhere: {
    tone: 'warning',
    text: 'This purchase was already added to another Recovery Key. Restore that key to use these credits.',
  },
  refunded: { tone: 'warning', text: 'This purchase was refunded, so no credits were added.' },
  retryLater: { tone: 'info', text: 'Your purchase went through. Your credits will appear soon.' },
  pending: {
    tone: 'info',
    text: 'Waiting for approval. Credits arrive when the purchase is approved.',
  },
  unverified: {
    tone: 'warning',
    text: "Apple couldn't verify this purchase, so no credits were added.",
  },
  failed: { tone: 'warning', text: "The purchase didn't go through. Please try again." },
  offline: {
    tone: 'warning',
    text: "Couldn't connect right now. Check your connection and try again.",
  },
} as const satisfies Record<string, AppStoreNotice>;

export const APP_STORE_UNAVAILABLE_TEXT = 'App Store purchases are not available right now.';
export const APP_STORE_PRIVACY_TEXT =
  'App Store purchases are private. Spruce never sees your name or card.';
export const APP_STORE_KEY_CHANGE_WAIT_TEXT =
  'Wait until your App Store purchase finishes, then try again.';
export const APP_STORE_AWAITING_KEY_TEXT =
  'An App Store purchase is waiting for its credits. Restore your Recovery Key to add them to it, or add them to a new key.';
export const APP_STORE_NEW_KEY_ACTION = 'Add to a New Key';

export function isAppStoreCreditProduct(productId: string): boolean {
  return Object.prototype.hasOwnProperty.call(NOMINAL_CREDIT_USD, productId);
}

export function nominalCreditUsd(productId: string): number {
  return isAppStoreCreditProduct(productId) ? NOMINAL_CREDIT_USD[productId] : 0;
}

/**
 * What a pack buys, the way the Lightning packs estimate it: "About 178 hours of notes".
 * Hours only, never money (guideline 1.1.6). Null for a product Spruce does not sell.
 */
export function appStorePackEstimate(productId: string, perHourUsd: number): string | null {
  const creditUsd = nominalCreditUsd(productId);
  if (creditUsd <= 0) return null;
  const rate = perHourUsd > 0 ? perHourUsd : DEFAULT_NOTES_PRICING.estPerHourAudioUsd;
  const hours = Math.max(1, Math.floor(creditUsd / rate));
  return `About ${hours} ${hours === 1 ? 'hour' : 'hours'} of notes`;
}

/** Spruce's packs only, once each, cheapest first; equal prices keep the catalog order. */
export function orderAppStoreProducts(products: readonly AppStoreProduct[]): AppStoreProduct[] {
  const catalogRank = (id: string) =>
    (APP_STORE_CREDIT_PRODUCT_IDS as readonly string[]).indexOf(id);
  const unique = new Map<string, AppStoreProduct>();
  for (const product of products) {
    if (isAppStoreCreditProduct(product.id) && !unique.has(product.id)) {
      unique.set(product.id, product);
    }
  }
  return [...unique.values()].sort(
    (a, b) => a.price - b.price || catalogRank(a.id) - catalogRank(b.id)
  );
}

/**
 * What a failed credit call means for the transaction. Only a 409 lets it finish: refunded,
 * else claimed by another key (the only other conflict the server sends).
 */
export function outcomeForCreditError(err: unknown): AppStoreCreditOutcome {
  if (isRefundedTopupError(err)) return { action: 'finish', result: 'refunded' };
  if (err instanceof NotesApiError && err.statusCode === CONFLICT_STATUS) {
    return { action: 'finish', result: 'claimed_elsewhere' };
  }
  return { action: 'keep', result: 'retry_later' };
}

/** The message for a credit attempt. None while the purchase waits for a Recovery Key. */
export function noticeForCreditOutcome(outcome: AppStoreCreditOutcome): AppStoreNotice | null {
  if (outcome.result === 'needs_key') return null;
  if (outcome.result === 'credited') return APP_STORE_COPY.credited;
  if (outcome.result === 'credited_other_key') return APP_STORE_COPY.creditedOtherKey;
  if (outcome.result === 'claimed_elsewhere') return APP_STORE_COPY.claimedElsewhere;
  if (outcome.result === 'refunded') return APP_STORE_COPY.refunded;
  return APP_STORE_COPY.retryLater;
}

/** The message for a purchase sheet that did not produce a verified transaction. */
export function noticeForPurchaseStatus(
  status: 'cancelled' | 'pending' | 'unverified' | 'failed'
): AppStoreNotice | null {
  if (status === 'pending') return APP_STORE_COPY.pending;
  if (status === 'unverified') return APP_STORE_COPY.unverified;
  if (status === 'failed') return APP_STORE_COPY.failed;
  return null;
}

export interface CreditedBalance {
  balanceMicros: number;
  balanceUsd?: number;
}

export interface AppStoreCreditorDeps {
  /** The key on this device. A credit never creates one: only a purchase the user starts may. */
  activeWalletKey(): string | null | undefined;
  /** `POST /topup/iap`. Throws `NotesApiError` on a non-2xx answer or network failure. */
  exchange(creditKey: string, transaction: AppStoreTransaction): Promise<CreditedBalance>;
  applyBalance(creditKey: string, balance: CreditedBalance): Promise<unknown>;
  finish(transactionId: string): Promise<boolean>;
  /**
   * Hears each attempt's outcome once, after the finish and before the chain moves on, so no
   * key change comes between the credit and its message. Overlapping deliveries share it.
   */
  report?(transaction: AppStoreTransaction, outcome: AppStoreCreditOutcome): unknown;
}

export interface AppStoreCreditor {
  credit(transaction: AppStoreTransaction): Promise<AppStoreCreditOutcome>;
  /** True while any transaction is being credited. */
  isCrediting(): boolean;
  /** Runs `task` after every credit in progress, and holds new credits until it ends. */
  runExclusive<T>(task: () => Promise<T>): Promise<T>;
}

const KEEP_FOR_RETRY: AppStoreCreditOutcome = { action: 'keep', result: 'retry_later' };
const KEEP_FOR_KEY: AppStoreCreditOutcome = { action: 'keep', result: 'needs_key' };
const CREDITED_OTHER_KEY: AppStoreCreditOutcome = {
  action: 'finish',
  result: 'credited_other_key',
};

/**
 * Credits transactions, one attempt at a time per transaction id. A finished transaction's
 * outcome is kept, so a second delivery (purchase result, `Transaction.updates` and the replay
 * of unfinished ones can overlap) never posts it again. A kept one, or one whose finish failed,
 * is tried again on its next delivery (the server answers the same wallet idempotently).
 *
 * Every credit (exchange, apply, finish and report), and every wallet change passed to
 * `runExclusive`, runs on one chain: a slow answer never saves an older balance over a newer
 * one, and the Recovery Key cannot change between sending a transaction and reporting it.
 */
export function createAppStoreCreditor(deps: AppStoreCreditorDeps): AppStoreCreditor {
  const attempts = new Map<string, Promise<AppStoreCreditOutcome>>();
  const crediting = new Set<string>();
  let tail: Promise<unknown> = Promise.resolve();

  function runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task);
    tail = run.catch(() => undefined);
    return run;
  }

  /** The outcome, and whether StoreKit now considers the transaction finished. */
  const creditOnce = (transaction: AppStoreTransaction) =>
    runExclusive(async () => {
      const creditKey = deps.activeWalletKey();
      let outcome = await exchangeAndApply(deps, creditKey, transaction);
      const settled =
        outcome.action === 'finish' &&
        (await deps.finish(transaction.transactionId).catch(() => false));
      // The wallet loading at launch changes the key off this chain: report what holds now.
      if (outcome.result === 'credited' && deps.activeWalletKey() !== creditKey) {
        outcome = CREDITED_OTHER_KEY;
      }
      try {
        await deps.report?.(transaction, outcome);
      } catch {
        // A failing listener must not undo a finished credit.
      }
      return { outcome, settled };
    });

  function credit(transaction: AppStoreTransaction): Promise<AppStoreCreditOutcome> {
    const id = transaction.transactionId;
    const existing = attempts.get(id);
    if (existing) return existing;
    crediting.add(id);
    const attempt = creditOnce(transaction)
      .catch(() => ({ outcome: KEEP_FOR_RETRY, settled: false }))
      .then(({ outcome, settled }) => {
        crediting.delete(id);
        if (!settled) attempts.delete(id);
        return outcome;
      });
    attempts.set(id, attempt);
    return attempt;
  }

  return { credit, isCrediting: () => crediting.size > 0, runExclusive };
}

async function exchangeAndApply(
  deps: AppStoreCreditorDeps,
  creditKey: string | null | undefined,
  transaction: AppStoreTransaction
): Promise<AppStoreCreditOutcome> {
  if (!creditKey) return KEEP_FOR_KEY;
  let balance: CreditedBalance;
  try {
    balance = await deps.exchange(creditKey, transaction);
  } catch (err) {
    return outcomeForCreditError(err);
  }
  // The server credited `creditKey`. Show its balance only while that key is still active.
  if (deps.activeWalletKey() !== creditKey) return CREDITED_OTHER_KEY;
  // A failed local save must not keep a credited purchase unfinished.
  await deps.applyBalance(creditKey, balance).catch(() => {});
  return { action: 'finish', result: 'credited' };
}

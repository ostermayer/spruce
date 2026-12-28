/**
 * In-app store credit packs (Apple App Store on iOS, Google Play Billing on Android).
 * Pure rules, tested in Node.
 *
 * A pack is a store consumable. The notes server verifies the store receipt/token and
 * credits the same anonymous wallet Lightning top-ups use. A transaction is finished/consumed
 * only once the server has credited it (or another wallet already has, or the store refunded it),
 * so a paid purchase that is not credited yet stays unfinished and the store replays it later.
 */
import { DEFAULT_NOTES_PRICING, isRefundedTopupError, NotesApiError } from './notesModel';

/**
 * Store credit packs offered for new purchases. Each credits its face value ($5 / $10 / $25),
 * as on the live 1.0.0–1.0.2 apps, which show those amounts (ADR-045).
 */
export const APP_STORE_CREDIT_PRODUCT_IDS = [
  'com.spruceapp.player.credits.small',
  'com.spruceapp.player.credits.medium',
  'com.spruceapp.player.credits.large',
] as const;

const OFFERED_PRODUCT_IDS: ReadonlySet<string> = new Set(APP_STORE_CREDIT_PRODUCT_IDS);

/**
 * Credit per pack in USD, matching the server's `APPLE_IAP_PRODUCTS` and
 * `GOOGLE_PLAY_IAP_PRODUCTS` maps.
 */
const NOMINAL_CREDIT_USD: Readonly<Record<string, number>> = {
  'com.spruceapp.player.credits.small': 5,
  'com.spruceapp.player.credits.medium': 10,
  'com.spruceapp.player.credits.large': 25,
};

/**
 * Permanent rejections from `/topup/iap`:
 * - 409: `TOPUP_REFUNDED` (store refunded/canceled) or `TOPUP_ALREADY_CLAIMED` (another key holds it).
 * - 400 `IAP_VERIFICATION_FAILED`: the receipt can never be credited (invalid, a refused test or
 *   sandbox purchase). Finishing it frees the store's queue and, on Google Play, the pack.
 * None of these will ever credit this wallet, so the transaction is finished/consumed.
 *
 * 400 `IAP_UNKNOWN_PRODUCT` is not one: a trusted purchase of a pack the server does not sell
 * yet. It stays unfinished, so the store delivers it again until a server credits it.
 */
const CONFLICT_STATUS = 409;
const BAD_REQUEST_STATUS = 400;
const IAP_VERIFICATION_FAILED_CODE = 'IAP_VERIFICATION_FAILED';
const IAP_UNKNOWN_PRODUCT_CODE = 'IAP_UNKNOWN_PRODUCT';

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
  /** The store refunded or canceled this purchase: finish, crediting nothing. */
  | { action: 'finish'; result: 'refunded' }
  /** The server permanently rejected the receipt (`400 IAP_VERIFICATION_FAILED`): finish. */
  | { action: 'finish'; result: 'rejected' }
  /** The server does not sell this pack yet (`400 IAP_UNKNOWN_PRODUCT`): keep, never finish. */
  | { action: 'keep'; result: 'unknown_product' }
  /** Not credited yet (offline, server error, not configured): keep, store replays it. */
  | { action: 'keep'; result: 'retry_later' }
  /** The device has no Recovery Key: keep, until the user restores one or adds a new one. */
  | { action: 'keep'; result: 'needs_key' };

export type StoreProvider = 'app_store' | 'google_play';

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
  notCreditedYet: {
    tone: 'warning',
    text: "Spruce couldn't add credits for this purchase yet. Your purchase is saved, and Spruce will try again later.",
  },
  offline: {
    tone: 'warning',
    text: "Couldn't connect right now. Check your connection and try again.",
  },
  walletUnread: {
    tone: 'warning',
    text: "Spruce couldn't read the Recovery Key saved on this device, so nothing was changed. Please try again. If this keeps happening, restart your device.",
  },
  storeUnreachable: {
    tone: 'warning',
    text: "The App Store didn't answer, so Spruce can't tell whether a purchase is waiting for its credits. Check that you're signed in to the App Store, then try again. If you have a Recovery Key, you can restore it below instead.",
  },
} as const satisfies Record<string, AppStoreNotice>;

export type StoreCopy = { readonly [K in keyof typeof APP_STORE_COPY]: AppStoreNotice };

const GOOGLE_PLAY_COPY: StoreCopy = Object.freeze({
  ...APP_STORE_COPY,
  unverified: {
    tone: 'warning',
    text: "Google Play couldn't verify this purchase, so no credits were added.",
  },
  storeUnreachable: {
    tone: 'warning',
    text: "Google Play didn't answer, so Spruce can't tell whether a purchase is waiting for its credits. Check that you're signed in to Google Play, then try again. If you have a Recovery Key, you can restore it below instead.",
  },
});

export const APP_STORE_UNAVAILABLE_TEXT = 'App Store purchases are not available right now.';
export const APP_STORE_PRIVACY_TEXT =
  'App Store purchases are private. Spruce never sees your name or card.';
export const APP_STORE_KEY_CHANGE_WAIT_TEXT =
  'Wait until your App Store purchase finishes, then try again.';
export const APP_STORE_AWAITING_KEY_TEXT =
  'An App Store purchase is waiting for its credits. Restore your Recovery Key to add them to it, or add them to a new key.';
export const APP_STORE_NEW_KEY_ACTION = 'Add to a New Key';

export interface StoreLabels {
  readonly storeName: string;
  readonly payWithHeading: string;
  readonly loadingPricesLabel: string;
  readonly purchaseSheetHint: string;
  readonly unavailableText: string;
  readonly privacyText: string;
  readonly keyChangeWaitText: string;
  readonly inProgressAlertTitle: string;
  readonly awaitingKeyTitle: string;
  readonly awaitingKeyText: string;
  readonly newKeyAction: string;
}

const APP_STORE_LABELS: StoreLabels = Object.freeze({
  storeName: 'App Store',
  payWithHeading: 'Pay with the App Store',
  loadingPricesLabel: 'Loading App Store prices',
  purchaseSheetHint: 'Opens the App Store purchase sheet.',
  unavailableText: APP_STORE_UNAVAILABLE_TEXT,
  privacyText: APP_STORE_PRIVACY_TEXT,
  keyChangeWaitText: APP_STORE_KEY_CHANGE_WAIT_TEXT,
  inProgressAlertTitle: 'App Store Purchase in Progress',
  awaitingKeyTitle: 'An App Store Purchase Comes First',
  awaitingKeyText: APP_STORE_AWAITING_KEY_TEXT,
  newKeyAction: APP_STORE_NEW_KEY_ACTION,
});

const GOOGLE_PLAY_LABELS: StoreLabels = Object.freeze({
  storeName: 'Google Play',
  payWithHeading: 'Pay with Google Play',
  loadingPricesLabel: 'Loading Google Play prices',
  purchaseSheetHint: 'Opens the Google Play purchase sheet.',
  unavailableText: 'Google Play purchases are not available right now.',
  privacyText: 'Google Play purchases are private. Spruce never sees your name or card.',
  keyChangeWaitText: 'Wait until your Google Play purchase finishes, then try again.',
  inProgressAlertTitle: 'Google Play Purchase in Progress',
  awaitingKeyTitle: 'A Google Play Purchase Comes First',
  awaitingKeyText:
    'A Google Play purchase is waiting for its credits. Restore your Recovery Key to add them to it, or add them to a new key.',
  newKeyAction: APP_STORE_NEW_KEY_ACTION,
});

export function storeCopyFor(provider: StoreProvider = 'app_store'): StoreCopy {
  return provider === 'google_play' ? GOOGLE_PLAY_COPY : APP_STORE_COPY;
}

export function storeLabelsFor(provider: StoreProvider = 'app_store'): StoreLabels {
  return provider === 'google_play' ? GOOGLE_PLAY_LABELS : APP_STORE_LABELS;
}

/** True for any Spruce credit pack, so a pending purchase still finishes. */
export function isAppStoreCreditProduct(productId: string): boolean {
  return Object.prototype.hasOwnProperty.call(NOMINAL_CREDIT_USD, productId);
}

/** True only for the packs shown on the Add Credits sheet. */
export function isOfferedAppStoreCreditProduct(productId: string): boolean {
  return OFFERED_PRODUCT_IDS.has(productId);
}

export function nominalCreditUsd(productId: string): number {
  return isAppStoreCreditProduct(productId) ? NOMINAL_CREDIT_USD[productId] : 0;
}

/**
 * The wallet credit a store pack adds ("US$5.00 credit"), shown beside the store's localized
 * price. Credits are US dollars; a bare "$" next to a price in another currency (Canadian,
 * Australian, Mexican dollars) would read as that currency.
 */
export function appStorePackCreditLabel(productId: string): string | null {
  const creditUsd = nominalCreditUsd(productId);
  if (creditUsd <= 0) return null;
  return `US$${creditUsd.toFixed(2)} credit`;
}

/**
 * What a pack buys, the way the Lightning packs estimate it: "About 43 hours of notes".
 * Hours only, never money (guideline 1.1.6). Null for a product Spruce does not sell.
 */
export function appStorePackEstimate(productId: string, perHourUsd: number): string | null {
  const creditUsd = nominalCreditUsd(productId);
  if (creditUsd <= 0) return null;
  const rate = perHourUsd > 0 ? perHourUsd : DEFAULT_NOTES_PRICING.estPerHourAudioUsd;
  const hours = Math.max(1, Math.floor(creditUsd / rate));
  return `About ${hours} ${hours === 1 ? 'hour' : 'hours'} of notes`;
}

/** Offered packs only, once each, cheapest first; equal prices keep catalog order. */
export function orderAppStoreProducts(products: readonly AppStoreProduct[]): AppStoreProduct[] {
  const catalogRank = (id: string) =>
    (APP_STORE_CREDIT_PRODUCT_IDS as readonly string[]).indexOf(id);
  const unique = new Map<string, AppStoreProduct>();
  for (const product of products) {
    if (isOfferedAppStoreCreditProduct(product.id) && !unique.has(product.id)) {
      unique.set(product.id, product);
    }
  }
  return [...unique.values()].sort(
    (a, b) => a.price - b.price || catalogRank(a.id) - catalogRank(b.id)
  );
}

/**
 * What a failed credit call means for the transaction.
 * Finishes only on permanent rejections:
 * - 409 `TOPUP_REFUNDED` -> `refunded`
 * - 409 (other conflict) -> `claimed_elsewhere`
 * - 400 `IAP_VERIFICATION_FAILED` -> `rejected`
 * Every other answer keeps the transaction so the store replays it later: 400
 * `IAP_UNKNOWN_PRODUCT` as `unknown_product` (not credited yet), and transient errors (503,
 * 5xx, 429, 501, network) as `retry_later`.
 */
export function outcomeForCreditError(err: unknown): AppStoreCreditOutcome {
  if (isRefundedTopupError(err)) return { action: 'finish', result: 'refunded' };
  if (!(err instanceof NotesApiError)) return { action: 'keep', result: 'retry_later' };
  if (err.statusCode === CONFLICT_STATUS) return { action: 'finish', result: 'claimed_elsewhere' };
  if (err.statusCode === BAD_REQUEST_STATUS && err.serverCode === IAP_VERIFICATION_FAILED_CODE) {
    return { action: 'finish', result: 'rejected' };
  }
  if (err.statusCode === BAD_REQUEST_STATUS && err.serverCode === IAP_UNKNOWN_PRODUCT_CODE) {
    return { action: 'keep', result: 'unknown_product' };
  }
  return { action: 'keep', result: 'retry_later' };
}

/** The message for a credit attempt. None while the purchase waits for a Recovery Key. */
export function noticeForCreditOutcome(
  outcome: AppStoreCreditOutcome,
  provider: StoreProvider = 'app_store'
): AppStoreNotice | null {
  const copy = storeCopyFor(provider);
  if (outcome.result === 'needs_key') return null;
  if (outcome.result === 'credited') return copy.credited;
  if (outcome.result === 'credited_other_key') return copy.creditedOtherKey;
  if (outcome.result === 'claimed_elsewhere') return copy.claimedElsewhere;
  if (outcome.result === 'refunded') return copy.refunded;
  if (outcome.result === 'rejected') return copy.unverified;
  if (outcome.result === 'unknown_product') return copy.notCreditedYet;
  return copy.retryLater;
}

/** The message for a purchase sheet that did not produce a verified transaction. */
export function noticeForPurchaseStatus(
  status: 'cancelled' | 'pending' | 'unverified' | 'failed',
  provider: StoreProvider = 'app_store'
): AppStoreNotice | null {
  const copy = storeCopyFor(provider);
  if (status === 'pending') return copy.pending;
  if (status === 'unverified') return copy.unverified;
  if (status === 'failed') return copy.failed;
  return null;
}

/** Why no Recovery Key may be made now: it would take a paid purchase's credits before a restore. */
export type NewKeyBlock = 'purchase_waiting' | 'store_unreachable';

/** What the store said when asked for its purchases; `unavailable`: it can never be asked here. */
export type StoreAnswer = 'answered' | 'no_answer' | 'unavailable';

/** The code of a store error on a device whose store billing cannot work at all. */
const STORE_UNAVAILABLE_CODE = 'ERR_BILLING_UNAVAILABLE';

export function storeAnswerForError(err: unknown): StoreAnswer {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return code === STORE_UNAVAILABLE_CODE ? 'unavailable' : 'no_answer';
}

/**
 * Whether a device with no Recovery Key may make one. Not while a paid purchase waits for a key,
 * nor while the store cannot say whether one does. A store that can never be asked here (none on
 * the device, or `unavailable`) does not block.
 */
export function newKeyBlock(check: {
  waitingPurchases: number;
  answer: StoreAnswer;
  storePresent: boolean;
}): NewKeyBlock | null {
  if (check.waitingPurchases > 0) return 'purchase_waiting';
  return check.storePresent && check.answer === 'no_answer' ? 'store_unreachable' : null;
}

/**
 * The wallet saved on this device could not be read. No key is made, restored or removed then: a
 * saved key, with its credits, would be lost.
 */
export class WalletUnreadError extends Error {
  constructor() {
    super(APP_STORE_COPY.walletUnread.text);
    this.name = 'WalletUnreadError';
  }
}

/** The message when a purchase could not get its Recovery Key. */
export function noticeForKeyError(err: unknown, provider: StoreProvider): AppStoreNotice {
  const copy = storeCopyFor(provider);
  return err instanceof WalletUnreadError ? copy.walletUnread : copy.offline;
}

export interface CreditedBalance {
  balanceMicros: number;
  /** The wallet change count when the server was asked: a later change makes this balance old. */
  askedAtSeq?: number;
  balanceUsd?: number;
  creditedMicros?: number;
  amountMicros?: number;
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
  report?(
    transaction: AppStoreTransaction,
    outcome: AppStoreCreditOutcome,
    balance?: CreditedBalance
  ): unknown;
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

  /** The outcome, and whether the store now considers the transaction finished. */
  const creditOnce = (transaction: AppStoreTransaction) =>
    runExclusive(async () => {
      const creditKey = deps.activeWalletKey();
      const exchanged = await exchangeAndApply(deps, creditKey, transaction);
      let outcome = exchanged.outcome;
      const settled =
        outcome.action === 'finish' &&
        (await deps.finish(transaction.transactionId).catch(() => false));
      // The wallet loading at launch changes the key off this chain: report what holds now.
      if (outcome.result === 'credited' && deps.activeWalletKey() !== creditKey) {
        outcome = CREDITED_OTHER_KEY;
      }
      try {
        await deps.report?.(transaction, outcome, exchanged.balance);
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
): Promise<{ outcome: AppStoreCreditOutcome; balance?: CreditedBalance }> {
  if (!creditKey) return { outcome: KEEP_FOR_KEY };
  let balance: CreditedBalance;
  try {
    balance = await deps.exchange(creditKey, transaction);
  } catch (err) {
    return { outcome: outcomeForCreditError(err) };
  }
  // The server credited `creditKey`. Show its balance only while that key is still active.
  if (deps.activeWalletKey() !== creditKey) return { outcome: CREDITED_OTHER_KEY, balance };
  // A failed local save must not keep a credited purchase unfinished.
  await deps.applyBalance(creditKey, balance).catch(() => {});
  return { outcome: { action: 'finish', result: 'credited' }, balance };
}

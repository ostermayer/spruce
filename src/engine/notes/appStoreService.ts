/**
 * App Store credit packs at runtime: the credits sheet's state, purchases, and the replay of
 * purchases still waiting for their credits. StoreKit, the wallet and VoiceOver come in as
 * dependencies (`notesService.ts` wires the real ones on iOS), so this runs in Node tests.
 * The rules live in `appStorePurchases.ts`.
 */
import { createStore, StoreApi } from 'zustand/vanilla';
import {
  APP_STORE_CREDIT_PRODUCT_IDS,
  AppStoreCreditOutcome,
  AppStoreNotice,
  AppStoreProduct,
  AppStorePurchaseResult,
  AppStoreTransaction,
  CreditedBalance,
  createAppStoreCreditor,
  isAppStoreCreditProduct,
  NewKeyBlock,
  newKeyBlock,
  noticeForKeyError,
  noticeForCreditOutcome,
  noticeForPurchaseStatus,
  orderAppStoreProducts,
  StoreAnswer,
  storeAnswerForError,
  storeCopyFor,
  StoreProvider,
} from './appStorePurchases';
import { createReportedFinishes, ReportedFinishesStore } from './reportedFinishes';

/** The native store billing module (`modules/spruce-storekit` or `modules/spruce-play-billing`). */
export interface AppStoreKit {
  isStoreKitAvailable(): boolean;
  loadProducts(ids: readonly string[]): Promise<AppStoreProduct[]>;
  purchase(productId: string): Promise<AppStorePurchaseResult>;
  finishTransaction(transactionId: string): Promise<boolean>;
  /** Rejects when the store could not be asked: never an empty list. */
  unfinishedTransactions(): Promise<AppStoreTransaction[]>;
  addTransactionUpdateListener(listener: (transaction: AppStoreTransaction) => void): unknown;
}

/** The notes wallet. */
export interface AppStoreWalletAccess {
  /** Resolves once the saved wallet was read; until then `activeWalletKey` says nothing. */
  ready(): Promise<void>;
  /** Creates and saves a key when there is none. Only an action the user starts calls it. */
  ensureWalletKey(): Promise<string>;
  activeWalletKey(): string | null | undefined;
  applyBalance(creditKey: string, balance: CreditedBalance): Promise<unknown>;
}

export interface AppStoreServiceDeps {
  /** False when store billing is unavailable on this platform/install: every call is a no-op. */
  enabled: boolean;
  /** Which native store backs this service (`'app_store'` on iOS, `'google_play'` on Android). */
  provider?: StoreProvider;
  storeKit: AppStoreKit;
  wallet: AppStoreWalletAccess;
  /** `POST /topup/iap`. */
  exchange(creditKey: string, transaction: AppStoreTransaction): Promise<CreditedBalance>;
  /** Speaks a message with VoiceOver. */
  announce(text: string): void;
  /** Transaction ids already reported finished, kept across launches (`reportedFinishes.ts`). */
  finishedIds: ReportedFinishesStore;
  /** How long the store may take to list or finish purchases. */
  storeTimeoutMs?: number;
  /** Called once when a transaction is first credited on this device. */
  onCredited?(transaction: AppStoreTransaction, balance?: CreditedBalance): void | Promise<void>;
}

export type AppStoreCatalog = 'loading' | 'ready' | 'unavailable';

/** What the App Store section is doing. One at a time: each waits for the other. */
export type AppStoreBusy = { action: 'purchase'; productId: string } | { action: 'new_key' };

export interface AppStoreCreditsState {
  catalog: AppStoreCatalog;
  products: AppStoreProduct[];
  /** A pack purchase or "Add to a New Key" is running; every button waits meanwhile. */
  busy: AppStoreBusy | null;
  /** Set only while a sheet is open; `id` tells two equal messages apart. */
  notice: (AppStoreNotice & { id: number }) | null;
  /** Paid transactions kept because the device has no Recovery Key. */
  awaitingKeyIds: string[];
  /** Grows once per transaction credited to the key on this device. The sheet reacts to it. */
  creditedCount: number;
}

/** Longer than the native module's own wait for a connection (15 s). */
export const STORE_TIMEOUT_MS = 20_000;
/** How often a new key's checks run again when something changed before their turn. */
const NEW_KEY_ATTEMPTS = 3;

/** `call`'s answer, or a rejection after `ms`: what it answers later is dropped. */
function withTimeLimit<T>(call: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The store did not answer in time.')), ms);
  });
  return Promise.race([call, limit]).finally(() => clearTimeout(timer));
}

/** A payment outside the store: prepared, or refused because no key may be made now. */
export type OtherPayment<T> = { blocked: null; payment: T } | { blocked: NewKeyBlock };

export interface AppStoreService {
  enabled: boolean;
  provider: StoreProvider;
  state: StoreApi<AppStoreCreditsState>;
  /** Once per launch: listens to `Transaction.updates`, then replays unfinished purchases. */
  start(): void;
  /**
   * A sheet opened: current prices and the replay. Returns its close: messages stay while any
   * opened sheet is still open (several screens mount one), and go with the last.
   */
  open(): () => void;
  /** Makes no key, and opens no store sheet, while purchases wait for one or may (`NewKeyBlock`). */
  purchase(productId: string): Promise<void>;
  /**
   * Creates a Recovery Key for purchases waiting for one; the key change credits them. Busy,
   * and so resolving, only once that replay ends.
   */
  addWaitingPurchasesToNewKey(): Promise<void>;
  /**
   * Prepares a payment made outside the store (Lightning) on the key in use, created if there is
   * none and nothing blocks one (`NewKeyBlock`). `prepare` must save the payment: it runs on the
   * credit chain, so a key change waits and then sees it. Every wait in it needs a time limit.
   */
  prepareOtherPayment<T>(prepare: (creditKey: string) => Promise<T>): Promise<OtherPayment<T>>;
  /** The active Recovery Key changed (created, restored, removed): replays for the new state. */
  onKeyChanged(): void;
  /**
   * Credits every unfinished purchase. Calls during a replay run it once more after it. Unless
   * the store `answered`, what waits for a key is as it was last known.
   */
  replay(): Promise<StoreAnswer>;
  /** A purchase, key creation or credit is running: the key must not change now. */
  isPurchaseInFlight(): boolean;
  /** Runs a key change after every credit in progress, and holds new credits until it ends. */
  afterCredits<T>(change: () => Promise<T>): Promise<T>;
}

const INITIAL_STATE: AppStoreCreditsState = {
  catalog: 'loading',
  products: [],
  busy: null,
  notice: null,
  awaitingKeyIds: [],
  creditedCount: 0,
};

export function createAppStoreService(deps: AppStoreServiceDeps): AppStoreService {
  const provider: StoreProvider = deps.provider ?? 'app_store';
  const copy = storeCopyFor(provider);
  const state = createStore<AppStoreCreditsState>(() => ({ ...INITIAL_STATE }));
  const storeTimeoutMs = deps.storeTimeoutMs ?? STORE_TIMEOUT_MS;
  const creditor = createAppStoreCreditor({
    activeWalletKey: () => deps.wallet.activeWalletKey(),
    exchange: (creditKey, transaction) => deps.exchange(creditKey, transaction),
    applyBalance: (creditKey, balance) => deps.wallet.applyBalance(creditKey, balance),
    // Too late counts as not finished: the next replay sends it again, and the server and
    // `reportedFinishes` count it once.
    finish: (transactionId) => withTimeLimit(deps.storeKit.finishTransaction(transactionId), storeTimeoutMs),
    report: (transaction, outcome, balance) => record(transaction, outcome, balance),
  });
  const reportedFinishes = createReportedFinishes(deps.finishedIds);
  let openSheets = 0;
  let noticeSeq = 0;
  let loadSeq = 0;
  let listening = false;
  /** Purchases reported to wait for a key since the store was last asked for its list. */
  const waitingSinceQuery = new Set<string>();
  /** Deliveries not reported yet: with no key, each may turn out to wait for one. */
  let creditsUnderway = 0;
  let replaying: Promise<StoreAnswer> | null = null;
  let replayAgain = false;

  // A message exists only while a sheet is open, so none is stale when one opens again.
  const showNotice = (notice: AppStoreNotice | null) => {
    if (!notice || openSheets === 0) return;
    noticeSeq += 1;
    state.setState({ notice: { ...notice, id: noticeSeq } });
    deps.announce(notice.text);
  };

  const record = async (
    transaction: AppStoreTransaction,
    outcome: AppStoreCreditOutcome,
    balance?: CreditedBalance
  ) => {
    const { transactionId } = transaction;
    const waiting = state.getState().awaitingKeyIds.filter((id) => id !== transactionId);
    // A purchase reported finished already has its credits. If its StoreKit finish failed it
    // stays unfinished, and a later delivery (a retried finish, offline, the key removed, a
    // restart) reports it again: it waits for nothing, and is never counted or announced twice.
    const reported = reportedFinishes.has(transactionId);
    if (outcome.result === 'needs_key' && !reported) {
      waiting.push(transactionId);
      waitingSinceQuery.add(transactionId);
    }
    state.setState({ awaitingKeyIds: waiting });
    if (reported) return;
    if (outcome.action === 'finish') {
      reportedFinishes.add(transactionId);
      if (outcome.result === 'credited') {
        try {
          await deps.onCredited?.(transaction, balance);
        } catch {
          // A failing local top-up log must not suppress the credited count or notice.
        }
        state.setState((s) => ({ creditedCount: s.creditedCount + 1 }));
      }
    }
    showNotice(noticeForCreditOutcome(outcome, provider));
  };

  // The creditor reports each attempt once, through `record`.
  const credit = async (transaction: AppStoreTransaction) => {
    // Only Spruce's credit packs; anything else is left to whoever sells it.
    if (!isAppStoreCreditProduct(transaction.productId)) return;
    creditsUnderway += 1;
    try {
      // The purchases reported before a restart are known before any is reported again.
      await reportedFinishes.ready();
      await creditor.credit(transaction);
    } finally {
      creditsUnderway -= 1;
    }
  };

  const replayOnce = async () => {
    waitingSinceQuery.clear();
    const unfinished = await withTimeLimit(deps.storeKit.unfinishedTransactions(), storeTimeoutMs);
    for (const transaction of unfinished) await credit(transaction);
    // A purchase finished elsewhere (another device) no longer waits for a key here. One that
    // `Transaction.updates` delivered during this replay is newer than the list, so it stays, also
    // when it was waiting before.
    const stillUnfinished = new Set(unfinished.map((t) => t.transactionId));
    state.setState((s) => ({
      awaitingKeyIds: s.awaitingKeyIds.filter(
        (id) => stillUnfinished.has(id) || waitingSinceQuery.has(id)
      ),
    }));
  };

  // `replaying` clears in the same step as the last `replayAgain` check: a call after that
  // check starts a new replay, rather than joining one that will run no other pass.
  const runReplays = async (): Promise<StoreAnswer> => {
    try {
      let answer: StoreAnswer;
      do {
        replayAgain = false;
        answer = await replayOnce().then(() => 'answered' as const, storeAnswerForError);
      } while (replayAgain);
      return answer;
    } finally {
      replaying = null;
    }
  };

  const replay = (): Promise<StoreAnswer> => {
    if (!deps.enabled) return Promise.resolve('answered');
    if (replaying) {
      replayAgain = true;
      return replaying;
    }
    replaying = runReplays();
    return replaying;
  };

  /** The replay in progress, with every pass already asked of it. Starts none. */
  const replayInProgress = (): Promise<unknown> => replaying ?? Promise.resolve();

  const loadProducts = async () => {
    const seq = ++loadSeq;
    if (!deps.storeKit.isStoreKitAvailable()) {
      state.setState({ catalog: 'unavailable', products: [] });
      return;
    }
    // Packs already on screen stay while prices refresh; only a first load shows a spinner.
    if (state.getState().products.length === 0) state.setState({ catalog: 'loading' });
    try {
      const products = orderAppStoreProducts(
        await deps.storeKit.loadProducts(APP_STORE_CREDIT_PRODUCT_IDS)
      );
      if (seq !== loadSeq) return;
      state.setState({ products, catalog: products.length > 0 ? 'ready' : 'unavailable' });
    } catch {
      // Only the newest load decides, so an older failure never hides packs a newer one found.
      if (seq !== loadSeq) return;
      if (state.getState().products.length === 0) state.setState({ catalog: 'unavailable' });
    }
  };

  // On the credit chain: a key is never made while a restore runs, nor a restore while one is.
  const createKey = () => creditor.runExclusive(() => deps.wallet.ensureWalletKey());

  /**
   * Runs `task` on the credit chain with the key in use, or with a new one when nothing blocks
   * it. The store is asked first, off the chain, and the decision is taken on it: a purchase
   * delivered or a key removed meanwhile frees the chain, and the store is asked again.
   */
  const withKey = async <T>(
    storePresent: () => boolean,
    task: (creditKey: string) => Promise<T>
  ): Promise<OtherPayment<T>> => {
    for (let attempt = 0; attempt < NEW_KEY_ATTEMPTS; attempt += 1) {
      await deps.wallet.ready();
      const answer = deps.wallet.activeWalletKey() ? null : await replay();
      const result = await creditor.runExclusive(async (): Promise<OtherPayment<T> | null> => {
        if (!deps.wallet.activeWalletKey()) {
          if (answer === null || creditsUnderway > 0) return null;
          const waitingPurchases = state.getState().awaitingKeyIds.length;
          const blocked = newKeyBlock({ waitingPurchases, answer, storePresent: storePresent() });
          if (blocked) return { blocked };
        }
        return { blocked: null, payment: await task(await deps.wallet.ensureWalletKey()) };
      });
      if (result) return result;
    }
    return { blocked: state.getState().awaitingKeyIds.length > 0 ? 'purchase_waiting' : 'store_unreachable' };
  };

  const purchase = async (productId: string) => {
    if (!deps.enabled || state.getState().busy) return;
    state.setState({ busy: { action: 'purchase', productId }, notice: null });
    try {
      // The key exists and is saved before any payment, so a purchase always has a wallet. One
      // made now would take the waiting purchases before the user can restore: the sheet already
      // shows those; a store that gave no answer needs a message.
      try {
        const { blocked } = await withKey(() => true, async () => {});
        if (blocked === 'store_unreachable') showNotice(copy.storeUnreachable);
        if (blocked) return;
      } catch (err) {
        showNotice(noticeForKeyError(err, provider));
        return;
      }
      let result: AppStorePurchaseResult;
      try {
        result = await deps.storeKit.purchase(productId);
      } catch {
        showNotice(noticeForPurchaseStatus('failed', provider));
        return;
      }
      if (result.status !== 'purchased') {
        showNotice(noticeForPurchaseStatus(result.status, provider));
        return;
      }
      await credit(result);
    } finally {
      state.setState({ busy: null });
    }
  };

  const addWaitingPurchasesToNewKey = async () => {
    if (!deps.enabled || state.getState().busy) return;
    state.setState({ busy: { action: 'new_key' } });
    try {
      // The new key's `onKeyChanged` starts the replay that credits the waiting purchases.
      await createKey();
      // Busy until those credits land, so no restore or key removal comes between. Joining
      // the replay, not asking for another pass, posts a failing purchase only once.
      await replayInProgress();
    } catch (err) {
      showNotice(noticeForKeyError(err, provider));
    } finally {
      state.setState({ busy: null });
    }
  };

  const prepareOtherPayment = <T>(prepare: (creditKey: string) => Promise<T>) =>
    withKey(() => deps.storeKit.isStoreKitAvailable(), prepare);

  const open = () => {
    if (!deps.enabled) return () => {};
    openSheets += 1;
    state.setState({ notice: null });
    loadProducts().catch(() => {});
    replay().catch(() => {});
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      openSheets -= 1;
      if (openSheets === 0) state.setState({ notice: null });
    };
  };

  return {
    enabled: deps.enabled,
    provider,
    state,
    start() {
      if (!deps.enabled || listening) return;
      listening = true;
      deps.storeKit.addTransactionUpdateListener((transaction) => {
        credit(transaction).catch(() => {});
      });
      replay().catch(() => {});
    },
    open,
    purchase,
    addWaitingPurchasesToNewKey,
    prepareOtherPayment,
    onKeyChanged() {
      if (!deps.enabled) return;
      state.setState({ notice: null });
      // With a key, the waiting purchases go to it. With none, the replay sends nothing and
      // only marks them as waiting, so the sheet can offer to restore or add a key.
      replay().catch(() => {});
    },
    replay,
    isPurchaseInFlight: () => state.getState().busy !== null || creditor.isCrediting(),
    afterCredits: (change) => creditor.runExclusive(change),
  };
}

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
  noticeForCreditOutcome,
  noticeForPurchaseStatus,
  orderAppStoreProducts,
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
  unfinishedTransactions(): Promise<AppStoreTransaction[]>;
  addTransactionUpdateListener(listener: (transaction: AppStoreTransaction) => void): unknown;
}

/** The notes wallet. */
export interface AppStoreWalletAccess {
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
  /** With no key and purchases waiting for one, does nothing: those come first. */
  purchase(productId: string): Promise<void>;
  /**
   * Creates a Recovery Key for purchases waiting for one; the key change credits them. Busy,
   * and so resolving, only once that replay ends.
   */
  addWaitingPurchasesToNewKey(): Promise<void>;
  /**
   * The key for a payment made outside the store (Lightning), created if there is none. Null
   * while paid store purchases wait for a key: one made now would take them before a restore.
   */
  keyForOtherPayment(): Promise<string | null>;
  /** The active Recovery Key changed (created, restored, removed): replays for the new state. */
  onKeyChanged(): void;
  /** Credits every unfinished purchase. Calls during a replay run it once more after it. */
  replay(): Promise<void>;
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
  const creditor = createAppStoreCreditor({
    activeWalletKey: () => deps.wallet.activeWalletKey(),
    exchange: (creditKey, transaction) => deps.exchange(creditKey, transaction),
    applyBalance: (creditKey, balance) => deps.wallet.applyBalance(creditKey, balance),
    finish: (transactionId) => deps.storeKit.finishTransaction(transactionId),
    report: (transaction, outcome, balance) => record(transaction, outcome, balance),
  });
  const reportedFinishes = createReportedFinishes(deps.finishedIds);
  let openSheets = 0;
  let noticeSeq = 0;
  let loadSeq = 0;
  let listening = false;
  let replaying: Promise<void> | null = null;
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
    if (outcome.result === 'needs_key' && !reported) waiting.push(transactionId);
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
    // The purchases reported before a restart are known before any is reported again.
    await reportedFinishes.ready();
    await creditor.credit(transaction);
  };

  const replayOnce = async () => {
    const waitingBefore = new Set(state.getState().awaitingKeyIds);
    const unfinished = await deps.storeKit.unfinishedTransactions();
    for (const transaction of unfinished) await credit(transaction);
    // A purchase finished elsewhere (another device) no longer waits for a key here. One that
    // `Transaction.updates` delivered during this replay is newer than the list, so it stays.
    const stillUnfinished = new Set(unfinished.map((t) => t.transactionId));
    state.setState((s) => ({
      awaitingKeyIds: s.awaitingKeyIds.filter(
        (id) => stillUnfinished.has(id) || !waitingBefore.has(id)
      ),
    }));
  };

  // `replaying` clears in the same step as the last `replayAgain` check: a call after that
  // check starts a new replay, rather than joining one that will run no other pass.
  const runReplays = async () => {
    try {
      do {
        replayAgain = false;
        await replayOnce().catch(() => {});
      } while (replayAgain);
    } finally {
      replaying = null;
    }
  };

  const replay = (): Promise<void> => {
    if (!deps.enabled) return Promise.resolve();
    if (replaying) {
      replayAgain = true;
      return replaying;
    }
    replaying = runReplays();
    return replaying;
  };

  /** The replay in progress, with every pass already asked of it. Starts none. */
  const replayInProgress = (): Promise<void> => replaying ?? Promise.resolve();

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

  /** With no key, whether paid purchases wait for one (asks StoreKit; sends nothing). */
  const purchasesWaitForKey = async () => {
    if (deps.wallet.activeWalletKey()) return false;
    await replay();
    return state.getState().awaitingKeyIds.length > 0;
  };

  const purchase = async (productId: string) => {
    if (!deps.enabled || state.getState().busy) return;
    state.setState({ busy: { action: 'purchase', productId }, notice: null });
    try {
      // A key made for this purchase would take the waiting ones before the user can restore.
      if (await purchasesWaitForKey()) return;
      // The key exists and is saved before any payment, so a purchase always has a wallet.
      try {
        await createKey();
      } catch {
        showNotice(copy.offline);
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
    } catch {
      showNotice(copy.offline);
    } finally {
      state.setState({ busy: null });
    }
  };

  const keyForOtherPayment = async () => ((await purchasesWaitForKey()) ? null : createKey());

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
    keyForOtherPayment,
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

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Clipboard,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text, TextInput } from './ScaledText';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { DARK_THEME, PINE_MONO_FONT, PINE_TYPOGRAPHY, PineTheme } from '../theme/theme';
import { useChromeAppFactor } from '../theme/textSizeContext';
import { PineLogo } from './PineLogo';
import { horizontalSafePadding } from './layoutMath';
import { nextSheetPresentation, SHEET_AT_REST, sheetArrived } from './sheetPresentation';
import { hapticImpact, hapticNotification, hapticSelection } from '../engine/utils/haptics';
import {
  buildLightningPaymentUri,
  formatCountdown,
  formatSatsAmount,
} from '../engine/v4v/lightningPayment';
import {
  DEFAULT_NOTES_PRICING,
  checkNotesHealthApi,
  createTopupInvoiceApi,
  dropUnpaidTopup,
  formatUsd,
  formatUsdFromMicros,
  normalizeCreditKey,
  NOTES_TOPUP_POLL_INTERVAL_MS,
  NotesApiError,
  NotesStorage,
  NotesWalletState,
  pollTopupInvoiceStatusApi,
  resolveTopupBounds,
  TOPUP_PACK_AMOUNTS_USD,
  TopupInvoice,
  TopupInvoiceStatus,
  appStoreCredits,
  useAppStoreCredits,
  usePineNotesStore,
} from '../engine/notes/notesService';
import { formatTopupLimitUsd, parseCustomTopupUsd } from '../engine/notes/topupAmount';
import { pendingTopupToResume } from '../engine/notes/pendingTopups';
import {
  appStorePackCreditLabel,
  appStorePackEstimate,
  AppStoreNoticeTone,
  StoreLabels,
  storeLabelsFor,
} from '../engine/notes/appStorePurchases';
import {
  creditsOnOtherKeyMessage,
  invoiceOnKeyChange,
  invoiceStillShown,
  keyReplacementRisk,
  KeyReplacementRisk,
  paidKeyBackInUse,
} from '../engine/notes/creditsDisplay';
import { alertOverPlayer } from './useInlineCover';

const HERO_CARD_BG = '#1C1C1E';
const HERO_CARD_BORDER = '#2C2C30';
const HERO_CARD_TEXT = '#F5F5F7';
const HERO_CARD_SUBTEXT = '#AEAEB2';

export interface NotesCreditsModalProps {
  visible: boolean;
  theme?: PineTheme;
  /** Optional suggested minimum top-up (e.g. from backfill cost prompt). */
  suggestedUsd?: number;
  onClose: () => void;
  /** Fires immediately when credits are added or a credit key with balance is restored. */
  onTopupCompleted?: (wallet: NotesWalletState) => void;
  /**
   * Fires once the sheet is off screen, so a follow-up alert or sheet can present. iOS waits
   * for the dismiss animation; Android has no dismiss event and fires right after the close.
   */
  onDismissed?: () => void;
}

export type NotesPaywallModalProps = NotesCreditsModalProps;

type TopupPhase =
  | 'select_pack'
  | 'loading_invoice'
  | 'invoice_ready'
  | 'invoice_expired'
  | 'not_configured'
  | 'other_wallet'
  | 'settled'
  | 'error';

/** Only a live invoice survives closing the sheet; every other phase reopens on the pack picker. */
const COPY_KEY_FIRST = 'Copy your current key first so nothing is lost.';

/** The warning before a restore replaces the key in use (`keyReplacementRisk`). */
function keyReplacementMessage(risk: KeyReplacementRisk, balanceMicros: number): string {
  switch (risk) {
    case 'balance':
      return `This device already has ${formatUsdFromMicros(balanceMicros)} in credits. Restoring a different key switches to that key, and you can only get these credits back by restoring this key again.\n\n${COPY_KEY_FIRST}`;
    case 'pending_topup':
      return `This device has a top-up that is still being confirmed. Restoring a different key switches to that key, and you can only get those credits back by restoring the current key again.\n\n${COPY_KEY_FIRST}`;
    case 'unknown_balance':
      return `This device hasn't checked the credits on its current key yet. Restoring a different key switches to that key, and you can only get any credits it holds back by restoring the current key again.\n\n${COPY_KEY_FIRST}`;
  }
}

const PHASES_KEPT_ON_CLOSE: ReadonlySet<TopupPhase> = new Set(['select_pack', 'invoice_ready']);

interface SheetPresentation {
  /** The value for the native Modal: on iOS it follows `visible` one transition at a time. */
  presented: boolean;
  /** True while presented OR settling (animating dismissal on iOS) so closing never flashes blank. */
  mounted: boolean;
  onShow: () => void;
  onDismiss: () => void;
}

/**
 * Reports when the sheet is off screen (`onDismissed`). React Native fires Modal `onDismiss`
 * on iOS only, so elsewhere a visible -> hidden change counts as dismissed. On iOS the sheet
 * moves one transition at a time (see sheetPresentation.ts), so every close reports.
 */
function useSheetPresentation(visible: boolean, onDismissed?: () => void): SheetPresentation {
  // Read through a ref: parents pass inline callbacks, and a dismissal must call the latest one.
  const onDismissedRef = useRef(onDismissed);
  useEffect(() => {
    onDismissedRef.current = onDismissed;
  }, [onDismissed]);
  const [native, setNative] = useState(SHEET_AT_REST);
  const next = nextSheetPresentation(native, visible);
  if (Platform.OS === 'ios' && next !== native) setNative(next);
  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    const justClosed = wasVisibleRef.current && !visible;
    wasVisibleRef.current = visible;
    if (justClosed && Platform.OS !== 'ios') onDismissedRef.current?.();
  }, [visible]);
  const onShow = useCallback(() => setNative((state) => sheetArrived(state, true)), []);
  const onDismiss = useCallback(() => {
    setNative((state) => sheetArrived(state, false));
    onDismissedRef.current?.();
  }, []);
  const presented = Platform.OS === 'ios' ? next.sent : visible;
  const mounted = Platform.OS === 'ios' ? next.sent || next.settling : visible;
  return { presented, mounted, onShow, onDismiss };
}

/**
 * Pay-as-you-go credits modal (exported as both `NotesCreditsModal` and `NotesPaywallModal`).
 * Shows the live balance, 1-tap Lightning top-up packs, and a plain-language
 * Backup & Restore section for the private Recovery Key.
 * Keeps only the native Modal shell & `useSheetPresentation` lifecycle mounted while hidden so
 * closed sheets never subscribe to stores or reconcile on parent renders.
 */
export function NotesCreditsModal({
  visible,
  theme = DARK_THEME,
  suggestedUsd,
  onClose,
  onTopupCompleted,
  onDismissed,
}: NotesCreditsModalProps) {
  const sheet = useSheetPresentation(visible, onDismissed);

  return (
    <Modal
      visible={sheet.presented}
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : 'fullScreen'}
      onRequestClose={onClose}
      onShow={sheet.onShow}
      onDismiss={sheet.onDismiss}
    >
      {sheet.mounted ? (
        <NotesCreditsModalBody
          visible={visible}
          theme={theme}
          suggestedUsd={suggestedUsd}
          onClose={onClose}
          onTopupCompleted={onTopupCompleted}
        />
      ) : null}
    </Modal>
  );
}

function NotesCreditsModalBody({
  visible,
  theme,
  suggestedUsd,
  onClose,
  onTopupCompleted,
}: {
  visible: boolean;
  theme: PineTheme;
  suggestedUsd?: number;
  onClose: () => void;
  onTopupCompleted?: (wallet: NotesWalletState) => void;
}) {
  const insets = useSafeAreaInsets();
  const storeLabels = storeLabelsFor(appStoreCredits.provider);
  const chipFactor = useChromeAppFactor('menus');

  const wallet = usePineNotesStore((s) => s.wallet);
  const isRefreshingBalance = usePineNotesStore((s) => s.isRefreshingBalance);
  const refreshWalletBalance = usePineNotesStore((s) => s.refreshWalletBalance);
  const settleTopupInvoice = usePineNotesStore((s) => s.settleTopupInvoice);
  const restoreCreditKey = usePineNotesStore((s) => s.restoreCreditKey);
  const disconnectCreditKey = usePineNotesStore((s) => s.disconnectCreditKey);
  const walletInvalid = usePineNotesStore((s) => s.walletInvalid);

  const packs = useMemo(
    () =>
      wallet.pricing.topupPacksUsd.length > 0
        ? wallet.pricing.topupPacksUsd
        : [...TOPUP_PACK_AMOUNTS_USD],
    [wallet.pricing.topupPacksUsd]
  );

  const [selectedUsd, setSelectedUsd] = useState<number>(5);
  const [customUsdText, setCustomUsdText] = useState<string>('');
  const [phase, setPhase] = useState<TopupPhase>('select_pack');
  const [invoice, setInvoice] = useState<TopupInvoice | null>(null);
  const [invoiceStatus, setInvoiceStatus] = useState<TopupInvoiceStatus>('New');
  const [remainingMs, setRemainingMs] = useState<number>(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [walletHint, setWalletHint] = useState<string | null>(null);
  const [showInvoiceDetails, setShowInvoiceDetails] = useState<boolean>(false);
  const [checkingNow, setCheckingNow] = useState<boolean>(false);
  const [lastSettledAmountUsd, setLastSettledAmountUsd] = useState<number>(0);
  /** The key a payment shown as gone to another key credited (`other_wallet`). */
  const [paidKey, setPaidKey] = useState<string | null>(null);

  const [showKeyPanel, setShowKeyPanel] = useState<boolean>(false);
  const [restoreKeyInput, setRestoreKeyInput] = useState<string>('');
  const [restoreBusy, setRestoreBusy] = useState<boolean>(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const visibleRef = useRef(visible);
  // Declared before every other effect, so each one reads the current value.
  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);
  // Parents often pass an inline callback; reading it through a ref keeps polling and the
  // countdown from restarting on every parent render (the player re-renders 4× a second).
  const onTopupCompletedRef = useRef(onTopupCompleted);
  useEffect(() => {
    onTopupCompletedRef.current = onTopupCompleted;
  }, [onTopupCompleted]);

  // On close, only a live invoice survives: a spinner, error, or receipt from last time
  // must not greet the next open. Adjusted during render, as React advises for prop changes.
  const [lastVisible, setLastVisible] = useState(visible);
  if (lastVisible !== visible) {
    setLastVisible(visible);
    if (!visible && !PHASES_KEPT_ON_CLOSE.has(phase)) {
      setInvoice(null);
      setErrorMessage(null);
      setWalletHint(null);
      setCheckingNow(false);
      setPhase('select_pack');
    }
  }
  // A key removed or replaced takes its invoice off the sheet (`invoiceOnKeyChange`): its poll
  // and countdown stop with it, and a poll answer still on its way finds another invoice.
  const keyChange = invoice
    ? invoiceOnKeyChange({ invoiceKey: invoice.creditKey, phase, status: invoiceStatus }, wallet.creditKey)
    : 'keep';
  if (keyChange !== 'keep') {
    const showOtherKey = keyChange === 'show_other_key';
    setInvoice(null);
    setPaidKey(showOtherKey ? (invoice?.creditKey ?? null) : null);
    setErrorMessage(showOtherKey ? creditsOnOtherKeyMessage(wallet.creditKey !== null) : null);
    setWalletHint(null);
    setCheckingNow(false);
    setPhase(showOtherKey ? 'other_wallet' : 'select_pack');
  }
  // That key restored: its balance shows the credits, and the note about them goes.
  if (phase === 'other_wallet' && paidKeyBackInUse(paidKey, wallet.creditKey)) {
    setPaidKey(null);
    setErrorMessage(null);
    setPhase('select_pack');
  }
  const wasVisibleRef = useRef(false);
  const invoiceRef = useRef<TopupInvoice | null>(null);
  const pollInFlightRef = useRef(false);
  const expiryCheckFiredRef = useRef(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // Owns this sheet's hold on the App Store messages, so the hold follows every effect re-run
  // (Expo Router's Activity hides and shows screens; StrictMode in dev). Closing only this
  // sheet's hold leaves another screen's open sheet its messages.
  useEffect(() => {
    if (!visible) return;
    return appStoreCredits.open();
  }, [visible]);

  useEffect(() => {
    invoiceRef.current = invoice;
  }, [invoice]);

  // Visible-transition effect ONLY: never depends on `packs` so balance refresh can NEVER loop!
  useEffect(() => {
    if (!visible) {
      wasVisibleRef.current = false;
      // Discards any quote still loading, so it can never land after the sheet reopens.
      loadSeqRef.current += 1;
      pollInFlightRef.current = false;
      return;
    }

    const justOpened = !wasVisibleRef.current;
    wasVisibleRef.current = true;
    if (!justOpened) return;

    const store = usePineNotesStore.getState();
    store
      .reconcilePendingTopups()
      .then(async (rec) => {
        if (!mountedRef.current || !visibleRef.current) return;
        if (rec.settledCount > 0) {
          onTopupCompletedRef.current?.(usePineNotesStore.getState().wallet);
          return;
        }
        // Restore any still-active pending Lightning invoice across app restarts!
        if (!invoiceRef.current) {
          const pending = await NotesStorage.loadPendingTopups().catch(() => []);
          if (!mountedRef.current || !visibleRef.current || invoiceRef.current) return;
          const activePending = pendingTopupToResume(
            pending,
            usePineNotesStore.getState().wallet.creditKey,
            Date.now()
          );
          if (activePending) {
            const restoredInv: TopupInvoice = {
              invoiceId: activePending.invoiceId,
              bolt11: activePending.bolt11,
              amountSats: activePending.amountSats,
              amountUsd: activePending.amountUsd,
              expiresAt: new Date(activePending.expiresAtMs).toISOString(),
              expiresAtMs: activePending.expiresAtMs,
              checkoutLink: activePending.checkoutLink,
              creditKey: activePending.creditKey,
            };
            invoiceRef.current = restoredInv;
            setInvoice(restoredInv);
            setInvoiceStatus('New');
            setRemainingMs(Math.max(0, restoredInv.expiresAtMs - Date.now()));
            setPhase('invoice_ready');
          }
        }
      })
      .catch(() => {});

    store.refreshWalletBalance().catch(() => {});
  }, [visible]);

  // Each App Store purchase credited to this key counts once, wherever it came from (the
  // purchase, the replay on open, an Ask to Buy approval). Only the sheet on screen reports it.
  const appStoreCreditedCount = useAppStoreCredits((s) => s.creditedCount);
  const seenAppStoreCreditsRef = useRef(appStoreCreditedCount);
  useEffect(() => {
    if (appStoreCreditedCount === seenAppStoreCreditsRef.current) return;
    seenAppStoreCreditsRef.current = appStoreCreditedCount;
    if (!visible) return;
    hapticNotification(Haptics.NotificationFeedbackType.Success);
    onTopupCompletedRef.current?.(usePineNotesStore.getState().wallet);
  }, [appStoreCreditedCount, visible]);

  // Preselects the pack for `suggestedUsd` each time the sheet opens or the suggestion changes.
  // Adjusted during render, as React advises for prop changes (never refreshes the balance).
  const suggestion = visible && suggestedUsd && suggestedUsd > 0 ? suggestedUsd : null;
  const [appliedSuggestion, setAppliedSuggestion] = useState<number | null>(null);
  if (appliedSuggestion !== suggestion) {
    setAppliedSuggestion(suggestion);
    if (suggestion !== null) {
      setSelectedUsd(packs.find((p) => p >= suggestion) ?? packs[packs.length - 1] ?? 5);
      setCustomUsdText('');
    }
  }

  const flashCopied = useCallback((key: string) => {
    setCopiedKey(key);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopiedKey(null);
    }, 2400);
  }, []);

  const copyTextSafe = useCallback(
    async (text: string, key: string, shareTitle: string) => {
      try {
        if (Clipboard && typeof Clipboard.setString === 'function') {
          Clipboard.setString(text);
          hapticNotification(Haptics.NotificationFeedbackType.Success);
          flashCopied(key);
          return;
        }
      } catch {
        // Fall through to Share Sheet
      }
      try {
        await Share.share({ title: shareTitle, message: text });
      } catch {
        // Cancelled
      }
    },
    [flashCopied]
  );

  const topupBounds = useMemo(
    () => resolveTopupBounds(wallet.pricing),
    [wallet.pricing]
  );
  const topupRangeLabel = `${formatTopupLimitUsd(topupBounds.minUsd)}–${formatTopupLimitUsd(
    topupBounds.maxUsd
  )}`;
  const customAmount = useMemo(
    () => parseCustomTopupUsd(customUsdText, topupBounds),
    [customUsdText, topupBounds]
  );
  const customAmountError =
    customAmount.status === 'unparseable'
      ? 'Enter an amount like 15 or 15.50.'
      : customAmount.status === 'out_of_range'
        ? `Enter an amount from ${topupRangeLabel}.`
        : null;
  const effectiveAmountUsd = customAmount.status === 'ok' ? customAmount.amountUsd : selectedUsd;

  const startLightningTopup = useCallback(async () => {
    if (customAmountError) return;
    const amount = effectiveAmountUsd;
    const { minUsd, maxUsd } = topupBounds;
    if (!Number.isFinite(amount) || amount < minUsd || amount > maxUsd) {
      setErrorMessage(`Choose a top-up amount from ${topupRangeLabel}.`);
      setPhase('error');
      return;
    }

    const reqSeq = ++loadSeqRef.current;
    invoiceRef.current = null;
    expiryCheckFiredRef.current = false;
    setPhase('loading_invoice');
    setErrorMessage(null);
    setWalletHint(null);
    setInvoice(null);
    setInvoiceStatus('New');

    // This quote is still the one the open sheet waits for.
    const stillWanted = () => mountedRef.current && visibleRef.current && loadSeqRef.current === reqSeq;
    try {
      const health = await checkNotesHealthApi();
      if (!stillWanted()) return;
      if (!health.configured) {
        setPhase('not_configured');
        return;
      }

      // Create + persist the private recovery key BEFORE any payment exists, so credits can
      // never be paid for without a saved key to receive them.
      const walletKey = await appStoreCredits.keyForOtherPayment();
      if (!stillWanted()) return;
      if (!walletKey) {
        setErrorMessage(storeLabels.awaitingKeyText);
        setPhase('error');
        return;
      }
      // The key was removed or replaced while the quote loaded: paying it would credit that key.
      const keyLeftUse = () => usePineNotesStore.getState().wallet.creditKey !== walletKey;

      const createdRaw = await createTopupInvoiceApi({
        creditKey: walletKey,
        amountUsd: amount,
        pricing: usePineNotesStore.getState().wallet.pricing,
      });
      if (!stillWanted()) return;
      if (keyLeftUse()) {
        setPhase('select_pack');
        return;
      }
      const created: TopupInvoice = { ...createdRaw, creditKey: walletKey };

      // Persist the pending top-up so closing/restarting the app after paying never strands credits.
      try {
        await NotesStorage.upsertPendingTopup({
          invoiceId: created.invoiceId,
          creditKey: walletKey,
          amountUsd: created.amountUsd,
          amountSats: created.amountSats,
          bolt11: created.bolt11,
          checkoutLink: created.checkoutLink,
          expiresAtMs: created.expiresAtMs,
          createdAt: Date.now(),
        });
      } catch {
        if (!stillWanted()) return;
        setErrorMessage(
          "We couldn't safely save this payment on your device, so nothing was charged. Please try again."
        );
        setPhase('error');
        return;
      }
      // Closed or superseded meanwhile: the saved invoice stays, shown again at an open while payable.
      if (!stillWanted()) return;
      if (keyLeftUse()) {
        // Never shown, so never paid: its record goes too.
        NotesStorage.removePendingTopup(created.invoiceId).catch(() => {});
        setPhase('select_pack');
        return;
      }

      invoiceRef.current = created;
      setInvoice(created);
      setInvoiceStatus('New');
      setRemainingMs(Math.max(0, created.expiresAtMs - Date.now()));
      setPhase('invoice_ready');
    } catch (err) {
      if (!stillWanted()) return;
      if (err instanceof NotesApiError && err.code === 'NOT_CONFIGURED') {
        setPhase('not_configured');
        return;
      }
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Couldn't get a Lightning quote right now."
      );
      setPhase('error');
    }
  }, [customAmountError, effectiveAmountUsd, storeLabels, topupBounds, topupRangeLabel]);

  const checkInvoiceStatus = useCallback(
    async (manual = false, expireIfUnsettled = false) => {
      const activeInv = invoiceRef.current;
      if (!activeInv || pollInFlightRef.current) return;

      // Checked after every await: a key change or a new quote takes the invoice off the sheet,
      // and an answer for it then changes nothing (the sheet's own reset says why). A close
      // stops new answers, but one that settled finishes: the credits are reported.
      const isStillCurrent = () =>
        mountedRef.current &&
        invoiceStillShown(activeInv, invoiceRef.current?.invoiceId, usePineNotesStore.getState().wallet.creditKey);
      const isStillSameInvoice = () => visibleRef.current && isStillCurrent();
      if (!isStillSameInvoice()) return;

      pollInFlightRef.current = true;
      if (manual && mountedRef.current) setCheckingNow(true);

      try {
        // ALWAYS polled with the key this invoice was created for: the key in use, as checked.
        const invoiceKey = activeInv.creditKey;
        const res = await pollTopupInvoiceStatusApi({
          invoiceId: activeInv.invoiceId,
          creditKey: invoiceKey,
        });
        if (!isStillSameInvoice()) {
          return;
        }

        setInvoiceStatus(res.status);
        if (res.settled || res.credited) {
          // Credited, logged and its record dropped only on the key in use (`settleTopupInvoice`).
          const outcome = await settleTopupInvoice(
            { invoiceId: activeInv.invoiceId, creditKey: invoiceKey, amountUsd: activeInv.amountUsd },
            res
          );
          if (!isStillCurrent()) return;
          if (!outcome.applied) {
            // The server keeps them on that key: restoring it brings them back.
            setPaidKey(invoiceKey ?? null);
            setErrorMessage(creditsOnOtherKeyMessage(outcome.wallet.creditKey !== null));
            setPhase('other_wallet');
            return;
          }
          setLastSettledAmountUsd(res.amountUsd ?? activeInv.amountUsd);
          setPhase('settled');
          setWalletHint(null);
          hapticNotification(Haptics.NotificationFeedbackType.Success);
          onTopupCompletedRef.current?.(outcome.wallet);
          return;
        }

        // Never treat in-flight `Processing` payments as expired!
        if (res.status === 'Processing') {
          setWalletHint('Payment detected — confirming…');
          return;
        }

        if (res.status === 'Expired' || res.status === 'Invalid') {
          // Its record goes by the launch check's rule: kept through Expired's settle grace, as
          // a payment sent just before expiry may still settle, and only a poll credits it.
          await dropUnpaidTopup(activeInv, res.status).catch(() => false);
          if (!isStillCurrent()) return;
          setInvoiceStatus(res.status);
          setPhase('invoice_expired');
          return;
        }

        if (expireIfUnsettled && res.status === 'New') {
          setInvoiceStatus('Expired');
          setPhase('invoice_expired');
        }
      } catch (err) {
        if (!isStillSameInvoice()) {
          return;
        }
        // Network errors must NEVER mark a potentially paid invoice as terminally expired!
        if (manual || expireIfUnsettled) {
          setWalletHint(
            err instanceof Error
              ? err.message
              : "Couldn't verify the payment yet. Tap Check once you're back online."
          );
        }
      } finally {
        pollInFlightRef.current = false;
        if (manual && mountedRef.current && invoiceRef.current?.invoiceId === activeInv.invoiceId) {
          setCheckingNow(false);
        }
      }
    },
    [settleTopupInvoice]
  );

  useEffect(() => {
    if (!visible || phase !== 'invoice_ready' || !invoice) return;

    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let countdownTimer: ReturnType<typeof setInterval> | null = null;

    const stopTimers = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (countdownTimer !== null) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
    };

    const syncRemainingAndMaybeExpire = (): boolean => {
      if (!mountedRef.current) return false;
      const left = Math.max(0, invoice.expiresAtMs - Date.now());
      setRemainingMs(left);
      if (left <= 0 && !expiryCheckFiredRef.current && !pollInFlightRef.current) {
        expiryCheckFiredRef.current = true;
        checkInvoiceStatus(false, true);
        return true;
      }
      return false;
    };

    const startTimers = () => {
      if (pollTimer !== null || countdownTimer !== null) return;
      pollTimer = setInterval(() => {
        checkInvoiceStatus(false);
      }, NOTES_TOPUP_POLL_INTERVAL_MS);
      countdownTimer = setInterval(() => {
        syncRemainingAndMaybeExpire();
      }, 1000);
    };

    // Pause both the 3s invoice HTTP poll and 1s countdown when backgrounded (e.g. inside a Lightning wallet),
    // and check invoice status immediately upon returning to active.
    if (AppState.currentState === 'active') {
      startTimers();
    }

    const appSub = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        const triggeredExpiryCheck = syncRemainingAndMaybeExpire();
        if (!triggeredExpiryCheck) {
          checkInvoiceStatus(false);
        }
        startTimers();
      } else {
        stopTimers();
      }
    });

    return () => {
      stopTimers();
      appSub.remove();
    };
  }, [visible, phase, invoice, checkInvoiceStatus]);

  const handlePayWithWallet = useCallback(async () => {
    if (!invoice) return;
    setWalletHint(null);
    hapticImpact(Haptics.ImpactFeedbackStyle.Medium);
    try {
      const uri = buildLightningPaymentUri(invoice.bolt11);
      await Linking.openURL(uri);
    } catch {
      setShowInvoiceDetails(true);
      setWalletHint(
        'No Lightning wallet opened automatically. Copy the invoice or open the checkout QR below.'
      );
    }
  }, [invoice]);

  const handleOpenCheckoutQr = useCallback(async () => {
    if (!invoice?.checkoutLink) return;
    try {
      await Linking.openURL(invoice.checkoutLink);
    } catch {
      setWalletHint("Couldn't open the checkout page. Copy the invoice instead.");
    }
  }, [invoice]);

  const performRestore = useCallback(
    async (key: string) => {
      // The purchase is credited to the current key; switching now could strand it.
      if (appStoreCredits.isPurchaseInFlight()) {
        setRestoreError(storeLabels.keyChangeWaitText);
        return;
      }
      setRestoreBusy(true);
      setRestoreError(null);
      try {
        const restored = await restoreCreditKey(key);
        if (!mountedRef.current) return;
        setRestoreKeyInput('');
        hapticNotification(Haptics.NotificationFeedbackType.Success);
        alertOverPlayer(
          'Credits Restored',
          `Your balance is ${formatUsdFromMicros(restored.balanceMicros)}.`
        );
        if (restored.balanceMicros > 0) {
          onTopupCompletedRef.current?.(restored);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setRestoreError(
          err instanceof Error ? err.message : "We couldn't verify that recovery key."
        );
      } finally {
        if (mountedRef.current) setRestoreBusy(false);
      }
    },
    [restoreCreditKey, storeLabels]
  );

  const handleRestoreKey = useCallback(async () => {
    if (!restoreKeyInput.trim()) {
      setRestoreError('Paste your Recovery Key first.');
      return;
    }
    const normalized = normalizeCreditKey(restoreKeyInput);
    if (!normalized) {
      setRestoreError("That doesn't look like a valid recovery key. Please paste the full key.");
      return;
    }
    if (appStoreCredits.isPurchaseInFlight()) {
      setRestoreError(storeLabels.keyChangeWaitText);
      return;
    }
    setRestoreError(null);

    const current = usePineNotesStore.getState().wallet;
    if (current.creditKey && current.creditKey !== normalized) {
      const pending = await NotesStorage.loadPendingTopups().catch(() => []);
      const hasPendingForCurrent = pending.some((p) => p.creditKey === current.creditKey);
      const risk = keyReplacementRisk(current, hasPendingForCurrent);
      if (risk) {
        const currentKey = current.creditKey;
        alertOverPlayer(
          'Replace Your Current Credits?',
          keyReplacementMessage(risk, current.balanceMicros),
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Copy Current Key First',
              onPress: () => {
                copyTextSafe(currentKey, 'walletKey', 'Spruce Recovery Key').catch(() => {});
              },
            },
            {
              text: 'Replace Anyway',
              style: 'destructive',
              onPress: () => {
                performRestore(normalized).catch(() => {});
              },
            },
          ]
        );
        return;
      }
    }
    await performRestore(normalized);
  }, [restoreKeyInput, performRestore, copyTextSafe, storeLabels]);

  const handleDisconnectKey = useCallback(() => {
    if (appStoreCredits.isPurchaseInFlight()) {
      alertOverPlayer(storeLabels.inProgressAlertTitle, storeLabels.keyChangeWaitText);
      return;
    }
    const keyToCopy = usePineNotesStore.getState().wallet.creditKey;
    alertOverPlayer(
      'Remove Recovery Key from This Device?',
      'Make sure you copied your Recovery Key first so you never lose remaining credits.\n\nAll your existing notes and transcripts stay saved on this device.',
      [
        { text: 'Cancel', style: 'cancel' },
        ...(keyToCopy
          ? [
              {
                text: 'Copy Key First',
                onPress: () => {
                  copyTextSafe(keyToCopy, 'walletKey', 'Spruce Recovery Key').catch(() => {});
                },
              },
            ]
          : []),
        {
          text: 'Remove Key',
          style: 'destructive' as const,
          onPress: () => {
            if (appStoreCredits.isPurchaseInFlight()) {
              alertOverPlayer(storeLabels.inProgressAlertTitle, storeLabels.keyChangeWaitText);
              return;
            }
            disconnectCreditKey().catch(() => {
              alertOverPlayer("Couldn't Remove Recovery Key", 'Please try again.');
            });
          },
        },
      ]
    );
  }, [disconnectCreditKey, copyTextSafe, storeLabels]);

  const resetToPackPicker = useCallback(() => {
    loadSeqRef.current += 1;
    invoiceRef.current = null;
    setInvoice(null);
    setErrorMessage(null);
    setWalletHint(null);
    setPhase('select_pack');
  }, []);

  const estHoursForPack = useMemo(() => {
    const rate = wallet.pricing.estPerHourAudioUsd || DEFAULT_NOTES_PRICING.estPerHourAudioUsd;
    return Math.max(1, Math.floor(effectiveAmountUsd / rate));
  }, [effectiveAmountUsd, wallet.pricing.estPerHourAudioUsd]);

  return (
    <KeyboardAvoidingView
      style={[
        styles.container,
        {
          backgroundColor: theme.isDark ? '#07140E' : theme.colors.groupedBackground,
          ...horizontalSafePadding(insets),
        },
      ]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            {
              paddingTop: Math.max(insets.top + 14, 24),
              paddingBottom: Math.max(insets.bottom + 28, 36),
            },
          ]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {/* Top Bar */}
          <View style={styles.topBar}>
            <View
              style={[
                styles.channelBadge,
                {
                  backgroundColor: theme.colors.surfaceHighlight,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Ionicons name="sparkles" size={13} color={theme.colors.accent} />
              <Text chrome style={[styles.channelBadgeText, { color: theme.colors.text }]}>
                Pay-As-You-Go Credits
              </Text>
            </View>
            <TouchableOpacity
              onPress={onClose}
              style={styles.closeBtn}
              accessibilityRole="button"
              accessibilityLabel="Close credits"
            >
              <Ionicons name="close" size={22} color={theme.colors.textSecondary} />
            </TouchableOpacity>
          </View>

          {/* Hero Balance Card */}
          <View style={styles.heroCard}>
            <View style={styles.heroLogoRow}>
              <PineLogo size={56} />
              <View style={styles.heroTitleCol}>
                <Text style={styles.heroTitle}>Spruce Credits</Text>
                <Text style={styles.heroSubtitle}>
                  Pay only for what you use • Credits never expire
                </Text>
              </View>
            </View>

            <View style={styles.balanceBox}>
              <View style={styles.balanceHeaderRow}>
                <Text chrome style={styles.balanceCaption}>AVAILABLE BALANCE</Text>
                <TouchableOpacity
                  onPress={() => refreshWalletBalance().catch(() => {})}
                  disabled={isRefreshingBalance}
                  style={styles.refreshMiniBtn}
                >
                  {isRefreshingBalance ? (
                    <ActivityIndicator size="small" color={HERO_CARD_TEXT} />
                  ) : (
                    <>
                      <Ionicons name="refresh" size={13} color={HERO_CARD_SUBTEXT} />
                      <Text chrome style={styles.refreshMiniText}>Refresh</Text>
                    </>
                  )}
                </TouchableOpacity>
              </View>
              <Text style={styles.balanceAmount}>
                {formatUsdFromMicros(wallet.balanceMicros)}
              </Text>
              <Text style={styles.balanceMeta}>
                About {formatUsd(wallet.pricing.estPerHourAudioUsd, { showSubCent: true })} per
                hour of audio • Public episodes other listeners already have cost half
              </Text>
            </View>
          </View>

          {walletInvalid ? (
            <View
              style={[
                styles.warningBanner,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.warning,
                },
              ]}
            >
              <Ionicons name="warning-outline" size={18} color={theme.colors.warning} />
              <Text style={[styles.warningBannerText, { color: theme.colors.text }]}>
                {"Your recovery key wasn't recognized. Restore a valid key or remove it."}
              </Text>
            </View>
          ) : null}

          {/* STORE PACKS (App Store on iOS, Google Play on Android) */}
          {appStoreCredits.enabled ? (
            <AppStoreCreditsSection
              theme={theme}
              storeLabels={storeLabels}
              perHourUsd={wallet.pricing.estPerHourAudioUsd}
              hasRecoveryKey={Boolean(wallet.creditKey)}
              restoreBusy={restoreBusy}
            />
          ) : null}

          {appStoreCredits.enabled ? (
            <Text
              style={[styles.paymentHeading, { color: theme.colors.text }]}
              accessibilityRole="header"
            >
              Pay with Lightning
            </Text>
          ) : null}

              {/* SETTLED CONFIRMATION */}
              {phase === 'settled' ? (
            <View
              style={[
                styles.panel,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.accent,
                },
              ]}
            >
              <View style={styles.settledHeader}>
                <View
                  style={[
                    styles.settledIconCircle,
                    { backgroundColor: theme.colors.accent },
                  ]}
                >
                  <Ionicons name="checkmark" size={26} color={theme.colors.accentText} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.panelTitle, { color: theme.colors.text }]}>
                    +{formatUsd(lastSettledAmountUsd)} Credits Added!
                  </Text>
                  <Text style={[styles.panelSubtext, { color: theme.colors.textSecondary }]}>
                    New balance: {formatUsdFromMicros(wallet.balanceMicros)}. Your episodes can
                    now get notes and transcripts automatically.
                  </Text>
                </View>
              </View>

              {wallet.creditKey ? (
                <TouchableOpacity
                  style={[
                    styles.secondaryBtn,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surfaceElevated,
                      marginTop: 12,
                    },
                  ]}
                  onPress={() =>
                    copyTextSafe(
                      wallet.creditKey!,
                      'backupKey',
                      'Spruce Recovery Key'
                    )
                  }
                >
                  <Ionicons
                    name={copiedKey === 'backupKey' ? 'checkmark' : 'key-outline'}
                    size={16}
                    color={theme.colors.accent}
                  />
                  <Text chrome style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                    {copiedKey === 'backupKey'
                      ? 'Recovery Key Copied'
                      : 'Copy Recovery Key'}
                  </Text>
                </TouchableOpacity>
              ) : null}

              <View style={[styles.inlineActionRow, { marginTop: 12 }]}>
                <TouchableOpacity
                  style={[
                    styles.secondaryBtn,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surfaceElevated,
                    },
                  ]}
                  onPress={resetToPackPicker}
                >
                  <Text chrome style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                    Add More
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    styles.primaryBtn,
                    { flex: 1, marginTop: 0, backgroundColor: theme.colors.accent },
                  ]}
                  onPress={onClose}
                  activeOpacity={0.85}
                >
                  <Text chrome style={[styles.primaryBtnText, { color: theme.colors.accentText }]}>
                    Done
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : null}

          {/* PACK SELECTION */}
          {phase === 'select_pack' ? (
            <View
              style={[
                styles.panel,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.panelTitle, { color: theme.colors.text }]}>
                Add Credits
              </Text>
              <Text style={[styles.panelSubtext, { color: theme.colors.textSecondary }]}>
                Pay only for what you use. Public episodes other listeners already have cost
                half as much.
              </Text>

              <View style={[styles.packGrid, chipFactor > 1 ? styles.packGridRaised : null]}>
                {packs.map((amt) => {
                  const active = !customUsdText.trim() && selectedUsd === amt;
                  const rate =
                    wallet.pricing.estPerHourAudioUsd || DEFAULT_NOTES_PRICING.estPerHourAudioUsd;
                  const hours = Math.max(1, Math.floor(amt / rate));
                  return (
                    <TouchableOpacity
                      key={amt}
                      activeOpacity={0.75}
                      onPress={() => {
                        setSelectedUsd(amt);
                        setCustomUsdText('');
                        hapticSelection();
                      }}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      accessibilityLabel={`${formatUsd(amt)} in credits, about ${hours} ${hours === 1 ? 'hour' : 'hours'} of notes`}
                      style={[
                        styles.packChip,
                        chipFactor > 1 ? { flexBasis: PACK_CHIP_MIN_WIDTH * chipFactor } : null,
                        {
                          backgroundColor: active
                            ? theme.colors.accentSubtle
                            : theme.colors.surfaceElevated,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        chrome
                        style={[
                          styles.packChipAmount,
                          { color: active ? theme.colors.accent : theme.colors.text },
                        ]}
                      >
                        ${amt}
                      </Text>
                      <Text
                        chrome
                        style={[styles.packChipHint, { color: theme.colors.textSecondary }]}
                      >
                        ~{hours}h
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              <View style={styles.customRow}>
                <Text chrome style={[styles.customLabel, { color: theme.colors.textSecondary }]}>
                  Custom ({topupRangeLabel}):
                </Text>
                <TextInput
                  value={customUsdText}
                  onChangeText={setCustomUsdText}
                  keyboardType="decimal-pad"
                  placeholder="e.g. 15"
                  placeholderTextColor={theme.colors.textTertiary}
                  accessibilityLabel={`Custom amount in dollars, ${topupRangeLabel}`}
                  style={[
                    styles.customInput,
                    {
                      color: theme.colors.text,
                      backgroundColor: theme.colors.surfaceElevated,
                      borderColor: customAmountError
                        ? theme.colors.destructive
                        : customUsdText.trim()
                          ? theme.colors.accent
                          : theme.colors.border,
                    },
                  ]}
                />
              </View>
              {customAmountError ? (
                <Text
                  style={[styles.customErrorText, { color: theme.colors.destructive }]}
                  accessibilityLiveRegion="polite"
                >
                  {customAmountError}
                </Text>
              ) : null}

              <Text style={[styles.estLine, { color: theme.colors.textSecondary }]}>
                {formatUsd(effectiveAmountUsd)} lasts a long time — covers roughly{' '}
                <Text style={{ color: theme.colors.text, fontWeight: '700' }}>
                  {estHoursForPack}+ hours
                </Text>{' '}
                of notes, transcripts, and podcast archiving.
              </Text>

              <TouchableOpacity
                style={[
                  styles.primaryBtn,
                  { backgroundColor: theme.colors.accent },
                  customAmountError ? styles.primaryBtnDisabled : null,
                ]}
                onPress={startLightningTopup}
                disabled={Boolean(customAmountError)}
                activeOpacity={0.85}
                accessibilityRole="button"
                accessibilityState={{ disabled: Boolean(customAmountError) }}
                accessibilityLabel={`Add ${formatUsd(effectiveAmountUsd)} in credits with Lightning`}
              >
                <Ionicons name="flash" size={19} color={theme.colors.accentText} />
                <Text chrome style={[styles.primaryBtnText, { color: theme.colors.accentText }]}>
                  Add {formatUsd(effectiveAmountUsd)} with Lightning
                </Text>
              </TouchableOpacity>
            </View>
          ) : null}

          {/* LOADING INVOICE */}
          {phase === 'loading_invoice' ? (
            <View
              style={[
                styles.panel,
                styles.centeredPanel,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <ActivityIndicator size="large" color={theme.colors.accent} />
              <Text style={[styles.panelTitle, { color: theme.colors.text, marginTop: 12 }]}>
                Getting the latest Lightning quote…
              </Text>
              <Text
                style={[
                  styles.panelSubtext,
                  { color: theme.colors.textSecondary, textAlign: 'center' },
                ]}
              >
                Preparing your {formatUsd(effectiveAmountUsd)} top-up…
              </Text>
            </View>
          ) : null}

          {/* INVOICE READY */}
          {phase === 'invoice_ready' && invoice ? (
            <View
              style={[
                styles.panel,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <View style={styles.invoiceQuoteBox}>
                <Text style={[styles.invoiceSats, { color: theme.colors.text }]}>
                  {formatSatsAmount(invoice.amountSats)}
                </Text>
                <Text style={[styles.invoiceUsdMeta, { color: theme.colors.textSecondary }]}>
                  {formatUsd(invoice.amountUsd)} in credits • Expires in{' '}
                  {formatCountdown(remainingMs)}
                </Text>
              </View>

              <TouchableOpacity
                style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
                onPress={handlePayWithWallet}
                activeOpacity={0.85}
              >
                <Ionicons name="flash" size={19} color={theme.colors.accentText} />
                <Text chrome style={[styles.primaryBtnText, { color: theme.colors.accentText }]}>
                  Pay with Lightning Wallet
                </Text>
              </TouchableOpacity>

              <View
                style={[
                  styles.statusBanner,
                  {
                    backgroundColor: theme.colors.surfaceElevated,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <ActivityIndicator color={theme.colors.accent} size="small" />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.statusTitle, { color: theme.colors.text }]}>
                    {invoiceStatus === 'Processing'
                      ? 'Payment detected — confirming…'
                      : 'Waiting for Lightning settlement…'}
                  </Text>
                  <Text style={[styles.statusSub, { color: theme.colors.textSecondary }]}>
                    Your credits are added automatically as soon as payment goes through.
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={() => checkInvoiceStatus(true)}
                  disabled={checkingNow}
                  style={[
                    styles.miniCheckBtn,
                    { borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={[styles.miniCheckText, { color: theme.colors.accent }]}>
                    {checkingNow ? '…' : 'Check'}
                  </Text>
                </TouchableOpacity>
              </View>

              {walletHint ? (
                <Text style={[styles.hintText, { color: theme.colors.warning }]}>
                  {walletHint}
                </Text>
              ) : null}

              <View style={styles.inlineActionRow}>
                <TouchableOpacity
                  style={[
                    styles.secondaryBtn,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surfaceElevated,
                    },
                  ]}
                  onPress={() =>
                    copyTextSafe(
                      invoice.bolt11,
                      'bolt11',
                      'Spruce Lightning Invoice'
                    )
                  }
                >
                  <Ionicons
                    name={copiedKey === 'bolt11' ? 'checkmark' : 'copy-outline'}
                    size={16}
                    color={theme.colors.accent}
                  />
                  <Text chrome style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                    {copiedKey === 'bolt11' ? 'Copied Invoice' : 'Copy Invoice'}
                  </Text>
                </TouchableOpacity>

                {invoice.checkoutLink ? (
                  <TouchableOpacity
                    style={[
                      styles.secondaryBtn,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surfaceElevated,
                      },
                    ]}
                    onPress={handleOpenCheckoutQr}
                  >
                    <Ionicons name="qr-code-outline" size={16} color={theme.colors.accent} />
                    <Text chrome style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                      Checkout QR
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              <TouchableOpacity
                onPress={() => setShowInvoiceDetails((v) => !v)}
                style={styles.textLinkBtn}
              >
                <Text style={[styles.textLink, { color: theme.colors.textSecondary }]}>
                  {showInvoiceDetails ? 'Hide payment code' : 'Show payment code'}
                </Text>
              </TouchableOpacity>

              {showInvoiceDetails ? (
                <Text
                  selectable
                  style={[
                    styles.monoBox,
                    {
                      color: theme.colors.textSecondary,
                      backgroundColor: theme.colors.surfaceElevated,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  {invoice.bolt11}
                </Text>
              ) : null}

              <TouchableOpacity onPress={resetToPackPicker} style={styles.textLinkBtn}>
                <Text style={[styles.textLink, { color: theme.colors.accent }]}>
                  Change amount
                </Text>
              </TouchableOpacity>
            </View>
          ) : null}

          {/* EXPIRED / ERROR / NOT CONFIGURED */}
          {phase === 'invoice_expired' ||
          phase === 'error' ||
          phase === 'other_wallet' ||
          phase === 'not_configured' ? (
            <View
              style={[
                styles.panel,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.panelTitle, { color: theme.colors.text }]}>
                {phase === 'invoice_expired'
                  ? 'Lightning Quote Expired'
                  : phase === 'not_configured'
                    ? 'Top-Ups Are Almost Ready'
                    : phase === 'other_wallet'
                      ? 'Payment Received on Another Key'
                      : "Couldn't Load Top-Up"}
              </Text>
              <Text style={[styles.panelSubtext, { color: theme.colors.textSecondary }]}>
                {phase === 'invoice_expired'
                  ? 'Lightning quotes expire after 15 minutes so the price stays accurate. If you just paid, tap Check Payment Status first; otherwise get a fresh quote.'
                  : phase === 'not_configured'
                    ? 'Top-ups are almost ready. Your existing notes, search, and exports keep working in the meantime.'
                    : errorMessage || 'Please check your connection and try again.'}
              </Text>
              {phase === 'invoice_expired' && invoice ? (
                <TouchableOpacity
                  disabled={checkingNow}
                  style={[
                    styles.secondaryBtn,
                    {
                      marginTop: 12,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surfaceElevated,
                    },
                  ]}
                  onPress={() => checkInvoiceStatus(true, false)}
                >
                  <Ionicons name="refresh" size={16} color={theme.colors.accent} />
                  <Text chrome style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                    {checkingNow ? 'Checking Settlement…' : 'Check Payment Status'}
                  </Text>
                </TouchableOpacity>
              ) : null}
              {walletHint ? (
                <Text style={[styles.hintText, { color: theme.colors.warning }]}>
                  {walletHint}
                </Text>
              ) : null}
              <View style={[styles.inlineActionRow, { marginTop: 14 }]}>
                <TouchableOpacity
                  style={[
                    styles.secondaryBtn,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surfaceElevated,
                    },
                  ]}
                  onPress={resetToPackPicker}
                >
                  <Text chrome style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                    Back
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    styles.primaryBtn,
                    { flex: 1, marginTop: 0, backgroundColor: theme.colors.accent },
                  ]}
                  onPress={startLightningTopup}
                >
                  <Text chrome style={[styles.primaryBtnText, { color: theme.colors.accentText }]}>
                    Try Again
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : null}

          {/* PERMANENT OWNERSHIP & PRIVACY PROMISE */}
          <View
            style={[
              styles.promiseCard,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <View style={styles.promiseRow}>
              <Ionicons name="document-text-outline" size={18} color={theme.colors.accent} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.promiseTitle, { color: theme.colors.text }]}>
                  Keep Your Notes Forever
                </Text>
                <Text style={[styles.promiseBody, { color: theme.colors.textSecondary }]}>
                  Every note and transcript is saved on your device and included in your regular
                  device backup. Even at $0.00, everything you already have — and search — stays
                  yours forever.
                </Text>
              </View>
            </View>

            <View style={[styles.promiseRow, { marginTop: 12 }]}>
              <Ionicons name="shield-checkmark-outline" size={18} color={theme.colors.accent} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.promiseTitle, { color: theme.colors.text }]}>
                  No Accounts, No Tracking
                </Text>
                <Text style={[styles.promiseBody, { color: theme.colors.textSecondary }]}>
                  No email and no login. Your balance is tied only to a private Recovery Key.
                </Text>
              </View>
            </View>

            <View style={[styles.promiseRow, { marginTop: 12 }]}>
              <Ionicons name="lock-closed-outline" size={18} color={theme.colors.accent} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.promiseTitle, { color: theme.colors.text }]}>
                  Private Feeds Work Too
                </Text>
                <Text style={[styles.promiseBody, { color: theme.colors.textSecondary }]}>
                  For Notes and Archive, Spruce sends the episode&apos;s audio or video link, which can
                  include your personal access code, but not your saved password. Files that need
                  that password can&apos;t be processed. To leave out the feeds Spruce recognizes as
                  private, turn on Skip Private / Authenticated Feeds in Notes &amp; Transcripts
                  settings.
                </Text>
              </View>
            </View>
          </View>

          {/* BACKUP / RESTORE ANONYMOUS CREDIT KEY */}
          <View
            style={[
              styles.panel,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <TouchableOpacity
              onPress={() => setShowKeyPanel((v) => !v)}
              style={styles.accordionHeader}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
                <Ionicons name="key-outline" size={18} color={theme.colors.accent} />
                <Text style={[styles.accordionTitle, { color: theme.colors.text }]}>
                  Backup & Restore Credits
                </Text>
              </View>
              <Ionicons
                name={showKeyPanel ? 'chevron-up' : 'chevron-down'}
                size={18}
                color={theme.colors.textSecondary}
              />
            </TouchableOpacity>

            {showKeyPanel ? (
              <View style={{ marginTop: 12 }}>
                <Text
                  style={[styles.panelSubtext, { color: theme.colors.textSecondary, marginTop: 0 }]}
                >
                  Your credits are backed up automatically with your{' '}
                  {Platform.OS === 'ios' ? 'iCloud Backup' : 'Android device backup'}. To use the
                  same credits on another phone or tablet, copy your private
                  Recovery Key here and paste it there. Keep it private — anyone with the key can
                  spend your credits.
                </Text>
                {wallet.creditKey ? (
                  <View
                    style={[
                      styles.keyDisplayCard,
                      {
                        backgroundColor: theme.colors.surfaceElevated,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={[styles.metaLabel, { color: theme.colors.textSecondary }]}>
                      Your Recovery Key
                    </Text>
                    <Text
                      selectable
                      style={[styles.monoPreview, { color: theme.colors.text }]}
                    >
                      Ending in …{wallet.creditKey.slice(-6)}
                    </Text>
                    <View style={[styles.inlineActionRow, { marginTop: 10 }]}>
                      <TouchableOpacity
                        style={[
                          styles.secondaryBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface,
                          },
                        ]}
                        onPress={() =>
                          copyTextSafe(
                            wallet.creditKey!,
                            'walletKey',
                            'Spruce Recovery Key'
                          )
                        }
                      >
                        <Ionicons
                          name={copiedKey === 'walletKey' ? 'checkmark' : 'copy-outline'}
                          size={15}
                          color={theme.colors.accent}
                        />
                        <Text chrome style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                          {copiedKey === 'walletKey' ? 'Copied' : 'Copy Key'}
                        </Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        style={[
                          styles.secondaryBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface,
                          },
                        ]}
                        onPress={handleDisconnectKey}
                      >
                        <Ionicons
                          name="unlink-outline"
                          size={15}
                          color={theme.colors.destructive}
                        />
                        <Text
                          chrome
                          style={[
                            styles.secondaryBtnText,
                            { color: theme.colors.destructive },
                          ]}
                        >
                          Remove
                        </Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ) : null}

                <Text
                  style={[
                    styles.metaLabel,
                    { color: theme.colors.textSecondary, marginTop: wallet.creditKey ? 14 : 0 },
                  ]}
                >
                  Restore Credits from Another Device
                </Text>
                <View style={styles.restoreRow}>
                  <TextInput
                    value={restoreKeyInput}
                    onChangeText={setRestoreKeyInput}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="Paste your Recovery Key"
                    placeholderTextColor={theme.colors.textTertiary}
                    style={[
                      styles.restoreInput,
                      {
                        color: theme.colors.text,
                        backgroundColor: theme.colors.surfaceElevated,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  />
                  <TouchableOpacity
                    disabled={restoreBusy}
                    onPress={handleRestoreKey}
                    style={[
                      styles.restoreSubmitBtn,
                      { backgroundColor: theme.colors.accent },
                    ]}
                  >
                    {restoreBusy ? (
                      <ActivityIndicator size="small" color={theme.colors.accentText} />
                    ) : (
                      <Text
                        style={{
                          color: theme.colors.accentText,
                          fontWeight: '700',
                          fontSize: 13.5,
                        }}
                      >
                        Restore
                      </Text>
                    )}
                  </TouchableOpacity>
                </View>

                {restoreError ? (
                  <Text
                    style={{
                      color: theme.colors.destructive,
                      fontSize: 12.5,
                      marginTop: 6,
                    }}
                  >
                    {restoreError}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
  );
}

function noticeColor(tone: AppStoreNoticeTone, theme: PineTheme): string {
  if (tone === 'success') return theme.colors.accent;
  if (tone === 'warning') return theme.colors.warning;
  return theme.colors.text;
}

/**
 * Native store credit packs (App Store on iOS, Google Play on Android). Each card is titled with
 * the store's own name and shows its localized price beside the US-dollar credit it adds.
 */
function AppStoreCreditsSection({
  theme,
  storeLabels,
  perHourUsd,
  hasRecoveryKey,
  restoreBusy,
}: {
  theme: PineTheme;
  storeLabels: StoreLabels;
  /** The wallet's estimated cost of one hour of notes, as the Lightning packs use it. */
  perHourUsd: number;
  hasRecoveryKey: boolean;
  /** A Recovery Key restore is running: no key may be made, and no purchase start, meanwhile. */
  restoreBusy: boolean;
}) {
  const catalog = useAppStoreCredits((s) => s.catalog);
  const products = useAppStoreCredits((s) => s.products);
  const busy = useAppStoreCredits((s) => s.busy);
  const notice = useAppStoreCredits((s) => s.notice);
  const awaitingKey = useAppStoreCredits((s) => s.awaitingKeyIds.length > 0);
  // Paid purchases come first: a key made for a new one would take their credits.
  const waitingForKey = awaitingKey && !hasRecoveryKey;

  const buy = useCallback((productId: string) => {
    hapticImpact(Haptics.ImpactFeedbackStyle.Medium);
    appStoreCredits.purchase(productId).catch(() => {});
  }, []);

  return (
    <>
      <Text
        style={[styles.paymentHeading, { color: theme.colors.text }]}
        accessibilityRole="header"
      >
        {storeLabels.payWithHeading}
      </Text>
      <View
        style={[
          styles.panel,
          styles.storePanel,
          { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
        ]}
      >
        {catalog === 'loading' && products.length === 0 ? (
          <ActivityIndicator
            color={theme.colors.accent}
            accessibilityLabel={storeLabels.loadingPricesLabel}
          />
        ) : null}
        {catalog === 'unavailable' ? (
          <Text style={[styles.storeBody, { color: theme.colors.textSecondary }]}>
            {storeLabels.unavailableText}
          </Text>
        ) : null}
        {waitingForKey ? (
          <AppStoreAwaitingKeyNotice
            theme={theme}
            storeLabels={storeLabels}
            creatingKey={busy?.action === 'new_key'}
            disabled={busy !== null || restoreBusy}
          />
        ) : null}
        {products.map((product) => (
          <AppStorePackCard
            key={product.id}
            theme={theme}
            displayName={product.displayName}
            creditLabel={appStorePackCreditLabel(product.id)}
            displayPrice={product.displayPrice}
            estimate={appStorePackEstimate(product.id, perHourUsd)}
            purchaseSheetHint={storeLabels.purchaseSheetHint}
            busy={busy?.action === 'purchase' && busy.productId === product.id}
            disabled={busy !== null || restoreBusy || waitingForKey}
            onBuy={() => buy(product.id)}
          />
        ))}
        {notice ? (
          <Text style={[styles.storeBody, { color: noticeColor(notice.tone, theme) }]}>
            {notice.text}
          </Text>
        ) : null}
        {products.length > 0 ? (
          <Text style={[styles.storeFootnote, { color: theme.colors.textSecondary }]}>
            {storeLabels.privacyText}
          </Text>
        ) : null}
      </View>
    </>
  );
}

/** A paid purchase found no Recovery Key on this device: restore one, or make a new one. */
function AppStoreAwaitingKeyNotice({
  theme,
  storeLabels,
  creatingKey,
  disabled,
}: {
  theme: PineTheme;
  storeLabels: StoreLabels;
  creatingKey: boolean;
  disabled: boolean;
}) {
  return (
    <View
      style={[
        styles.storeCard,
        styles.storeAwaitingCard,
        { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.warning },
      ]}
    >
      <Text style={[styles.storeBody, { color: theme.colors.text }]}>
        {storeLabels.awaitingKeyText}
      </Text>
      <TouchableOpacity
        style={[
          styles.storeBuyBtn,
          { backgroundColor: theme.colors.accent },
          disabled && !creatingKey ? styles.primaryBtnDisabled : null,
        ]}
        onPress={() => appStoreCredits.addWaitingPurchasesToNewKey().catch(() => {})}
        disabled={disabled}
        activeOpacity={0.85}
        accessibilityRole="button"
        accessibilityLabel={storeLabels.newKeyAction}
        accessibilityHint="Creates a new Recovery Key on this device and adds the waiting credits to it."
        accessibilityState={{ disabled, busy: creatingKey }}
      >
        {creatingKey ? (
          <ActivityIndicator size="small" color={theme.colors.accentText} />
        ) : (
          <Text chrome style={[styles.storeBuyText, { color: theme.colors.accentText }]}>
            {storeLabels.newKeyAction}
          </Text>
        )}
      </TouchableOpacity>
    </View>
  );
}

function AppStorePackCard({
  theme,
  displayName,
  creditLabel,
  displayPrice,
  estimate,
  purchaseSheetHint,
  busy,
  disabled,
  onBuy,
}: {
  theme: PineTheme;
  displayName: string;
  creditLabel: string | null;
  displayPrice: string;
  estimate: string | null;
  purchaseSheetHint: string;
  busy: boolean;
  disabled: boolean;
  onBuy: () => void;
}) {
  return (
    <View
      style={[
        styles.storeCard,
        { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border },
      ]}
    >
      <View style={styles.storeCardText}>
        <Text style={[styles.storeCardTitle, { color: theme.colors.text }]}>{displayName}</Text>
        <View style={styles.storeCardAmounts}>
          <Text style={[styles.storeCardPrice, { color: theme.colors.textSecondary }]}>
            {displayPrice}
          </Text>
          {creditLabel ? (
            <Text style={[styles.storeCardCredit, { color: theme.colors.text }]}>{creditLabel}</Text>
          ) : null}
        </View>
        {estimate ? (
          <Text style={[styles.storeCardEstimate, { color: theme.colors.textSecondary }]}>
            {estimate}
          </Text>
        ) : null}
      </View>
      <TouchableOpacity
        style={[
          styles.storeBuyBtn,
          { backgroundColor: theme.colors.accent },
          disabled && !busy ? styles.primaryBtnDisabled : null,
        ]}
        onPress={onBuy}
        disabled={disabled}
        activeOpacity={0.85}
        accessibilityRole="button"
        accessibilityLabel={[`Add Credit, ${displayName}`, displayPrice, creditLabel, estimate]
          .filter(Boolean)
          .join(', ')}
        accessibilityHint={purchaseSheetHint}
        accessibilityState={{ disabled, busy }}
      >
        {busy ? (
          <ActivityIndicator size="small" color={theme.colors.accentText} />
        ) : (
          <Text chrome style={[styles.storeBuyText, { color: theme.colors.accentText }]}>Add Credit</Text>
        )}
      </TouchableOpacity>
    </View>
  );
}

/** A Lightning amount chip's narrowest width at 100%, enough for "$100"; grows with its text. */
const PACK_CHIP_MIN_WIDTH = 52;

/** A store card's product name, price and credit never get narrower than this. */
const STORE_CARD_TEXT_MIN_WIDTH = 140;

/** Backwards-compatible alias per #74. */
export const NotesPaywallModal = NotesCreditsModal;

const styles = StyleSheet.create({
  container: { flex: 1 },
  warningBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  warningBannerText: { flex: 1, fontSize: 14, lineHeight: 19 },
  scrollContent: { paddingHorizontal: 16, gap: 14 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  // Shrinks before the close button can leave the screen.
  channelBadge: {
    flexShrink: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  channelBadgeText: {
    fontSize: 12,
    fontWeight: '700',
  },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroCard: {
    backgroundColor: HERO_CARD_BG,
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: HERO_CARD_BORDER,
    gap: 14,
  },
  heroLogoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  heroTitleCol: { flex: 1 },
  heroTitle: {
    color: HERO_CARD_TEXT,
    fontSize: 20,
    fontWeight: '800',
  },
  heroSubtitle: {
    color: HERO_CARD_SUBTEXT,
    fontSize: 12.5,
    marginTop: 2,
    lineHeight: 17,
  },
  balanceBox: {
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderRadius: 12,
    padding: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: HERO_CARD_BORDER,
  },
  balanceHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  balanceCaption: {
    color: HERO_CARD_SUBTEXT,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.6,
  },
  refreshMiniBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 2,
    paddingHorizontal: 6,
  },
  refreshMiniText: {
    color: HERO_CARD_SUBTEXT,
    fontSize: 12,
    fontWeight: '600',
  },
  balanceAmount: {
    color: '#FFFFFF',
    fontSize: 32,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
    marginTop: 4,
  },
  balanceMeta: {
    color: HERO_CARD_SUBTEXT,
    fontSize: 11.5,
    marginTop: 6,
    lineHeight: 16,
  },
  panel: {
    borderRadius: 14,
    padding: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  centeredPanel: {
    alignItems: 'center',
    paddingVertical: 28,
  },
  panelTitle: {
    fontSize: 16.5,
    fontWeight: '700',
  },
  panelSubtext: {
    fontSize: 13,
    lineHeight: 18,
    marginTop: 4,
  },
  packGrid: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 14,
  },
  // Only while Text Size raises the chips: a chip that no longer fits moves to the next row.
  packGridRaised: { flexWrap: 'wrap' },
  packChip: {
    flex: 1,
    borderRadius: 10,
    borderWidth: 1.2,
    paddingVertical: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  packChipAmount: {
    fontSize: 17,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  packChipHint: {
    fontSize: 11,
    marginTop: 2,
    fontVariant: ['tabular-nums'],
  },
  customRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 12,
  },
  customLabel: { fontSize: 13, fontWeight: '500' },
  customInput: {
    flex: 1,
    minHeight: 38,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 14,
    fontVariant: ['tabular-nums'],
  },
  customErrorText: { fontSize: 12.5, marginTop: 6 },
  estLine: {
    fontSize: 12.5,
    lineHeight: 17,
    marginTop: 12,
  },
  primaryBtn: {
    marginTop: 14,
    borderRadius: 11,
    minHeight: 46,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  primaryBtnDisabled: { opacity: 0.45 },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: '800',
  },
  secondaryBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  secondaryBtnText: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  inlineActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 12,
  },
  invoiceQuoteBox: {
    alignItems: 'center',
    paddingVertical: 6,
  },
  invoiceSats: {
    fontSize: 26,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  invoiceUsdMeta: {
    fontSize: 13,
    marginTop: 4,
    fontVariant: ['tabular-nums'],
  },
  statusBanner: {
    marginTop: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  statusTitle: { fontSize: 13.5, fontWeight: '700' },
  statusSub: { fontSize: 12, marginTop: 2, lineHeight: 16 },
  miniCheckBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  miniCheckText: { fontSize: 12.5, fontWeight: '700' },
  hintText: { fontSize: 12.5, lineHeight: 17, marginTop: 10 },
  textLinkBtn: { alignItems: 'center', paddingVertical: 8, marginTop: 4 },
  textLink: { fontSize: 13, fontWeight: '600' },
  monoBox: {
    fontSize: 11,
    fontFamily: PINE_MONO_FONT,
    padding: 10,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 4,
  },
  settledHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  settledIconCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  promiseCard: {
    borderRadius: 14,
    padding: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  promiseRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  promiseTitle: {
    fontSize: 14,
    fontWeight: '700',
  },
  promiseBody: {
    fontSize: 12.5,
    lineHeight: 17,
    marginTop: 2,
  },
  accordionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  accordionTitle: {
    fontSize: 14.5,
    fontWeight: '700',
  },
  keyDisplayCard: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
  metaLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  monoPreview: {
    fontSize: 13,
    fontFamily: PINE_MONO_FONT,
    marginTop: 4,
  },
  restoreRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 8,
  },
  restoreInput: {
    flex: 1,
    minHeight: 40,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 13.5,
    fontFamily: PINE_MONO_FONT,
  },
  restoreSubmitBtn: {
    paddingHorizontal: 16,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // A payment heading sits closer to its own section than to the one above it.
  paymentHeading: {
    ...PINE_TYPOGRAPHY.screenHeader,
    marginTop: 6,
    marginBottom: -6,
    paddingHorizontal: 4,
  },
  storePanel: { gap: 10 },
  // Wraps: the buy button moves under the product before its name and price get squeezed.
  storeCard: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 12,
    paddingHorizontal: 14,
  },
  storeCardText: { flex: 1, minWidth: STORE_CARD_TEXT_MIN_WIDTH },
  storeCardAmounts: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: 8,
    rowGap: 2,
  },
  storeAwaitingCard: { flexDirection: 'column', alignItems: 'stretch' },
  storeCardTitle: { ...PINE_TYPOGRAPHY.rowTitle, ...PINE_TYPOGRAPHY.tabular },
  storeCardPrice: { fontSize: 15, ...PINE_TYPOGRAPHY.tabular },
  storeCardCredit: { fontSize: 15, fontWeight: '600', ...PINE_TYPOGRAPHY.tabular },
  storeCardEstimate: { fontSize: 13, marginTop: 2, ...PINE_TYPOGRAPHY.tabular },
  storeBuyBtn: {
    minHeight: 44,
    minWidth: 112,
    borderRadius: 22,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  storeBuyText: { fontSize: 15, fontWeight: '600' },
  storeBody: { fontSize: 15, lineHeight: 20 },
  storeFootnote: { fontSize: 12, lineHeight: 16 },
});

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
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { DARK_THEME, PineTheme } from '../theme/theme';
import { PineLogo } from './PineLogo';
import {
  buildLightningPaymentUri,
  checkUnlockServerHealth,
  DistributionChannel,
  formatCountdown,
  formatReceiptCode,
  formatSatsAmount,
  getDistributionChannel,
  getUnlockApiUrl,
  pollUnlockInvoiceStatus,
  requestUnlockInvoice,
  restoreUnlockPurchase,
  savePersistedUnlockReceipt,
  truncateMiddle,
  UNLOCK_POLL_INTERVAL_MS,
  UNLOCK_PRICE_USD,
  UnlockApiError,
  UnlockInvoice,
  UnlockInvoiceStatus,
  UnlockReceipt,
} from '../engine/unlock/zapstoreUnlock';

const PINE_DARK_BG = '#0D2B1D';
const PINE_LIGHTNING_GREEN = '#1DB954';
const PINE_LIGHTNING_GREEN_DARK = '#169644';
const PINE_HERO_BORDER = '#1E4D36';
const PINE_HERO_TEXT = '#F2F7F4';
const PINE_HERO_SUBTEXT = '#B9D6C5';

export interface ZapstoreUnlockModalProps {
  visible: boolean;
  theme?: PineTheme;
  channel?: DistributionChannel;
  apiBaseUrl?: string;
  existingReceipt?: UnlockReceipt | null;
  dismissible?: boolean;
  isPreview?: boolean;
  onUnlocked: (receipt: UnlockReceipt) => void;
  onClose?: () => void;
}

type ModalPhase =
  | 'loading'
  | 'not_configured'
  | 'ready'
  | 'expired'
  | 'error'
  | 'unlocked';

/**
 * Zapstore $2.99-in-sats Lightning Unlock modal powered by BTCPay Server
 * via Spruce's stateless proxy (`https://spruceapp.fm/api/unlock`).
 *
 * - 1-tap universal `lightning:<bolt11>` wallet launch (Zeus, Phoenix, Alby Go,
 *   Primal, Breez, Strike, Cash App, Wallet of Satoshi, etc.)
 * - Copyable BOLT11 invoice + expandable BTCPay checkout QR fallback
 * - Live settlement polling + instant foreground re-check on return from wallet
 * - Restore Previous Unlock via BTCPay Invoice ID or `PINE1...` Receipt Code
 * - Graceful `configured: false` notice while BTCPay store setup is in progress
 */
export function ZapstoreUnlockModal({
  visible,
  theme = DARK_THEME,
  channel,
  apiBaseUrl,
  existingReceipt = null,
  dismissible = false,
  isPreview = false,
  onUnlocked,
  onClose,
}: ZapstoreUnlockModalProps) {
  const insets = useSafeAreaInsets();
  const resolvedApiUrl = useMemo(() => getUnlockApiUrl(apiBaseUrl), [apiBaseUrl]);
  const resolvedChannel = useMemo(
    () => channel ?? getDistributionChannel(),
    [channel]
  );

  const [phase, setPhase] = useState<ModalPhase>(
    existingReceipt ? 'unlocked' : 'loading'
  );
  const [invoice, setInvoice] = useState<UnlockInvoice | null>(null);
  const [invoiceStatus, setInvoiceStatus] = useState<UnlockInvoiceStatus>('New');
  const [receipt, setReceipt] = useState<UnlockReceipt | null>(existingReceipt);
  const [priceUsd, setPriceUsd] = useState<number>(UNLOCK_PRICE_USD);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [walletHint, setWalletHint] = useState<string | null>(null);
  const [remainingMs, setRemainingMs] = useState<number>(0);

  const [showInvoiceDetails, setShowInvoiceDetails] = useState<boolean>(false);
  const [showRestorePanel, setShowRestorePanel] = useState<boolean>(false);
  const [restoreInput, setRestoreInput] = useState<string>('');
  const [restoreBusy, setRestoreBusy] = useState<boolean>(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [checkingNow, setCheckingNow] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const mountedRef = useRef<boolean>(true);
  const visibleRef = useRef<boolean>(visible);
  visibleRef.current = visible;
  const loadSeqRef = useRef<number>(0);
  const pollInFlightRef = useRef<boolean>(false);
  const consecutivePollErrorsRef = useRef<number>(0);
  const pollBackoffUntilRef = useRef<number>(0);
  const expiryCheckFiredRef = useRef<boolean>(false);
  const wasVisibleRef = useRef<boolean>(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const invoiceRef = useRef<UnlockInvoice | null>(null);
  const receiptRef = useRef<UnlockReceipt | null>(existingReceipt);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    invoiceRef.current = invoice;
  }, [invoice]);

  useEffect(() => {
    receiptRef.current = receipt;
  }, [receipt]);

  useEffect(() => {
    if (existingReceipt) {
      setReceipt(existingReceipt);
      setPhase('unlocked');
    }
  }, [existingReceipt]);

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
          Haptics.notificationAsync(
            Haptics.NotificationFeedbackType.Success
          ).catch(() => {});
          flashCopied(key);
          return;
        }
      } catch {
        // Fall through to share sheet
      }

      try {
        await Share.share({ title: shareTitle, message: text });
      } catch {
        // User cancelled share
      }
    },
    [flashCopied]
  );

  const completeUnlock = useCallback(
    async (settledReceipt: UnlockReceipt) => {
      const normalized: UnlockReceipt = {
        ...settledReceipt,
        amountSats:
          settledReceipt.amountSats > 0
            ? settledReceipt.amountSats
            : invoiceRef.current?.amountSats ?? 0,
      };

      if (!isPreview) {
        try {
          await savePersistedUnlockReceipt(normalized);
        } catch {
          // Non-fatal: still unlock in memory and notify parent
        }
      }

      if (!mountedRef.current) return;
      setReceipt(normalized);
      setInvoiceStatus('Settled');
      setPhase('unlocked');
      setErrorMessage(null);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
        () => {}
      );
      onUnlocked(normalized);
    },
    [isPreview, onUnlocked]
  );

  const loadNewInvoice = useCallback(async () => {
    if (!mountedRef.current || !visibleRef.current) return;
    const reqSeq = ++loadSeqRef.current;
    invoiceRef.current = null;
    consecutivePollErrorsRef.current = 0;
    pollBackoffUntilRef.current = 0;
    expiryCheckFiredRef.current = false;
    setPhase('loading');
    setErrorMessage(null);
    setWalletHint(null);
    setInvoice(null);
    setInvoiceStatus('New');

    try {
      const health = await checkUnlockServerHealth(resolvedApiUrl);
      if (!mountedRef.current || !visibleRef.current || loadSeqRef.current !== reqSeq) {
        return;
      }
      setPriceUsd(health.priceUsd);

      if (!health.configured) {
        setPhase('not_configured');
        return;
      }

      const created = await requestUnlockInvoice(resolvedApiUrl);
      if (!mountedRef.current || !visibleRef.current || loadSeqRef.current !== reqSeq) {
        return;
      }

      invoiceRef.current = created;
      setInvoice(created);
      setPriceUsd(created.priceUsd);
      setInvoiceStatus('New');
      setRemainingMs(Math.max(0, created.expiresAtMs - Date.now()));
      setPhase('ready');
    } catch (err) {
      if (!mountedRef.current || !visibleRef.current || loadSeqRef.current !== reqSeq) {
        return;
      }
      if (err instanceof UnlockApiError && err.code === 'NOT_CONFIGURED') {
        setPhase('not_configured');
        return;
      }
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Could not reach the Lightning unlock server. Please try again.'
      );
      setPhase('error');
    }
  }, [resolvedApiUrl]);

  useEffect(() => {
    if (!visible) {
      wasVisibleRef.current = false;
      // Invalidate any in-flight loadNewInvoice request so stale completions are ignored.
      loadSeqRef.current += 1;
      if (isPreview) {
        invoiceRef.current = null;
        receiptRef.current = existingReceipt;
        setInvoice(null);
        setReceipt(existingReceipt);
        setPhase(existingReceipt ? 'unlocked' : 'loading');
        setErrorMessage(null);
        setWalletHint(null);
      }
      return;
    }

    const justOpened = !wasVisibleRef.current;
    wasVisibleRef.current = true;

    if (existingReceipt) {
      loadSeqRef.current += 1;
      setReceipt(existingReceipt);
      setPhase('unlocked');
      return;
    }

    if (justOpened && !invoiceRef.current && !receiptRef.current) {
      loadNewInvoice();
    }
  }, [visible, existingReceipt, isPreview, loadNewInvoice]);

  const checkPaymentStatus = useCallback(
    async (manual = false, expireIfUnsettled = false) => {
      const activeInvoice = invoiceRef.current;
      if (!activeInvoice || !visibleRef.current || pollInFlightRef.current) return;
      if (!manual && !expireIfUnsettled && Date.now() < pollBackoffUntilRef.current) {
        return;
      }

      pollInFlightRef.current = true;
      if (manual && mountedRef.current) setCheckingNow(true);

      try {
        const res = await pollUnlockInvoiceStatus(
          activeInvoice.invoiceId,
          resolvedApiUrl
        );
        if (
          !mountedRef.current ||
          !visibleRef.current ||
          invoiceRef.current?.invoiceId !== activeInvoice.invoiceId
        ) {
          return;
        }

        consecutivePollErrorsRef.current = 0;
        pollBackoffUntilRef.current = 0;
        setInvoiceStatus(res.status);
        if (res.unlocked && res.receipt) {
          await completeUnlock(res.receipt);
          return;
        }
        if (res.status === 'Expired' || res.status === 'Invalid') {
          setPhase('expired');
          return;
        }
        if (expireIfUnsettled) {
          setInvoiceStatus('Expired');
          setPhase('expired');
        }
      } catch (err) {
        if (
          !mountedRef.current ||
          !visibleRef.current ||
          invoiceRef.current?.invoiceId !== activeInvoice.invoiceId
        ) {
          return;
        }

        if (err instanceof UnlockApiError && err.code === 'RATE_LIMITED') {
          const waitSec = Math.max(5, err.retryAfterSec ?? 15);
          pollBackoffUntilRef.current = Date.now() + waitSec * 1000;
          setWalletHint(
            `Checking too frequently — retrying automatically in ${waitSec}s.`
          );
        } else {
          consecutivePollErrorsRef.current += 1;
          if (manual || consecutivePollErrorsRef.current >= 3) {
            setWalletHint(
              err instanceof Error
                ? err.message
                : 'Having trouble checking payment status automatically. Tap Check after paying.'
            );
          }
        }

        if (expireIfUnsettled) {
          setInvoiceStatus('Expired');
          setPhase('expired');
        }
      } finally {
        pollInFlightRef.current = false;
        if (manual && mountedRef.current) setCheckingNow(false);
      }
    },
    [resolvedApiUrl, completeUnlock]
  );

  // Live 3-second polling + instant foreground re-check on wallet return
  useEffect(() => {
    if (!visible || phase !== 'ready' || !invoice) return;

    const pollTimer = setInterval(() => {
      checkPaymentStatus(false);
    }, UNLOCK_POLL_INTERVAL_MS);

    const countdownTimer = setInterval(() => {
      if (!mountedRef.current) return;
      const left = Math.max(0, invoice.expiresAtMs - Date.now());
      setRemainingMs(left);
      if (left <= 0 && !expiryCheckFiredRef.current && !pollInFlightRef.current) {
        expiryCheckFiredRef.current = true;
        // Run one final status check before marking expired in case payment just settled.
        checkPaymentStatus(false, true);
      }
    }, 1000);

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        checkPaymentStatus(false);
      }
    });

    return () => {
      clearInterval(pollTimer);
      clearInterval(countdownTimer);
      appStateSub.remove();
    };
  }, [visible, phase, invoice, checkPaymentStatus]);

  const handlePayWithWallet = useCallback(async () => {
    if (!invoice) return;
    setWalletHint(null);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});

    try {
      const uri = buildLightningPaymentUri(invoice.bolt11);
      await Linking.openURL(uri);
    } catch {
      setShowInvoiceDetails(true);
      setWalletHint(
        'No Lightning wallet app handled the link automatically. Copy the BOLT11 invoice or open the BTCPay Checkout QR below.'
      );
    }
  }, [invoice]);

  const handleOpenCheckoutQr = useCallback(async () => {
    if (!invoice?.checkoutLink) return;
    try {
      await Linking.openURL(invoice.checkoutLink);
    } catch {
      setWalletHint('Could not open browser checkout. Copy the BOLT11 invoice instead.');
    }
  }, [invoice]);

  const handleRestore = useCallback(async () => {
    const trimmed = restoreInput.trim();
    if (!trimmed) {
      setRestoreError('Paste your BTCPay Invoice ID or PINE1 receipt code.');
      return;
    }

    setRestoreBusy(true);
    setRestoreError(null);
    try {
      const result = await restoreUnlockPurchase(trimmed, resolvedApiUrl);
      if (!mountedRef.current) return;

      if (result.unlocked && result.receipt) {
        setRestoreInput('');
        await completeUnlock(result.receipt);
      } else {
        setRestoreError(
          result.error ||
            'That invoice is not settled yet. Double-check your Invoice ID or Receipt Code.'
        );
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setRestoreError(
        err instanceof Error
          ? err.message
          : 'Could not verify your unlock receipt right now.'
      );
    } finally {
      if (mountedRef.current) setRestoreBusy(false);
    }
  }, [restoreInput, resolvedApiUrl, completeUnlock]);

  const handleRequestClose = useCallback(() => {
    if ((dismissible || phase === 'unlocked') && onClose) {
      onClose();
    }
  }, [dismissible, phase, onClose]);

  const canClose = Boolean(onClose && (dismissible || phase === 'unlocked'));
  const formattedPriceUsd = `$${priceUsd.toFixed(2)}`;
  const receiptCode = useMemo(
    () => (receipt ? formatReceiptCode(receipt) : null),
    [receipt]
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : 'fullScreen'}
      onRequestClose={handleRequestClose}
    >
      <KeyboardAvoidingView
        style={[
          styles.container,
          {
            backgroundColor: theme.isDark ? '#07140E' : theme.colors.groupedBackground,
          },
        ]}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            {
              paddingTop: Math.max(insets.top + 16, 28),
              paddingBottom: Math.max(insets.bottom + 28, 36),
            },
          ]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {/* Top Bar */}
          <View style={styles.topBar}>
            <View style={styles.channelBadge}>
              <Ionicons name="flash" size={13} color={PINE_LIGHTNING_GREEN} />
              <Text style={styles.channelBadgeText}>
                {isPreview
                  ? 'Zapstore Unlock Preview'
                  : resolvedChannel === 'zapstore'
                    ? 'Zapstore FOSS Edition'
                    : 'Lightning Unlock'}
              </Text>
            </View>
            {canClose ? (
              <TouchableOpacity
                onPress={handleRequestClose}
                style={styles.closeBtn}
                accessibilityRole="button"
                accessibilityLabel="Close unlock modal"
              >
                <Ionicons name="close" size={22} color={theme.colors.textSecondary} />
              </TouchableOpacity>
            ) : null}
          </View>

          {/* Hero Card */}
          <View style={styles.heroCard}>
            <View style={styles.heroLogoRow}>
              <PineLogo size={64} />
              <View style={styles.heroTitleCol}>
                <Text style={styles.heroTitle}>
                  {phase === 'unlocked'
                    ? 'Pine Unlocked'
                    : `Unlock Pine — ${formattedPriceUsd} in sats`}
                </Text>
                <Text style={styles.heroSubtitle}>
                  One-time payment • No subscription • Zero tracking
                </Text>
              </View>
            </View>

            {phase === 'ready' && invoice ? (
              <View style={styles.satsQuoteBox}>
                <Text style={styles.satsQuoteAmount}>
                  {formatSatsAmount(invoice.amountSats)}
                </Text>
                <Text style={styles.satsQuoteSub}>
                  Live {formattedPriceUsd} USD rate via BTCPay Server
                </Text>
              </View>
            ) : phase === 'loading' ? (
              <View style={styles.satsQuoteBox}>
                <ActivityIndicator color={PINE_LIGHTNING_GREEN} size="small" />
                <Text style={styles.satsQuoteSub}>
                  Fetching live {formattedPriceUsd} satoshi quote…
                </Text>
              </View>
            ) : null}
          </View>

          {/* UNLOCKED STATE */}
          {phase === 'unlocked' && receipt ? (
            <View
              style={[
                styles.panel,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: PINE_LIGHTNING_GREEN,
                },
              ]}
            >
              <View style={styles.unlockedHeader}>
                <View style={styles.unlockedIconCircle}>
                  <Ionicons name="checkmark" size={28} color="#061A0E" />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.panelTitle, { color: theme.colors.text }]}>
                    Lifetime Unlock Active
                  </Text>
                  <Text
                    style={[
                      styles.panelSubtext,
                      { color: theme.colors.textSecondary },
                    ]}
                  >
                    Thank you for supporting independent, open-source podcasting.
                  </Text>
                </View>
              </View>

              <View
                style={[
                  styles.receiptMetaCard,
                  {
                    backgroundColor: theme.colors.surfaceElevated,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.metaRow}>
                  <Text
                    style={[styles.metaLabel, { color: theme.colors.textSecondary }]}
                  >
                    Amount Paid
                  </Text>
                  <Text style={[styles.metaValue, { color: theme.colors.text }]}>
                    {receipt.amountSats > 0
                      ? `${formatSatsAmount(receipt.amountSats)} (${formattedPriceUsd})`
                      : `${formattedPriceUsd} in sats`}
                  </Text>
                </View>

                <View style={styles.metaRow}>
                  <Text
                    style={[styles.metaLabel, { color: theme.colors.textSecondary }]}
                  >
                    Unlocked On
                  </Text>
                  <Text style={[styles.metaValue, { color: theme.colors.text }]}>
                    {new Date(receipt.paidAt).toLocaleDateString()}
                  </Text>
                </View>

                <View style={styles.metaRow}>
                  <Text
                    style={[styles.metaLabel, { color: theme.colors.textSecondary }]}
                  >
                    Invoice ID
                  </Text>
                  <Text
                    selectable
                    style={[
                      styles.metaValueMono,
                      { color: theme.colors.text },
                    ]}
                  >
                    {truncateMiddle(receipt.invoiceId, 12, 8)}
                  </Text>
                </View>

                {receiptCode ? (
                  <View style={styles.receiptCodeBlock}>
                    <Text
                      style={[
                        styles.metaLabel,
                        { color: theme.colors.textSecondary, marginBottom: 4 },
                      ]}
                    >
                      Backup Receipt Code
                    </Text>
                    <Text
                      selectable
                      style={[
                        styles.monoPreview,
                        { color: theme.colors.textSecondary },
                      ]}
                    >
                      {truncateMiddle(receiptCode, 22, 14)}
                    </Text>
                  </View>
                ) : null}
              </View>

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
                      receipt.invoiceId,
                      'invoiceId',
                      'Pine Unlock Invoice ID'
                    )
                  }
                >
                  <Ionicons
                    name={copiedKey === 'invoiceId' ? 'checkmark' : 'copy-outline'}
                    size={16}
                    color={theme.colors.accent}
                  />
                  <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                    {copiedKey === 'invoiceId' ? 'Invoice Copied' : 'Copy Invoice ID'}
                  </Text>
                </TouchableOpacity>

                {receiptCode ? (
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
                        receiptCode,
                        'receiptCode',
                        'Pine Zapstore Unlock Receipt'
                      )
                    }
                  >
                    <Ionicons
                      name={copiedKey === 'receiptCode' ? 'checkmark' : 'key-outline'}
                      size={16}
                      color={theme.colors.accent}
                    />
                    <Text
                      style={[styles.secondaryBtnText, { color: theme.colors.text }]}
                    >
                      {copiedKey === 'receiptCode' ? 'Receipt Copied' : 'Copy Receipt'}
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              <Text
                style={[styles.helperFootnote, { color: theme.colors.textTertiary }]}
              >
                Save your Invoice ID or Receipt Code (or enable Google Backup) to
                restore Pine free on any future device.
              </Text>

              {onClose ? (
                <TouchableOpacity
                  style={styles.primaryBtn}
                  onPress={onClose}
                  activeOpacity={0.85}
                >
                  <Text style={styles.primaryBtnText}>
                    {existingReceipt ? 'Done' : 'Start Listening'}
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : null}

          {/* READY TO PAY STATE */}
          {phase === 'ready' && invoice ? (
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
                style={styles.primaryBtn}
                onPress={handlePayWithWallet}
                activeOpacity={0.85}
                accessibilityRole="button"
                accessibilityLabel="Pay with Lightning Wallet"
              >
                <Ionicons name="flash" size={20} color="#061A0E" />
                <Text style={styles.primaryBtnText}>Pay with Lightning Wallet</Text>
              </TouchableOpacity>

              <Text
                style={[styles.walletRosterText, { color: theme.colors.textSecondary }]}
              >
                Opens Zeus, Phoenix, Alby Go, Primal, Breez, Strike, Cash App, Wallet
                of Satoshi, or any installed Lightning wallet.
              </Text>

              {/* Live Settlement Status Bar */}
              <View
                style={[
                  styles.statusBanner,
                  {
                    backgroundColor: theme.colors.surfaceElevated,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <ActivityIndicator color={PINE_LIGHTNING_GREEN} size="small" />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.statusTitle, { color: theme.colors.text }]}>
                    {invoiceStatus === 'Processing'
                      ? 'Payment detected — confirming…'
                      : 'Waiting for Lightning payment…'}
                  </Text>
                  <Text
                    style={[
                      styles.statusSubtitle,
                      { color: theme.colors.textSecondary },
                    ]}
                  >
                    Expires in {formatCountdown(remainingMs)} • Unlocks automatically
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={() => checkPaymentStatus(true)}
                  disabled={checkingNow}
                  style={styles.checkNowBtn}
                >
                  <Text style={styles.checkNowText}>
                    {checkingNow ? 'Checking…' : 'Check'}
                  </Text>
                </TouchableOpacity>
              </View>

              {walletHint ? (
                <View style={styles.noticeBox}>
                  <Ionicons
                    name="information-circle-outline"
                    size={18}
                    color={theme.colors.warning}
                  />
                  <Text
                    style={[styles.noticeText, { color: theme.colors.textSecondary }]}
                  >
                    {walletHint}
                  </Text>
                </View>
              ) : null}

              {/* Expandable BOLT11 Invoice & QR Checkout Fallback */}
              <TouchableOpacity
                style={styles.disclosureRow}
                onPress={() => setShowInvoiceDetails((v) => !v)}
              >
                <View style={styles.disclosureLeft}>
                  <Ionicons
                    name="qr-code-outline"
                    size={18}
                    color={theme.colors.accent}
                  />
                  <Text style={[styles.disclosureText, { color: theme.colors.text }]}>
                    Copy BOLT11 Invoice or Open QR Checkout
                  </Text>
                </View>
                <Ionicons
                  name={showInvoiceDetails ? 'chevron-up' : 'chevron-down'}
                  size={18}
                  color={theme.colors.textSecondary}
                />
              </TouchableOpacity>

              {showInvoiceDetails ? (
                <View
                  style={[
                    styles.invoiceBox,
                    {
                      backgroundColor: theme.colors.surfaceElevated,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    selectable
                    style={[
                      styles.bolt11Text,
                      { color: theme.colors.textSecondary },
                    ]}
                  >
                    {invoice.bolt11}
                  </Text>

                  <View style={styles.inlineActionRow}>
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
                          invoice.bolt11,
                          'bolt11',
                          'Pine Lightning Unlock Invoice'
                        )
                      }
                    >
                      <Ionicons
                        name={copiedKey === 'bolt11' ? 'checkmark' : 'copy-outline'}
                        size={16}
                        color={theme.colors.accent}
                      />
                      <Text
                        style={[styles.secondaryBtnText, { color: theme.colors.text }]}
                      >
                        {copiedKey === 'bolt11' ? 'Copied!' : 'Copy Invoice'}
                      </Text>
                    </TouchableOpacity>

                    {invoice.checkoutLink ? (
                      <TouchableOpacity
                        style={[
                          styles.secondaryBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface,
                          },
                        ]}
                        onPress={handleOpenCheckoutQr}
                      >
                        <Ionicons
                          name="qr-code-outline"
                          size={16}
                          color={theme.colors.accent}
                        />
                        <Text
                          style={[
                            styles.secondaryBtnText,
                            { color: theme.colors.text },
                          ]}
                        >
                          Open QR Page
                        </Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>

                  <Text
                    style={[
                      styles.invoiceIdFooter,
                      { color: theme.colors.textTertiary },
                    ]}
                  >
                    Invoice ID: {invoice.invoiceId}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}

          {/* EXPIRED STATE */}
          {phase === 'expired' ? (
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
                Lightning Invoice Expired
              </Text>
              <Text
                style={[styles.panelSubtext, { color: theme.colors.textSecondary }]}
              >
                Lightning invoices expire after 15 minutes to keep the satoshi quote
                accurate. Generate a fresh invoice to unlock Pine.
              </Text>
              <TouchableOpacity
                style={[styles.primaryBtn, { marginTop: 14 }]}
                onPress={loadNewInvoice}
                activeOpacity={0.85}
              >
                <Ionicons name="refresh" size={18} color="#061A0E" />
                <Text style={styles.primaryBtnText}>Generate New Invoice</Text>
              </TouchableOpacity>
            </View>
          ) : null}

          {/* SERVER NOT YET CONFIGURED STATE */}
          {phase === 'not_configured' ? (
            <View
              style={[
                styles.panel,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: PINE_HERO_BORDER,
                },
              ]}
            >
              <View style={styles.unlockedHeader}>
                <Ionicons
                  name="construct-outline"
                  size={24}
                  color={PINE_LIGHTNING_GREEN}
                />
                <Text style={[styles.panelTitle, { color: theme.colors.text }]}>
                  Lightning Checkout Finishing Setup
                </Text>
              </View>
              <Text
                style={[styles.panelSubtext, { color: theme.colors.textSecondary }]}
              >
                Spruce&apos;s BTCPay Server unlock endpoint is online, waiting on
                final store activation. Please retry shortly, or restore an existing
                unlock receipt below.
              </Text>
              <TouchableOpacity
                style={[styles.primaryBtn, { marginTop: 14 }]}
                onPress={loadNewInvoice}
                activeOpacity={0.85}
              >
                <Ionicons name="refresh" size={18} color="#061A0E" />
                <Text style={styles.primaryBtnText}>Retry Connection</Text>
              </TouchableOpacity>
            </View>
          ) : null}

          {/* ERROR STATE */}
          {phase === 'error' ? (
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
                Unable to Create Invoice
              </Text>
              <Text
                style={[styles.panelSubtext, { color: theme.colors.textSecondary }]}
              >
                {errorMessage || 'Check your internet connection and try again.'}
              </Text>
              <TouchableOpacity
                style={[styles.primaryBtn, { marginTop: 14 }]}
                onPress={loadNewInvoice}
                activeOpacity={0.85}
              >
                <Ionicons name="refresh" size={18} color="#061A0E" />
                <Text style={styles.primaryBtnText}>Try Again</Text>
              </TouchableOpacity>
            </View>
          ) : null}

          {/* RESTORE PREVIOUS UNLOCK SECTION (shown whenever not unlocked yet) */}
          {phase !== 'unlocked' ? (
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
                style={styles.disclosureRowCompact}
                onPress={() => {
                  setShowRestorePanel((v) => !v);
                  setRestoreError(null);
                }}
              >
                <View style={styles.disclosureLeft}>
                  <Ionicons
                    name="key-outline"
                    size={18}
                    color={theme.colors.accent}
                  />
                  <Text style={[styles.disclosureText, { color: theme.colors.text }]}>
                    Restore Previous Unlock
                  </Text>
                </View>
                <Ionicons
                  name={showRestorePanel ? 'chevron-up' : 'chevron-down'}
                  size={18}
                  color={theme.colors.textSecondary}
                />
              </TouchableOpacity>

              {showRestorePanel ? (
                <View style={{ marginTop: 12 }}>
                  <Text
                    style={[
                      styles.restoreDesc,
                      { color: theme.colors.textSecondary },
                    ]}
                  >
                    Already unlocked Pine on another device? Paste your BTCPay Invoice
                    ID or PINE1 receipt code to unlock immediately.
                  </Text>
                  <TextInput
                    value={restoreInput}
                    onChangeText={(t) => {
                      setRestoreInput(t);
                      if (restoreError) setRestoreError(null);
                    }}
                    placeholder="Invoice ID or PINE1.…"
                    placeholderTextColor={theme.colors.textTertiary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.input,
                      {
                        color: theme.colors.text,
                        backgroundColor: theme.colors.surfaceElevated,
                        borderColor: restoreError
                          ? theme.colors.destructive
                          : theme.colors.border,
                      },
                    ]}
                  />
                  {restoreError ? (
                    <Text
                      style={[
                        styles.errorInline,
                        { color: theme.colors.destructive },
                      ]}
                    >
                      {restoreError}
                    </Text>
                  ) : null}
                  <TouchableOpacity
                    style={[
                      styles.restoreBtn,
                      {
                        backgroundColor: restoreBusy
                          ? PINE_LIGHTNING_GREEN_DARK
                          : theme.colors.accent,
                      },
                    ]}
                    onPress={handleRestore}
                    disabled={restoreBusy}
                    activeOpacity={0.85}
                  >
                    {restoreBusy ? (
                      <ActivityIndicator color={theme.colors.accentText} size="small" />
                    ) : (
                      <Text
                        style={[
                          styles.restoreBtnText,
                          { color: theme.colors.accentText },
                        ]}
                      >
                        Verify & Restore Unlock
                      </Text>
                    )}
                  </TouchableOpacity>
                </View>
              ) : null}
            </View>
          ) : null}

          <Text style={[styles.footerNote, { color: theme.colors.textTertiary }]}>
            Powered by BTCPay Server • Non-custodial Lightning checkout • Paid
            App Store & Google Play builds are unlocked automatically.
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 20,
    gap: 16,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  channelBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: PINE_DARK_BG,
    borderWidth: 1,
    borderColor: PINE_HERO_BORDER,
  },
  channelBadgeText: {
    color: PINE_HERO_TEXT,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroCard: {
    backgroundColor: PINE_DARK_BG,
    borderRadius: 20,
    padding: 20,
    borderWidth: 1,
    borderColor: PINE_HERO_BORDER,
    gap: 16,
  },
  heroLogoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  heroTitleCol: {
    flex: 1,
    gap: 4,
  },
  heroTitle: {
    color: PINE_HERO_TEXT,
    fontSize: 21,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  heroSubtitle: {
    color: PINE_HERO_SUBTEXT,
    fontSize: 13,
    lineHeight: 18,
  },
  satsQuoteBox: {
    backgroundColor: 'rgba(29, 185, 84, 0.12)',
    borderWidth: 1,
    borderColor: 'rgba(29, 185, 84, 0.35)',
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 14,
    alignItems: 'center',
    gap: 4,
  },
  satsQuoteAmount: {
    color: PINE_LIGHTNING_GREEN,
    fontSize: 26,
    fontWeight: '800',
    letterSpacing: -0.4,
  },
  satsQuoteSub: {
    color: PINE_HERO_SUBTEXT,
    fontSize: 12,
    textAlign: 'center',
  },
  panel: {
    borderRadius: 16,
    padding: 18,
    borderWidth: 1,
  },
  panelTitle: {
    fontSize: 17,
    fontWeight: '700',
    marginBottom: 4,
  },
  panelSubtext: {
    fontSize: 14,
    lineHeight: 20,
  },
  primaryBtn: {
    backgroundColor: PINE_LIGHTNING_GREEN,
    borderRadius: 14,
    paddingVertical: 15,
    paddingHorizontal: 18,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  primaryBtnText: {
    color: '#061A0E',
    fontSize: 16,
    fontWeight: '700',
  },
  walletRosterText: {
    fontSize: 12,
    lineHeight: 17,
    textAlign: 'center',
    marginTop: 10,
  },
  statusBanner: {
    marginTop: 16,
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  statusTitle: {
    fontSize: 13,
    fontWeight: '600',
  },
  statusSubtitle: {
    fontSize: 12,
    marginTop: 2,
  },
  checkNowBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: 'rgba(29, 185, 84, 0.15)',
  },
  checkNowText: {
    color: PINE_LIGHTNING_GREEN,
    fontSize: 12,
    fontWeight: '700',
  },
  noticeBox: {
    marginTop: 12,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 10,
    borderRadius: 10,
    backgroundColor: 'rgba(240, 165, 56, 0.1)',
  },
  noticeText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  disclosureRow: {
    marginTop: 16,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(156, 168, 161, 0.25)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  disclosureRowCompact: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  disclosureLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
  },
  disclosureText: {
    fontSize: 14,
    fontWeight: '600',
  },
  invoiceBox: {
    marginTop: 12,
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  bolt11Text: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 11,
    lineHeight: 16,
  },
  invoiceIdFooter: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 11,
    textAlign: 'center',
  },
  inlineActionRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
  secondaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 10,
    borderWidth: 1,
    paddingVertical: 10,
    paddingHorizontal: 10,
  },
  secondaryBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  unlockedHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: 12,
  },
  unlockedIconCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: PINE_LIGHTNING_GREEN,
    alignItems: 'center',
    justifyContent: 'center',
  },
  receiptMetaCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    gap: 8,
    marginBottom: 12,
  },
  metaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10,
  },
  metaLabel: {
    fontSize: 13,
  },
  metaValue: {
    fontSize: 13,
    fontWeight: '600',
  },
  metaValueMono: {
    fontSize: 12,
    fontWeight: '600',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  receiptCodeBlock: {
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(156, 168, 161, 0.25)',
  },
  monoPreview: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 11,
  },
  helperFootnote: {
    fontSize: 12,
    lineHeight: 17,
    marginTop: 10,
    marginBottom: 14,
    textAlign: 'center',
  },
  restoreDesc: {
    fontSize: 13,
    lineHeight: 18,
    marginBottom: 10,
  },
  input: {
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 14,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  errorInline: {
    fontSize: 12,
    marginTop: 6,
  },
  restoreBtn: {
    marginTop: 10,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  restoreBtnText: {
    fontSize: 14,
    fontWeight: '700',
  },
  footerNote: {
    fontSize: 11,
    lineHeight: 16,
    textAlign: 'center',
    paddingHorizontal: 12,
  },
});

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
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
  formatCountdown,
  formatSatsAmount,
  truncateMiddle,
} from '../engine/unlock/zapstoreUnlock';
import {
  checkNotesHealthApi,
  createTopupInvoiceApi,
  formatUsd,
  formatUsdFromMicros,
  MAX_TOPUP_USD,
  MIN_TOPUP_USD,
  NOTES_TOPUP_POLL_INTERVAL_MS,
  NotesApiError,
  NotesStorage,
  NotesWalletState,
  pollTopupInvoiceStatusApi,
  TOPUP_PACK_AMOUNTS_USD,
  TopupInvoice,
  TopupInvoiceStatus,
  usePineNotesStore,
} from '../engine/notes/notesService';

const PINE_DARK_BG = '#0D2B1D';
const PINE_LIGHTNING_GREEN = '#1DB954';
const PINE_HERO_BORDER = '#1E4D36';
const PINE_HERO_TEXT = '#F2F7F4';
const PINE_HERO_SUBTEXT = '#B9D6C5';

export interface NotesCreditsModalProps {
  visible: boolean;
  theme?: PineTheme;
  /** Optional suggested minimum top-up (e.g. from backfill cost prompt). */
  suggestedUsd?: number;
  onClose: () => void;
  /** Fires immediately when credits are added or a credit key with balance is restored. */
  onTopupCompleted?: (wallet: NotesWalletState) => void;
}

export type NotesPaywallModalProps = NotesCreditsModalProps;

type TopupPhase =
  | 'select_pack'
  | 'loading_invoice'
  | 'invoice_ready'
  | 'invoice_expired'
  | 'not_configured'
  | 'settled'
  | 'error';

/**
 * Notes & Transcripts Pay-As-You-Go Top-Up Credits Modal (50% gross margin model).
 *
 * Exported as both `NotesCreditsModal` and `NotesPaywallModal`:
 *  - Pine Podcast Player is 100% free & open-source — ZERO subscriptions!
 *  - Shows live anonymous credit balance (`pine_...` key) & transparent per-episode costs.
 *  - 1-tap Top-Up Packs ($2 / $5 / $10 / $25 or custom $1–$100) via BTCPay Server Lightning
 *    (`lightning:<bolt11>`, live 3s settlement poll, foreground re-check, QR checkout link).
 *  - Store consumable credit pack option on App Store / Google Play builds.
 *  - Backup & Restore anonymous `pine_...` credit key across devices with zero account.
 */
export function NotesCreditsModal({
  visible,
  theme = DARK_THEME,
  suggestedUsd,
  onClose,
  onTopupCompleted,
}: NotesCreditsModalProps) {
  const insets = useSafeAreaInsets();

  const wallet = usePineNotesStore((s) => s.wallet);
  const isRefreshingBalance = usePineNotesStore((s) => s.isRefreshingBalance);
  const refreshWalletBalance = usePineNotesStore((s) => s.refreshWalletBalance);
  const applyTopupResult = usePineNotesStore((s) => s.applyTopupResult);
  const restoreCreditKey = usePineNotesStore((s) => s.restoreCreditKey);
  const disconnectCreditKey = usePineNotesStore((s) => s.disconnectCreditKey);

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

  const [showKeyPanel, setShowKeyPanel] = useState<boolean>(false);
  const [restoreKeyInput, setRestoreKeyInput] = useState<string>('');
  const [restoreBusy, setRestoreBusy] = useState<boolean>(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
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

  useEffect(() => {
    invoiceRef.current = invoice;
  }, [invoice]);

  // Visible-transition effect ONLY: never depends on `packs` so balance refresh can NEVER loop!
  useEffect(() => {
    if (!visible) {
      wasVisibleRef.current = false;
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
          onTopupCompleted?.(usePineNotesStore.getState().wallet);
          return;
        }
        // Restore any still-active pending Lightning invoice across app restarts!
        if (!invoiceRef.current) {
          const pending = await NotesStorage.loadPendingTopups().catch(() => []);
          if (!mountedRef.current || !visibleRef.current || invoiceRef.current) return;
          const activePending = pending.find((p) => p.expiresAtMs > Date.now());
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
  }, [visible, onTopupCompleted]);

  // Independent effect for `suggestedUsd` pack preselection (never calls `refreshWalletBalance`)
  useEffect(() => {
    if (!visible || !suggestedUsd || suggestedUsd <= 0) return;
    const currentPacks = usePineNotesStore.getState().wallet.pricing.topupPacksUsd;
    const available =
      currentPacks.length > 0 ? currentPacks : [...TOPUP_PACK_AMOUNTS_USD];
    const pick =
      available.find((p) => p >= suggestedUsd) ??
      available[available.length - 1] ??
      5;
    setSelectedUsd(pick);
    setCustomUsdText('');
  }, [visible, suggestedUsd]);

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
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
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

  const effectiveAmountUsd = useMemo(() => {
    const custom = Number(customUsdText.trim());
    if (customUsdText.trim() && Number.isFinite(custom) && custom > 0) {
      return Math.round(custom * 100) / 100;
    }
    return selectedUsd;
  }, [customUsdText, selectedUsd]);

  const startLightningTopup = useCallback(async () => {
    const amount = effectiveAmountUsd;
    const minUsd = wallet.pricing.minTopupUsd || MIN_TOPUP_USD;
    const maxUsd = wallet.pricing.maxTopupUsd || MAX_TOPUP_USD;
    if (!Number.isFinite(amount) || amount < minUsd || amount > maxUsd) {
      setErrorMessage(`Choose a top-up amount between $${minUsd} and $${maxUsd}.`);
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

    try {
      const health = await checkNotesHealthApi();
      if (!mountedRef.current || !visibleRef.current || loadSeqRef.current !== reqSeq) return;
      if (!health.btcpayConfigured) {
        setPhase('not_configured');
        return;
      }

      const created = await createTopupInvoiceApi({
        creditKey: usePineNotesStore.getState().wallet.creditKey,
        amountUsd: amount,
      });
      if (!mountedRef.current || !visibleRef.current || loadSeqRef.current !== reqSeq) return;

      // Persist newly minted anonymous wallet key immediately before payment so user can't lose it!
      const effectiveKey =
        created.creditKey || usePineNotesStore.getState().wallet.creditKey || undefined;
      if (created.creditKey && !usePineNotesStore.getState().wallet.creditKey) {
        await applyTopupResult({
          creditKey: created.creditKey,
          balanceMicros: 0,
          balanceUsd: 0,
        });
      }

      // Persist pending top-up so closing/restarting Pine after external Lightning payment never strands sats!
      await NotesStorage.upsertPendingTopup({
        invoiceId: created.invoiceId,
        creditKey: effectiveKey,
        amountUsd: created.amountUsd,
        amountSats: created.amountSats,
        bolt11: created.bolt11,
        checkoutLink: created.checkoutLink,
        expiresAtMs: created.expiresAtMs,
        createdAt: Date.now(),
      }).catch(() => {});

      invoiceRef.current = created;
      setInvoice(created);
      setInvoiceStatus('New');
      setRemainingMs(Math.max(0, created.expiresAtMs - Date.now()));
      setPhase('invoice_ready');
    } catch (err) {
      if (!mountedRef.current || !visibleRef.current || loadSeqRef.current !== reqSeq) return;
      if (err instanceof NotesApiError && err.code === 'NOT_CONFIGURED') {
        setPhase('not_configured');
        return;
      }
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Could not create Lightning top-up invoice right now.'
      );
      setPhase('error');
    }
  }, [effectiveAmountUsd, wallet.pricing.minTopupUsd, wallet.pricing.maxTopupUsd, applyTopupResult]);

  const checkInvoiceStatus = useCallback(
    async (manual = false, expireIfUnsettled = false) => {
      const activeInv = invoiceRef.current;
      if (!activeInv || !visibleRef.current || pollInFlightRef.current) return;

      const isStillSameInvoice = () =>
        mountedRef.current &&
        visibleRef.current &&
        invoiceRef.current?.invoiceId === activeInv.invoiceId;

      pollInFlightRef.current = true;
      if (manual && mountedRef.current) setCheckingNow(true);

      try {
        const currentKey =
          usePineNotesStore.getState().wallet.creditKey ?? activeInv.creditKey ?? null;
        const res = await pollTopupInvoiceStatusApi({
          invoiceId: activeInv.invoiceId,
          creditKey: currentKey,
        });
        if (!isStillSameInvoice()) {
          return;
        }

        setInvoiceStatus(res.status);
        if (res.settled || res.credited) {
          await NotesStorage.removePendingTopup(activeInv.invoiceId).catch(() => {});
          const updatedWallet = await applyTopupResult({
            creditKey: res.creditKey ?? activeInv.creditKey ?? currentKey ?? undefined,
            balanceMicros:
              res.balanceMicros ??
              usePineNotesStore.getState().wallet.balanceMicros +
                Math.round((res.amountUsd ?? activeInv.amountUsd) * 1_000_000),
            balanceUsd: res.balanceUsd,
          });
          setLastSettledAmountUsd(res.amountUsd ?? activeInv.amountUsd);
          setPhase('settled');
          setWalletHint(null);
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
          onTopupCompleted?.(updatedWallet);
          return;
        }

        // Never treat in-flight `Processing` payments as expired!
        if (res.status === 'Processing') {
          setWalletHint('Payment detected on Lightning — confirming settlement…');
          return;
        }

        if (res.status === 'Expired' || res.status === 'Invalid') {
          await NotesStorage.removePendingTopup(activeInv.invoiceId).catch(() => {});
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
              : 'Could not reach server to verify payment. Tap Check Payment Status once back online.'
          );
        }
      } finally {
        pollInFlightRef.current = false;
        if (manual && mountedRef.current && invoiceRef.current?.invoiceId === activeInv.invoiceId) {
          setCheckingNow(false);
        }
      }
    },
    [applyTopupResult, onTopupCompleted]
  );

  useEffect(() => {
    if (!visible || phase !== 'invoice_ready' || !invoice) return;

    const pollTimer = setInterval(() => {
      checkInvoiceStatus(false);
    }, NOTES_TOPUP_POLL_INTERVAL_MS);

    const countdownTimer = setInterval(() => {
      if (!mountedRef.current) return;
      const left = Math.max(0, invoice.expiresAtMs - Date.now());
      setRemainingMs(left);
      if (left <= 0 && !expiryCheckFiredRef.current && !pollInFlightRef.current) {
        expiryCheckFiredRef.current = true;
        checkInvoiceStatus(false, true);
      }
    }, 1000);

    const appSub = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        checkInvoiceStatus(false);
      }
    });

    return () => {
      clearInterval(pollTimer);
      clearInterval(countdownTimer);
      appSub.remove();
    };
  }, [visible, phase, invoice, checkInvoiceStatus]);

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
        'No Lightning wallet app opened automatically. Copy the BOLT11 invoice or open the BTCPay Checkout QR below.'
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

  const handleRestoreKey = useCallback(async () => {
    const trimmed = restoreKeyInput.trim();
    if (!trimmed) {
      setRestoreError('Paste your anonymous pine_... credit key.');
      return;
    }
    setRestoreBusy(true);
    setRestoreError(null);
    try {
      const restored = await restoreCreditKey(trimmed);
      if (!mountedRef.current) return;
      setRestoreKeyInput('');
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      Alert.alert(
        'Credit Key Restored',
        `Loaded balance: ${formatUsdFromMicros(restored.balanceMicros)}.`
      );
      if (restored.balanceMicros > 0) {
        onTopupCompleted?.(restored);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setRestoreError(
        err instanceof Error ? err.message : 'Could not verify that credit key.'
      );
    } finally {
      if (mountedRef.current) setRestoreBusy(false);
    }
  }, [restoreKeyInput, restoreCreditKey, onTopupCompleted]);

  const handleDisconnectKey = useCallback(() => {
    Alert.alert(
      'Remove Credit Key from Device?',
      'Make sure you copied your pine_... backup key first so you never lose remaining credits.\n\nAll your existing notes, transcripts, and Obsidian .md files will remain saved on this device forever.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove Key',
          style: 'destructive',
          onPress: () => {
            disconnectCreditKey().catch(() => {});
          },
        },
      ]
    );
  }, [disconnectCreditKey]);

  const resetToPackPicker = useCallback(() => {
    loadSeqRef.current += 1;
    invoiceRef.current = null;
    setInvoice(null);
    setErrorMessage(null);
    setWalletHint(null);
    setPhase('select_pack');
  }, []);

  const estHoursForPack = useMemo(() => {
    const rate = wallet.pricing.estPerHourAudioUsd || 0.028;
    return Math.max(1, Math.floor(effectiveAmountUsd / rate));
  }, [effectiveAmountUsd, wallet.pricing.estPerHourAudioUsd]);

  // Native StoreKit / Play Billing consumable packs are not wired yet; keep hidden until live.
  const showStoreButton = false;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : 'fullScreen'}
      onRequestClose={onClose}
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
              paddingTop: Math.max(insets.top + 14, 24),
              paddingBottom: Math.max(insets.bottom + 28, 36),
            },
          ]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {/* Top Bar */}
          <View style={styles.topBar}>
            <View style={styles.channelBadge}>
              <Ionicons name="sparkles" size={13} color={PINE_LIGHTNING_GREEN} />
              <Text style={styles.channelBadgeText}>Pay-As-You-Go Credits</Text>
            </View>
            <TouchableOpacity
              onPress={onClose}
              style={styles.closeBtn}
              accessibilityRole="button"
              accessibilityLabel="Close Notes & Transcripts credits modal"
            >
              <Ionicons name="close" size={22} color={theme.colors.textSecondary} />
            </TouchableOpacity>
          </View>

          {/* Hero Balance Card */}
          <View style={styles.heroCard}>
            <View style={styles.heroLogoRow}>
              <PineLogo size={56} />
              <View style={styles.heroTitleCol}>
                <Text style={styles.heroTitle}>Notes & Transcripts Credits</Text>
                <Text style={styles.heroSubtitle}>
                  No subscriptions • Credits never expire • Zero tracking
                </Text>
              </View>
            </View>

            <View style={styles.balanceBox}>
              <View style={styles.balanceHeaderRow}>
                <Text style={styles.balanceCaption}>AVAILABLE BALANCE</Text>
                <TouchableOpacity
                  onPress={() => refreshWalletBalance().catch(() => {})}
                  disabled={isRefreshingBalance}
                  style={styles.refreshMiniBtn}
                >
                  {isRefreshingBalance ? (
                    <ActivityIndicator size="small" color={PINE_LIGHTNING_GREEN} />
                  ) : (
                    <>
                      <Ionicons name="refresh" size={13} color={PINE_HERO_SUBTEXT} />
                      <Text style={styles.refreshMiniText}>Refresh</Text>
                    </>
                  )}
                </TouchableOpacity>
              </View>
              <Text style={styles.balanceAmount}>
                {formatUsdFromMicros(wallet.balanceMicros)}
              </Text>
              <Text style={styles.balanceMeta}>
                ~{formatUsd(wallet.pricing.estPerHourAudioUsd, { showSubCent: true })}/hr fresh
                episode • {formatUsd(wallet.pricing.cacheHitUsd, { showSubCent: true })} cached
                instant • {wallet.pricing.marginPct}% margin funds free Spruce
              </Text>
            </View>
          </View>

          {/* SETTLED CONFIRMATION */}
          {phase === 'settled' ? (
            <View
              style={[
                styles.panel,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: PINE_LIGHTNING_GREEN,
                },
              ]}
            >
              <View style={styles.settledHeader}>
                <View style={styles.settledIconCircle}>
                  <Ionicons name="checkmark" size={26} color="#061A0E" />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.panelTitle, { color: theme.colors.text }]}>
                    +{formatUsd(lastSettledAmountUsd)} Credits Added!
                  </Text>
                  <Text style={[styles.panelSubtext, { color: theme.colors.textSecondary }]}>
                    New balance: {formatUsdFromMicros(wallet.balanceMicros)}. Episodes now
                    transcribe automatically in real time with Whisper + DeepSeek 4.1.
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
                      'Notes & Transcripts Backup Credit Key'
                    )
                  }
                >
                  <Ionicons
                    name={copiedKey === 'backupKey' ? 'checkmark' : 'key-outline'}
                    size={16}
                    color={theme.colors.accent}
                  />
                  <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                    {copiedKey === 'backupKey'
                      ? 'Backup Credit Key Copied'
                      : 'Copy Anonymous Backup Key'}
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
                  <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                    Add More
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.primaryBtn, { flex: 1, marginTop: 0 }]}
                  onPress={onClose}
                  activeOpacity={0.85}
                >
                  <Text style={styles.primaryBtnText}>Done</Text>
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
                Top Up Notes & Transcripts Credits
              </Text>
              <Text style={[styles.panelSubtext, { color: theme.colors.textSecondary }]}>
                Pay only for episodes you transcribe. Already-transcribed episodes load
                instantly from the global cache!
              </Text>

              <View style={styles.packGrid}>
                {packs.map((amt) => {
                  const active = !customUsdText.trim() && selectedUsd === amt;
                  return (
                    <TouchableOpacity
                      key={amt}
                      activeOpacity={0.75}
                      onPress={() => {
                        setSelectedUsd(amt);
                        setCustomUsdText('');
                        Haptics.selectionAsync().catch(() => {});
                      }}
                      style={[
                        styles.packChip,
                        {
                          backgroundColor: active
                            ? theme.colors.accentSubtle
                            : theme.colors.surfaceElevated,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.packChipAmount,
                          { color: active ? theme.colors.accent : theme.colors.text },
                        ]}
                      >
                        ${amt}
                      </Text>
                      <Text
                        style={[styles.packChipHint, { color: theme.colors.textSecondary }]}
                      >
                        ~{Math.max(1, Math.floor(amt / (wallet.pricing.estPerHourAudioUsd || 0.028)))}h
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              <View style={styles.customRow}>
                <Text style={[styles.customLabel, { color: theme.colors.textSecondary }]}>
                  Custom ($1–$100):
                </Text>
                <TextInput
                  value={customUsdText}
                  onChangeText={setCustomUsdText}
                  keyboardType="decimal-pad"
                  placeholder="e.g. 15"
                  placeholderTextColor={theme.colors.textTertiary}
                  style={[
                    styles.customInput,
                    {
                      color: theme.colors.text,
                      backgroundColor: theme.colors.surfaceElevated,
                      borderColor: customUsdText.trim()
                        ? theme.colors.accent
                        : theme.colors.border,
                    },
                  ]}
                />
              </View>

              <Text style={[styles.estLine, { color: theme.colors.textSecondary }]}>
                {formatUsd(effectiveAmountUsd)} covers roughly{' '}
                <Text style={{ color: theme.colors.text, fontWeight: '700' }}>
                  {estHoursForPack}+ hours
                </Text>{' '}
                of fresh Whisper + DeepSeek 4.1 notes (or hundreds of cached episodes).
              </Text>

              <TouchableOpacity
                style={styles.primaryBtn}
                onPress={startLightningTopup}
                activeOpacity={0.85}
                accessibilityRole="button"
                accessibilityLabel={`Top up ${formatUsd(effectiveAmountUsd)} with Bitcoin Lightning`}
              >
                <Ionicons name="flash" size={19} color="#061A0E" />
                <Text style={styles.primaryBtnText}>
                  Top Up {formatUsd(effectiveAmountUsd)} via Lightning
                </Text>
              </TouchableOpacity>
              {showStoreButton ? null : null}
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
              <ActivityIndicator size="large" color={PINE_LIGHTNING_GREEN} />
              <Text style={[styles.panelTitle, { color: theme.colors.text, marginTop: 12 }]}>
                Creating Lightning Invoice…
              </Text>
              <Text
                style={[
                  styles.panelSubtext,
                  { color: theme.colors.textSecondary, textAlign: 'center' },
                ]}
              >
                Fetching live {formatUsd(effectiveAmountUsd)} satoshi rate from BTCPay Server
                Server…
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
                  {formatUsd(invoice.amountUsd)} Top-Up • Expires in{' '}
                  {formatCountdown(remainingMs)}
                </Text>
              </View>

              <TouchableOpacity
                style={styles.primaryBtn}
                onPress={handlePayWithWallet}
                activeOpacity={0.85}
              >
                <Ionicons name="flash" size={19} color="#061A0E" />
                <Text style={styles.primaryBtnText}>Pay with Lightning Wallet</Text>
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
                <ActivityIndicator color={PINE_LIGHTNING_GREEN} size="small" />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.statusTitle, { color: theme.colors.text }]}>
                    {invoiceStatus === 'Processing'
                      ? 'Payment detected — confirming…'
                      : 'Waiting for Lightning settlement…'}
                  </Text>
                  <Text style={[styles.statusSub, { color: theme.colors.textSecondary }]}>
                    Auto-credits your anonymous wallet as soon as payment settles.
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
                      'Notes & Transcripts Lightning Top-Up Invoice'
                    )
                  }
                >
                  <Ionicons
                    name={copiedKey === 'bolt11' ? 'checkmark' : 'copy-outline'}
                    size={16}
                    color={theme.colors.accent}
                  />
                  <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                    {copiedKey === 'bolt11' ? 'Copied BOLT11' : 'Copy BOLT11'}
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
                    <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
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
                  {showInvoiceDetails ? 'Hide raw invoice' : 'Show invoice details'}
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
                  Change top-up amount
                </Text>
              </TouchableOpacity>
            </View>
          ) : null}

          {/* EXPIRED / ERROR / NOT CONFIGURED */}
          {phase === 'invoice_expired' ||
          phase === 'error' ||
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
                  ? 'Lightning Invoice Expired'
                  : phase === 'not_configured'
                    ? 'Lightning Top-Ups Coming Right Up'
                    : 'Could Not Load Top-Up'}
              </Text>
              <Text style={[styles.panelSubtext, { color: theme.colors.textSecondary }]}>
                {phase === 'invoice_expired'
                  ? 'Lightning quotes expire after 15 minutes to guarantee accurate exchange rates. If you just paid, tap Check Payment Status first; otherwise generate a fresh invoice.'
                  : phase === 'not_configured'
                    ? 'The Notes & Transcripts BTCPay Server is finishing initial setup. Your existing notes, local search, and Obsidian exports work 100% offline in the meantime.'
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
                  <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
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
                  <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                    Back
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.primaryBtn, { flex: 1, marginTop: 0 }]}
                  onPress={startLightningTopup}
                >
                  <Text style={styles.primaryBtnText}>Try Again</Text>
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
                  Every transcript and Obsidian-ready `.md` note is saved permanently on your
                  device (`Documents/pine_notes/` + iCloud/Google Backup). At $0.00 balance,
                  100% of existing notes & local search stay yours forever.
                </Text>
              </View>
            </View>

            <View style={[styles.promiseRow, { marginTop: 12 }]}>
              <Ionicons name="shield-checkmark-outline" size={18} color={theme.colors.accent} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.promiseTitle, { color: theme.colors.text }]}>
                  Zero Accounts, Zero Tracking
                </Text>
                <Text style={[styles.promiseBody, { color: theme.colors.textSecondary }]}>
                  No email, no login, no IP logging, and private/subscriber feeds are skipped
                  automatically. Only an anonymous `pine_...` credit key tracks your balance.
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
                  Backup / Restore Credit Key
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
                      Your Anonymous Credit Key
                    </Text>
                    <Text
                      selectable
                      style={[styles.monoPreview, { color: theme.colors.text }]}
                    >
                      {truncateMiddle(wallet.creditKey, 14, 10)}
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
                            'Notes & Transcripts Anonymous Credit Key'
                          )
                        }
                      >
                        <Ionicons
                          name={copiedKey === 'walletKey' ? 'checkmark' : 'copy-outline'}
                          size={15}
                          color={theme.colors.accent}
                        />
                        <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                          {copiedKey === 'walletKey' ? 'Copied Key' : 'Copy Key'}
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
                    placeholder="pine_..."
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
    </Modal>
  );
}

/** Backwards-compatible alias per #74. */
export const NotesPaywallModal = NotesCreditsModal;

const styles = StyleSheet.create({
  container: { flex: 1 },
  scrollContent: { paddingHorizontal: 16, gap: 14 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  channelBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: 'rgba(29, 185, 84, 0.14)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(29, 185, 84, 0.4)',
  },
  channelBadgeText: {
    color: PINE_LIGHTNING_GREEN,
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
    backgroundColor: PINE_DARK_BG,
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: PINE_HERO_BORDER,
    gap: 14,
  },
  heroLogoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  heroTitleCol: { flex: 1 },
  heroTitle: {
    color: PINE_HERO_TEXT,
    fontSize: 20,
    fontWeight: '800',
  },
  heroSubtitle: {
    color: PINE_HERO_SUBTEXT,
    fontSize: 12.5,
    marginTop: 2,
    lineHeight: 17,
  },
  balanceBox: {
    backgroundColor: 'rgba(6, 26, 14, 0.65)',
    borderRadius: 12,
    padding: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: PINE_HERO_BORDER,
  },
  balanceHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  balanceCaption: {
    color: PINE_HERO_SUBTEXT,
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
    color: PINE_HERO_SUBTEXT,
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
    color: PINE_HERO_SUBTEXT,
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
    height: 38,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 14,
    fontVariant: ['tabular-nums'],
  },
  estLine: {
    fontSize: 12.5,
    lineHeight: 17,
    marginTop: 12,
  },
  primaryBtn: {
    marginTop: 14,
    backgroundColor: PINE_LIGHTNING_GREEN,
    borderRadius: 11,
    height: 46,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  primaryBtnText: {
    color: '#061A0E',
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
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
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
    backgroundColor: PINE_LIGHTNING_GREEN,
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
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    marginTop: 4,
  },
  restoreRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 8,
  },
  restoreInput: {
    flex: 1,
    height: 40,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 13.5,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  restoreSubmitBtn: {
    paddingHorizontal: 16,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Clipboard,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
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
import { PineTheme } from '../theme/theme';
import {
  buildBoostagramPayload,
  buildKeysendFallbackInfo,
  buildWalletDeepLink,
  calculateValueSplits,
  DEFAULT_ZAP_PRESET_SATS,
  formatBoostagramComment,
  formatSats,
  LIGHTNING_WALLETS,
  LnurlPayInvoiceResult,
  requestLnurlPayInvoice,
  ValueBlock,
  ValueSplitAllocation,
  WalletAppDescriptor,
} from '../engine/v4v/value4value';

export interface BoostZapModalProps {
  visible: boolean;
  onClose: () => void;
  valueBlock: ValueBlock;
  podcastTitle: string;
  feedUrl: string;
  episodeTitle?: string;
  episodeGuid?: string;
  positionMs?: number;
  theme: PineTheme;
  zapTarget?: 'episode' | 'podcast';
}

const MAX_ZAP_SATS = 10_000_000;

function allocationKey(alloc: ValueSplitAllocation, index: number): string {
  return `${alloc.recipient.type}:${alloc.recipient.address}:${index}`;
}

function truncateAddress(address: string): string {
  if (address.length <= 28) return address;
  return `${address.slice(0, 14)}…${address.slice(-10)}`;
}

/**
 * Downcast-styled Podcasting 2.0 Value-for-Value (V4V) one-time Zap / Boostagram modal.
 *
 * - Supports one-time Episode Zaps and Podcast Zaps (no realtime streaming).
 * - Zero custody & zero account setup: resolves live BOLT11 invoices via LNURL-pay
 *   and hands off to any Lightning wallet installed on iOS or Android.
 * - Transparent creator split breakdown with multi-recipient step-through,
 *   Copy BOLT11 fallback, and Keysend Node Pubkey + Boostagram TLV fallback.
 */
export function BoostZapModal({
  visible,
  onClose,
  valueBlock,
  podcastTitle,
  feedUrl,
  episodeTitle,
  episodeGuid,
  positionMs,
  theme,
  zapTarget,
}: BoostZapModalProps) {
  const insets = useSafeAreaInsets();
  const resolvedTarget: 'episode' | 'podcast' =
    zapTarget ?? (episodeTitle ? 'episode' : 'podcast');
  const targetTitle = resolvedTarget === 'episode' ? 'Episode Zap' : 'Podcast Zap';

  const [selectedSats, setSelectedSats] = useState<number>(1000);
  const [customSatsInput, setCustomSatsInput] = useState<string>('1000');
  const [senderName, setSenderName] = useState<string>('');
  const [message, setMessage] = useState<string>('');

  const [availableWallets, setAvailableWallets] = useState<WalletAppDescriptor[]>([
    LIGHTNING_WALLETS[0],
  ]);
  const [selectedWalletId, setSelectedWalletId] = useState<string>('default');

  const [invoicesByKey, setInvoicesByKey] = useState<
    Record<string, LnurlPayInvoiceResult>
  >({});
  const [openedKeys, setOpenedKeys] = useState<Record<string, boolean>>({});
  const [paidKeys, setPaidKeys] = useState<Record<string, boolean>>({});
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [resolvingKey, setResolvingKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const awaitingReturnKeyRef = useRef<string | null>(null);
  const appStateRef = useRef<string>(AppState.currentState ?? 'active');
  const paidKeysRef = useRef<Record<string, boolean>>({});
  paidKeysRef.current = paidKeys;

  const suggestedSats = useMemo(() => {
    if (!valueBlock.suggestedBtc || !Number.isFinite(valueBlock.suggestedBtc)) {
      return undefined;
    }
    const sats = Math.round(valueBlock.suggestedBtc * 100_000_000);
    return sats >= 1 && sats <= MAX_ZAP_SATS ? sats : undefined;
  }, [valueBlock.suggestedBtc]);

  const effectiveSats = useMemo(() => {
    const parsed = Number.parseInt(customSatsInput.replace(/[^0-9]/g, ''), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(parsed, MAX_ZAP_SATS);
    }
    return selectedSats > 0 ? selectedSats : 0;
  }, [customSatsInput, selectedSats]);

  const allocations = useMemo(
    () => calculateValueSplits(valueBlock, effectiveSats),
    [valueBlock, effectiveSats]
  );

  const allEntries = useMemo(
    () =>
      allocations.map((alloc, index) => ({
        alloc,
        index,
        key: allocationKey(alloc, index),
      })),
    [allocations]
  );

  const lnAddressAllocations = useMemo(
    () => allEntries.filter((entry) => entry.alloc.recipient.type === 'lnaddress'),
    [allEntries]
  );

  const nodeAllocations = useMemo(
    () => allEntries.filter((entry) => entry.alloc.recipient.type === 'node'),
    [allEntries]
  );

  const positionSec =
    typeof positionMs === 'number' && Number.isFinite(positionMs) && positionMs > 0
      ? Math.floor(positionMs / 1000)
      : undefined;

  const boostagramPayload = useMemo(
    () =>
      buildBoostagramPayload({
        podcastTitle,
        feedUrl,
        episodeTitle: resolvedTarget === 'episode' ? episodeTitle : undefined,
        episodeGuid: resolvedTarget === 'episode' ? episodeGuid : undefined,
        positionSec: resolvedTarget === 'episode' ? positionSec : undefined,
        totalSats: effectiveSats,
        senderName,
        message,
      }),
    [
      podcastTitle,
      feedUrl,
      resolvedTarget,
      episodeTitle,
      episodeGuid,
      positionSec,
      effectiveSats,
      senderName,
      message,
    ]
  );

  const boostagramJson = useMemo(
    () => JSON.stringify(boostagramPayload),
    [boostagramPayload]
  );

  const lnurlComment = useMemo(
    () =>
      formatBoostagramComment({
        podcastTitle,
        episodeTitle: resolvedTarget === 'episode' ? episodeTitle : undefined,
        senderName,
        message,
        positionSec: resolvedTarget === 'episode' ? positionSec : undefined,
        zapTarget: resolvedTarget,
      }),
    [podcastTitle, resolvedTarget, episodeTitle, senderName, message, positionSec]
  );

  const selectedWallet = useMemo(
    () =>
      availableWallets.find((w) => w.id === selectedWalletId) ?? LIGHTNING_WALLETS[0],
    [availableWallets, selectedWalletId]
  );

  const zeusInstalled = useMemo(
    () => availableWallets.some((w) => w.id === 'zeusln'),
    [availableWallets]
  );

  const valueBlockSignature = useMemo(() => JSON.stringify(valueBlock), [valueBlock]);

  const resetTransientPaymentState = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    awaitingReturnKeyRef.current = null;
    setInvoicesByKey({});
    setOpenedKeys({});
    setPaidKeys({});
    setActiveKey(null);
    setResolvingKey(null);
    setErrorMessage(null);
  }, []);

  // Reset full payment state whenever modal opens or target/valueBlock/sat amount changes
  useEffect(() => {
    if (!visible) {
      abortRef.current?.abort();
      abortRef.current = null;
      awaitingReturnKeyRef.current = null;
      return;
    }
    resetTransientPaymentState();
  }, [
    visible,
    valueBlockSignature,
    podcastTitle,
    feedUrl,
    episodeTitle,
    episodeGuid,
    resolvedTarget,
    effectiveSats,
    resetTransientPaymentState,
  ]);

  // Editing Boostagram senderName/message only invalidates unpaid cached invoices (preserves paidKeys)
  useEffect(() => {
    if (!visible) return;
    abortRef.current?.abort();
    abortRef.current = null;
    setResolvingKey(null);
    setInvoicesByKey((prev) => {
      const entries = Object.entries(prev);
      if (entries.length === 0) return prev;
      const next: Record<string, LnurlPayInvoiceResult> = {};
      for (const [key, inv] of entries) {
        if (paidKeysRef.current[key]) {
          next[key] = inv;
        }
      }
      return next;
    });
  }, [visible, senderName, message]);

  // Auto-detect installed Lightning wallets when modal opens
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;

    const probeWallets = async () => {
      const specificWallets = LIGHTNING_WALLETS.slice(1);
      const checks = await Promise.allSettled(
        specificWallets.map(async (wallet) => {
          const supported = await Linking.canOpenURL(wallet.probeUrl);
          return supported ? wallet : null;
        })
      );

      if (cancelled) return;
      const detected: WalletAppDescriptor[] = [LIGHTNING_WALLETS[0]];
      for (const result of checks) {
        if (result.status === 'fulfilled' && result.value) {
          detected.push(result.value);
        }
      }
      setAvailableWallets(detected);
      setSelectedWalletId((prev) =>
        detected.some((w) => w.id === prev) ? prev : 'default'
      );
    };

    probeWallets().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [visible]);

  // Mark pending recipient as Paid when user returns from their Lightning wallet
  useEffect(() => {
    if (!visible) return;
    const subscription = AppState.addEventListener('change', (nextState) => {
      const prevState = appStateRef.current;
      appStateRef.current = nextState;
      if (
        (prevState === 'background' || prevState === 'inactive') &&
        nextState === 'active' &&
        awaitingReturnKeyRef.current
      ) {
        const key = awaitingReturnKeyRef.current;
        awaitingReturnKeyRef.current = null;
        setPaidKeys((prev) => ({ ...prev, [key]: true }));
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
          () => {}
        );
      }
    });

    return () => {
      subscription.remove();
    };
  }, [visible]);

  // Cleanup timers and aborts on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const flashCopied = useCallback((label: string) => {
    setCopiedLabel(label);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      setCopiedLabel(null);
    }, 2400);
  }, []);

  const copyTextSafe = useCallback(
    async (text: string, label: string, shareTitle: string) => {
      try {
        Clipboard.setString(text);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
          () => {}
        );
        flashCopied(label);
      } catch {
        // Fallback to native share sheet if OS clipboard is unavailable
        try {
          await Share.share({ title: shareTitle, message: text });
        } catch {
          // User cancelled share sheet
        }
      }
    },
    [flashCopied]
  );

  const handleSelectPreset = useCallback((sats: number) => {
    setSelectedSats(sats);
    setCustomSatsInput(String(sats));
    Haptics.selectionAsync().catch(() => {});
  }, []);

  const handleCustomSatsChange = useCallback((text: string) => {
    const digitsOnly = text.replace(/[^0-9]/g, '');
    setCustomSatsInput(digitsOnly);
    const parsed = Number.parseInt(digitsOnly, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      setSelectedSats(Math.min(parsed, MAX_ZAP_SATS));
    } else {
      setSelectedSats(0);
    }
  }, []);

  const ensureInvoiceForRecipient = useCallback(
    async (
      entry: { alloc: ValueSplitAllocation; key: string },
      forceFresh = false
    ): Promise<LnurlPayInvoiceResult | null> => {
      const existing = forceFresh ? undefined : invoicesByKey[entry.key];
      if (existing) return existing;

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setErrorMessage(null);
      setActiveKey(entry.key);
      setResolvingKey(entry.key);

      try {
        const result = await requestLnurlPayInvoice(
          entry.alloc.recipient.address,
          entry.alloc.sats,
          lnurlComment,
          controller.signal
        );
        if (controller.signal.aborted) return null;
        setInvoicesByKey((prev) => ({ ...prev, [entry.key]: result }));
        return result;
      } catch (err) {
        if (controller.signal.aborted) return null;
        const msg =
          err instanceof Error
            ? err.message
            : 'Unable to fetch Lightning invoice for this recipient.';
        setErrorMessage(`${entry.alloc.recipient.name}: ${msg}`);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(
          () => {}
        );
        return null;
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setResolvingKey((prev) => (prev === entry.key ? null : prev));
      }
    },
    [invoicesByKey, lnurlComment]
  );

  const launchBolt11InWallet = useCallback(
    async (entryKey: string, recipientName: string, bolt11: string) => {
      setErrorMessage(null);
      const primaryUrl = buildWalletDeepLink(selectedWallet.scheme, bolt11);

      try {
        awaitingReturnKeyRef.current = entryKey;
        setOpenedKeys((prev) => ({ ...prev, [entryKey]: true }));
        await Linking.openURL(primaryUrl);
        return;
      } catch {
        // If user selected a specific wallet scheme that failed, try universal lightning:
        if (selectedWallet.scheme !== 'lightning') {
          try {
            const fallbackUrl = buildWalletDeepLink('lightning', bolt11);
            await Linking.openURL(fallbackUrl);
            return;
          } catch {
            // Fall through to helpful copy guidance
          }
        }
      }

      awaitingReturnKeyRef.current = null;
      setErrorMessage(
        `No Lightning wallet opened for ${recipientName}. Tap "Copy BOLT11 Invoice" below and paste it into any Lightning wallet.`
      );
    },
    [selectedWallet.scheme]
  );

  const handleZapLnAddressEntry = useCallback(
    async (
      entry: { alloc: ValueSplitAllocation; key: string },
      forceFresh = false
    ) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      const invoice = await ensureInvoiceForRecipient(entry, forceFresh);
      if (!invoice) return;
      await launchBolt11InWallet(
        entry.key,
        entry.alloc.recipient.name,
        invoice.bolt11
      );
    },
    [ensureInvoiceForRecipient, launchBolt11InWallet]
  );

  const handleCopyBolt11Entry = useCallback(
    async (
      entry: { alloc: ValueSplitAllocation; key: string },
      forceFresh = false
    ) => {
      const invoice = await ensureInvoiceForRecipient(entry, forceFresh);
      if (!invoice) return;
      await copyTextSafe(
        invoice.bolt11,
        `Copied BOLT11 (${entry.alloc.recipient.name})`,
        `${targetTitle} BOLT11 Invoice`
      );
    },
    [copyTextSafe, ensureInvoiceForRecipient, targetTitle]
  );

  const handleLaunchKeysendNode = useCallback(
    async (entry: { alloc: ValueSplitAllocation; key: string }) => {
      setErrorMessage(null);
      setActiveKey(entry.key);
      const info = buildKeysendFallbackInfo(
        entry.alloc.recipient,
        entry.alloc.sats,
        boostagramJson
      );
      const preferZeus = selectedWallet.id === 'zeusln' || zeusInstalled;
      const primaryUrl = preferZeus ? info.zeusDeepLinkUrl : info.deepLinkUrl;

      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      // Copy optional Boostagram message to clipboard so users can paste it
      // directly into Zeus's Keysend message field after entering the sat amount.
      const trimmedBoostMsg = message.trim();
      if (trimmedBoostMsg) {
        try {
          Clipboard.setString(trimmedBoostMsg);
        } catch {
          // Non-fatal
        }
      }
      try {
        awaitingReturnKeyRef.current = entry.key;
        setOpenedKeys((prev) => ({ ...prev, [entry.key]: true }));
        flashCopied(
          trimmedBoostMsg
            ? `Enter ${formatSats(entry.alloc.sats)} sats in wallet (message copied)`
            : `Enter ${formatSats(entry.alloc.sats)} sats in wallet`
        );
        await Linking.openURL(primaryUrl);
        return;
      } catch {
        if (preferZeus) {
          try {
            await Linking.openURL(info.deepLinkUrl);
            return;
          } catch {
            // Fall through to manual copy message
          }
        }
      }

      awaitingReturnKeyRef.current = null;
      setErrorMessage(
        `No keysend wallet opened for ${entry.alloc.recipient.name}. Use "Copy Node Pubkey & Boostagram" to send via a keysend-capable wallet (Zeus, Alby, Fountain, or NWC).`
      );
    },
    [boostagramJson, flashCopied, message, selectedWallet.id, zeusInstalled]
  );

  const handleCopyKeysendNode = useCallback(
    async (entry: { alloc: ValueSplitAllocation; key: string }) => {
      const info = buildKeysendFallbackInfo(
        entry.alloc.recipient,
        entry.alloc.sats,
        boostagramJson
      );
      await copyTextSafe(
        info.copyText,
        `Copied Node & Boostagram (${entry.alloc.recipient.name})`,
        `${targetTitle} Keysend Details`
      );
    },
    [boostagramJson, copyTextSafe, targetTitle]
  );

  const togglePaidManually = useCallback((key: string) => {
    setPaidKeys((prev) => ({ ...prev, [key]: !prev[key] }));
    Haptics.selectionAsync().catch(() => {});
  }, []);

  const nextUnpaidEntry = useMemo(
    () => allEntries.find((e) => !paidKeys[e.key]) ?? null,
    [allEntries, paidKeys]
  );

  const totalRecipientsCount = allocations.length;
  const paidRecipientsCount = allEntries.reduce(
    (count, entry) => count + (paidKeys[entry.key] ? 1 : 0),
    0
  );
  const allRecipientsPaid =
    totalRecipientsCount > 0 && paidRecipientsCount === totalRecipientsCount;

  const primaryActionEntry = nextUnpaidEntry ?? allEntries[0] ?? null;
  const primaryActiveInvoice =
    primaryActionEntry && primaryActionEntry.alloc.recipient.type === 'lnaddress'
      ? invoicesByKey[primaryActionEntry.key]
      : undefined;

  const handlePrimaryAction = useCallback(async () => {
    if (effectiveSats <= 0 || allocations.length === 0) return;

    if (allRecipientsPaid) {
      onClose();
      return;
    }

    if (!nextUnpaidEntry) return;
    if (nextUnpaidEntry.alloc.recipient.type === 'lnaddress') {
      await handleZapLnAddressEntry(nextUnpaidEntry);
      return;
    }
    await handleLaunchKeysendNode(nextUnpaidEntry);
  }, [
    allRecipientsPaid,
    allocations.length,
    effectiveSats,
    handleLaunchKeysendNode,
    handleZapLnAddressEntry,
    nextUnpaidEntry,
    onClose,
  ]);

  const primaryButtonLabel = useMemo(() => {
    if (resolvingKey) return 'Requesting Lightning Invoice…';
    if (allRecipientsPaid) return 'Done';
    if (effectiveSats <= 0 || allocations.length === 0) return 'Enter Sat Amount';

    if (lnAddressAllocations.length === 1 && nodeAllocations.length === 0) {
      return `Zap ${formatSats(effectiveSats)} sats`;
    }

    if (nodeAllocations.length === 1 && lnAddressAllocations.length === 0) {
      return zeusInstalled || selectedWallet.id === 'zeusln'
        ? `Open in Zeus (${formatSats(effectiveSats)} sats)`
        : `Open Keysend Wallet (${formatSats(effectiveSats)} sats)`;
    }

    if (nextUnpaidEntry) {
      const { recipient, sats } = nextUnpaidEntry.alloc;
      if (recipient.type === 'lnaddress') {
        if (paidRecipientsCount === 0 && nodeAllocations.length === 0) {
          return `Zap ${formatSats(effectiveSats)} sats (1 of ${totalRecipientsCount})`;
        }
        if (paidRecipientsCount > 0) {
          return `Pay Next: ${recipient.name} (${formatSats(sats)} sats)`;
        }
        return `Zap ${recipient.name} (${formatSats(sats)} sats)`;
      }

      const keysendVerb =
        zeusInstalled || selectedWallet.id === 'zeusln'
          ? 'Open in Zeus'
          : 'Keysend';
      return `${keysendVerb}: ${recipient.name} (${formatSats(sats)} sats)`;
    }

    return `Zap ${formatSats(effectiveSats)} sats`;
  }, [
    allRecipientsPaid,
    allocations.length,
    effectiveSats,
    lnAddressAllocations.length,
    nextUnpaidEntry,
    nodeAllocations.length,
    paidRecipientsCount,
    resolvingKey,
    selectedWallet.id,
    totalRecipientsCount,
    zeusInstalled,
  ]);

  const headerSubtitle =
    resolvedTarget === 'episode' && episodeTitle
      ? `${podcastTitle} • ${episodeTitle}`
      : podcastTitle;

  const isBusy = resolvingKey !== null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <Pressable style={styles.backdrop} onPress={onClose}>
          <Pressable
            style={[
              styles.sheet,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
                paddingBottom: Math.max(18, insets.bottom + 8),
              },
            ]}
            onPress={(e) => e.stopPropagation()}
          >
            {/* Grabber handle */}
            <View style={styles.handleWrap}>
              <View
                style={[styles.handle, { backgroundColor: theme.colors.border }]}
              />
            </View>

            {/* Header */}
            <View
              style={[
                styles.header,
                { borderBottomColor: theme.colors.separator },
              ]}
            >
              <View
                style={[
                  styles.headerBoltBadge,
                  {
                    backgroundColor: theme.isDark
                      ? 'rgba(240, 178, 58, 0.16)'
                      : 'rgba(217, 138, 22, 0.14)',
                  },
                ]}
              >
                <Ionicons name="flash" size={20} color={theme.colors.starred} />
              </View>
              <View style={styles.headerTextCol}>
                <Text
                  numberOfLines={1}
                  style={[styles.headerTitle, { color: theme.colors.text }]}
                >
                  {targetTitle}
                </Text>
                <Text
                  numberOfLines={1}
                  style={[
                    styles.headerSubtitle,
                    { color: theme.colors.textSecondary },
                  ]}
                >
                  {headerSubtitle}
                </Text>
              </View>
              <TouchableOpacity
                onPress={onClose}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                accessibilityLabel="Close zap modal"
                style={styles.closeBtn}
              >
                <Ionicons
                  name="close"
                  size={22}
                  color={theme.colors.textSecondary}
                />
              </TouchableOpacity>
            </View>

            {/* Body */}
            <ScrollView
              style={styles.scroll}
              contentContainerStyle={styles.scrollContent}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {/* Completion banner */}
              {allRecipientsPaid ? (
                <View
                  style={[
                    styles.statusBanner,
                    {
                      backgroundColor: theme.colors.accentSubtle,
                      borderColor: theme.colors.accent,
                    },
                  ]}
                >
                  <Ionicons
                    name="checkmark-circle"
                    size={18}
                    color={theme.colors.accent}
                  />
                  <Text
                    style={[
                      styles.statusBannerText,
                      { color: theme.colors.text },
                    ]}
                  >
                    {targetTitle} complete! {formatSats(effectiveSats)} sats sent to{' '}
                    {totalRecipientsCount}{' '}
                    {totalRecipientsCount === 1 ? 'recipient' : 'recipients'}.
                  </Text>
                </View>
              ) : null}

              {/* Amount selector */}
              <View style={styles.sectionHeaderRow}>
                <Text
                  style={[
                    styles.sectionLabel,
                    { color: theme.colors.textSecondary },
                  ]}
                >
                  AMOUNT (SATS)
                </Text>
                {suggestedSats ? (
                  <TouchableOpacity
                    activeOpacity={0.7}
                    onPress={() => handleSelectPreset(suggestedSats)}
                  >
                    <Text
                      style={[
                        styles.suggestedHint,
                        { color: theme.colors.accent },
                      ]}
                    >
                      Suggested: {formatSats(suggestedSats)} sats
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              <View style={styles.presetGrid}>
                {DEFAULT_ZAP_PRESET_SATS.map((sats) => {
                  const isSelected = effectiveSats === sats;
                  return (
                    <TouchableOpacity
                      key={sats}
                      activeOpacity={0.75}
                      onPress={() => handleSelectPreset(sats)}
                      style={[
                        styles.presetChip,
                        {
                          backgroundColor: isSelected
                            ? theme.colors.accent
                            : theme.colors.surface,
                          borderColor: isSelected
                            ? theme.colors.accent
                            : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.presetChipText,
                          {
                            color: isSelected
                              ? theme.colors.accentText
                              : theme.colors.text,
                          },
                        ]}
                      >
                        {formatSats(sats)}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              <View
                style={[
                  styles.inputCard,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.customAmountRow}>
                  <Ionicons
                    name="flash-outline"
                    size={16}
                    color={theme.colors.starred}
                  />
                  <TextInput
                    value={customSatsInput}
                    onChangeText={handleCustomSatsChange}
                    keyboardType="number-pad"
                    placeholder="Custom sats"
                    placeholderTextColor={theme.colors.textTertiary}
                    maxLength={8}
                    style={[styles.customAmountInput, { color: theme.colors.text }]}
                  />
                  <Text
                    style={[
                      styles.satsUnitLabel,
                      { color: theme.colors.textSecondary },
                    ]}
                  >
                    sats
                  </Text>
                </View>
              </View>

              {/* Optional Boostagram inputs */}
              <Text
                style={[
                  styles.sectionLabel,
                  styles.sectionSpacing,
                  { color: theme.colors.textSecondary },
                ]}
              >
                BOOSTAGRAM (OPTIONAL)
              </Text>
              <View
                style={[
                  styles.inputCard,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <TextInput
                  value={senderName}
                  onChangeText={setSenderName}
                  placeholder="Your name or @handle"
                  placeholderTextColor={theme.colors.textTertiary}
                  maxLength={80}
                  returnKeyType="done"
                  style={[
                    styles.textInputRow,
                    {
                      color: theme.colors.text,
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: theme.colors.separator,
                    },
                  ]}
                />
                <TextInput
                  value={message}
                  onChangeText={setMessage}
                  placeholder="Add a message for the creator…"
                  placeholderTextColor={theme.colors.textTertiary}
                  multiline
                  maxLength={400}
                  style={[styles.messageInput, { color: theme.colors.text }]}
                />
              </View>

              {/* Wallet picker */}
              <Text
                style={[
                  styles.sectionLabel,
                  styles.sectionSpacing,
                  { color: theme.colors.textSecondary },
                ]}
              >
                LIGHTNING WALLET
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.walletRow}
              >
                {availableWallets.map((wallet) => {
                  const selected = wallet.id === selectedWallet.id;
                  return (
                    <TouchableOpacity
                      key={wallet.id}
                      activeOpacity={0.75}
                      onPress={() => {
                        setSelectedWalletId(wallet.id);
                        Haptics.selectionAsync().catch(() => {});
                      }}
                      style={[
                        styles.walletChip,
                        {
                          backgroundColor: selected
                            ? theme.colors.accentSubtle
                            : theme.colors.surface,
                          borderColor: selected
                            ? theme.colors.accent
                            : theme.colors.border,
                        },
                      ]}
                    >
                      <Ionicons
                        name={wallet.id === 'default' ? 'wallet-outline' : 'flash-outline'}
                        size={14}
                        color={
                          selected
                            ? theme.colors.accent
                            : theme.colors.textSecondary
                        }
                      />
                      <Text
                        style={[
                          styles.walletChipText,
                          {
                            color: selected
                              ? theme.colors.accent
                              : theme.colors.text,
                            fontWeight: selected ? '600' : '500',
                          },
                        ]}
                      >
                        {wallet.name}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
              {availableWallets.length === 1 ? (
                <Text
                  style={[
                    styles.helperText,
                    { color: theme.colors.textTertiary },
                  ]}
                >
                  Opens your device&apos;s default Lightning wallet (Phoenix, Zeus, Alby Go,
                  Primal, Breez, Strike, Wallet of Satoshi, BlueWallet, etc.).
                </Text>
              ) : null}

              {/* Creator Split Breakdown */}
              <View style={[styles.sectionHeaderRow, styles.sectionSpacing]}>
                <Text
                  style={[
                    styles.sectionLabel,
                    { color: theme.colors.textSecondary },
                  ]}
                >
                  CREATOR SPLIT BREAKDOWN
                </Text>
                {totalRecipientsCount > 1 && paidRecipientsCount > 0 ? (
                  <Text
                    style={[
                      styles.progressCount,
                      { color: theme.colors.accent },
                    ]}
                  >
                    {paidRecipientsCount} of {totalRecipientsCount} paid
                  </Text>
                ) : null}
              </View>

              <View
                style={[
                  styles.splitsCard,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                {allocations.length === 0 ? (
                  <Text
                    style={[
                      styles.emptySplitsText,
                      { color: theme.colors.textSecondary },
                    ]}
                  >
                    Enter at least 1 sat to preview creator splits.
                  </Text>
                ) : (
                  allocations.map((alloc, idx) => {
                    const key = allocationKey(alloc, idx);
                    const isPaid = Boolean(paidKeys[key]);
                    const isOpened = Boolean(openedKeys[key]);
                    const isResolving = resolvingKey === key;
                    const resolvedInv = invoicesByKey[key];
                    const isNode = alloc.recipient.type === 'node';
                    const isLast = idx === allocations.length - 1;

                    return (
                      <View
                        key={key}
                        style={[
                          styles.splitRow,
                          !isLast && {
                            borderBottomWidth: StyleSheet.hairlineWidth,
                            borderBottomColor: theme.colors.separator,
                          },
                          activeKey === key &&
                            !isPaid && {
                              backgroundColor: theme.colors.surfaceHighlight,
                            },
                        ]}
                      >
                        <View style={styles.splitTopLine}>
                          <View style={styles.splitNameWrap}>
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.splitName,
                                { color: theme.colors.text },
                              ]}
                            >
                              {alloc.recipient.name}
                            </Text>
                            {alloc.recipient.fee ? (
                              <View
                                style={[
                                  styles.miniTag,
                                  {
                                    backgroundColor: theme.colors.badgeBackground,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.miniTagText,
                                    { color: theme.colors.badgeText },
                                  ]}
                                >
                                  Fee
                                </Text>
                              </View>
                            ) : null}
                            {isNode ? (
                              <View
                                style={[
                                  styles.miniTag,
                                  {
                                    backgroundColor: theme.isDark
                                      ? 'rgba(240, 165, 56, 0.16)'
                                      : 'rgba(199, 119, 0, 0.12)',
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.miniTagText,
                                    { color: theme.colors.warning },
                                  ]}
                                >
                                  Keysend
                                </Text>
                              </View>
                            ) : nodeAllocations.length > 0 ? (
                              <View
                                style={[
                                  styles.miniTag,
                                  {
                                    backgroundColor: theme.colors.accentSubtle,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.miniTagText,
                                    { color: theme.colors.accent },
                                  ]}
                                >
                                  LN Address
                                </Text>
                              </View>
                            ) : null}
                          </View>

                          <Text
                            style={[
                              styles.splitAmount,
                              { color: theme.colors.text },
                            ]}
                          >
                            {alloc.percentage}% ({formatSats(alloc.sats)} sats)
                          </Text>
                        </View>

                        <View style={styles.splitMetaLine}>
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.splitAddress,
                              { color: theme.colors.textTertiary },
                            ]}
                          >
                            {truncateAddress(alloc.recipient.address)}
                            {alloc.recipient.customKey
                              ? ` • TLV ${alloc.recipient.customKey}${
                                  alloc.recipient.customValue
                                    ? `:${alloc.recipient.customValue}`
                                    : ''
                                }`
                              : ''}
                          </Text>

                          {isPaid ? (
                            <TouchableOpacity
                              activeOpacity={0.7}
                              onPress={() => togglePaidManually(key)}
                              style={[
                                styles.paidPill,
                                { backgroundColor: theme.colors.accentSubtle },
                              ]}
                            >
                              <Ionicons
                                name="checkmark-circle"
                                size={13}
                                color={theme.colors.accent}
                              />
                              <Text
                                style={[
                                  styles.paidPillText,
                                  { color: theme.colors.accent },
                                ]}
                              >
                                Paid
                              </Text>
                            </TouchableOpacity>
                          ) : isResolving ? (
                            <ActivityIndicator
                              size="small"
                              color={theme.colors.accent}
                            />
                          ) : null}
                        </View>

                        {/* Per-recipient action chips for multi-recipient or node recipients */}
                        {(totalRecipientsCount > 1 || isNode || resolvedInv || isOpened) ? (
                          <View style={styles.recipientActionsRow}>
                            {isNode ? (
                              <>
                                <TouchableOpacity
                                  activeOpacity={0.75}
                                  disabled={isBusy}
                                  onPress={() =>
                                    handleLaunchKeysendNode({ alloc, key })
                                  }
                                  style={[
                                    styles.smallActionBtn,
                                    {
                                      backgroundColor: theme.colors.accentSubtle,
                                      borderColor: theme.colors.accent,
                                    },
                                  ]}
                                >
                                  <Ionicons
                                    name="flash-outline"
                                    size={13}
                                    color={theme.colors.accent}
                                  />
                                  <Text
                                    style={[
                                      styles.smallActionText,
                                      { color: theme.colors.accent },
                                    ]}
                                  >
                                    {zeusInstalled || selectedWallet.id === 'zeusln'
                                      ? 'Open in Zeus'
                                      : 'Open Wallet'}
                                  </Text>
                                </TouchableOpacity>

                                <TouchableOpacity
                                  activeOpacity={0.75}
                                  onPress={() =>
                                    handleCopyKeysendNode({ alloc, key })
                                  }
                                  style={[
                                    styles.smallActionBtn,
                                    {
                                      backgroundColor: theme.colors.surfaceElevated,
                                      borderColor: theme.colors.border,
                                    },
                                  ]}
                                >
                                  <Ionicons
                                    name="copy-outline"
                                    size={13}
                                    color={theme.colors.textSecondary}
                                  />
                                  <Text
                                    style={[
                                      styles.smallActionText,
                                      { color: theme.colors.text },
                                    ]}
                                  >
                                    Copy Node &amp; Boostagram
                                  </Text>
                                </TouchableOpacity>
                              </>
                            ) : (
                              <>
                                {totalRecipientsCount > 1 ? (
                                  <TouchableOpacity
                                    activeOpacity={0.75}
                                    disabled={isBusy}
                                    onPress={() =>
                                      handleZapLnAddressEntry(
                                        { alloc, key },
                                        Boolean(paidKeys[key])
                                      )
                                    }
                                    style={[
                                      styles.smallActionBtn,
                                      {
                                        backgroundColor: isPaid
                                          ? theme.colors.surfaceElevated
                                          : theme.colors.accentSubtle,
                                        borderColor: isPaid
                                          ? theme.colors.border
                                          : theme.colors.accent,
                                      },
                                    ]}
                                  >
                                    <Ionicons
                                      name="flash-outline"
                                      size={13}
                                      color={
                                        isPaid
                                          ? theme.colors.textSecondary
                                          : theme.colors.accent
                                      }
                                    />
                                    <Text
                                      style={[
                                        styles.smallActionText,
                                        {
                                          color: isPaid
                                            ? theme.colors.textSecondary
                                            : theme.colors.accent,
                                        },
                                      ]}
                                    >
                                      {isPaid ? 'Pay Again' : 'Pay Now'}
                                    </Text>
                                  </TouchableOpacity>
                                ) : null}

                                <TouchableOpacity
                                  activeOpacity={0.75}
                                  disabled={isBusy}
                                  onPress={() =>
                                    handleCopyBolt11Entry(
                                      { alloc, key },
                                      Boolean(paidKeys[key])
                                    )
                                  }
                                  style={[
                                    styles.smallActionBtn,
                                    {
                                      backgroundColor: theme.colors.surfaceElevated,
                                      borderColor: theme.colors.border,
                                    },
                                  ]}
                                >
                                  <Ionicons
                                    name="copy-outline"
                                    size={13}
                                    color={theme.colors.textSecondary}
                                  />
                                  <Text
                                    style={[
                                      styles.smallActionText,
                                      { color: theme.colors.text },
                                    ]}
                                  >
                                    Copy BOLT11
                                  </Text>
                                </TouchableOpacity>
                              </>
                            )}

                            {isOpened && !isPaid ? (
                              <TouchableOpacity
                                activeOpacity={0.75}
                                onPress={() => togglePaidManually(key)}
                                style={[
                                  styles.smallActionBtn,
                                  {
                                    backgroundColor: theme.colors.surfaceElevated,
                                    borderColor: theme.colors.border,
                                  },
                                ]}
                              >
                                <Ionicons
                                  name="checkmark-outline"
                                  size={13}
                                  color={theme.colors.accent}
                                />
                                <Text
                                  style={[
                                    styles.smallActionText,
                                    { color: theme.colors.accent },
                                  ]}
                                >
                                  Mark Paid
                                </Text>
                              </TouchableOpacity>
                            ) : null}
                          </View>
                        ) : null}
                      </View>
                    );
                  })
                )}
              </View>

              {/* Keysend explanation notice when node recipients exist */}
              {nodeAllocations.length > 0 ? (
                <View
                  style={[
                    styles.infoBox,
                    {
                      backgroundColor: theme.isDark
                        ? 'rgba(240, 165, 56, 0.10)'
                        : 'rgba(199, 119, 0, 0.08)',
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Ionicons
                    name="information-circle-outline"
                    size={16}
                    color={theme.colors.warning}
                    style={{ marginTop: 1 }}
                  />
                  <Text
                    style={[
                      styles.infoBoxText,
                      { color: theme.colors.textSecondary },
                    ]}
                  >
                    {lnAddressAllocations.length === 0
                      ? 'This feed uses Lightning Keysend node addresses instead of Lightning Addresses. Launch a keysend-capable wallet (like Zeus) or copy the Node Pubkey & Boostagram TLV (7629169) to pay from any keysend/NWC wallet.'
                      : 'Keysend node recipients do not issue BOLT11 invoices. Open them in a keysend-capable wallet (like Zeus) or copy their Node Pubkey & Boostagram TLV.'}
                  </Text>
                </View>
              ) : null}

              {/* Multi-recipient hint */}
              {totalRecipientsCount > 1 && !allRecipientsPaid ? (
                <Text
                  style={[
                    styles.helperText,
                    { color: theme.colors.textTertiary },
                  ]}
                >
                  Non-custodial splits open your wallet once per recipient and mark
                  each ✓ Paid when you return to Spruce.
                </Text>
              ) : null}

              {/* Copied toast */}
              {copiedLabel ? (
                <View
                  style={[
                    styles.feedbackBanner,
                    {
                      backgroundColor: theme.colors.accentSubtle,
                      borderColor: theme.colors.accent,
                    },
                  ]}
                >
                  <Ionicons
                    name="checkmark-circle-outline"
                    size={16}
                    color={theme.colors.accent}
                  />
                  <Text
                    style={[
                      styles.feedbackText,
                      { color: theme.colors.accent },
                    ]}
                  >
                    {copiedLabel}
                  </Text>
                </View>
              ) : null}

              {/* Error banner */}
              {errorMessage ? (
                <View
                  style={[
                    styles.feedbackBanner,
                    {
                      backgroundColor: theme.isDark
                        ? 'rgba(239, 83, 80, 0.14)'
                        : 'rgba(201, 48, 44, 0.10)',
                      borderColor: theme.colors.destructive,
                    },
                  ]}
                >
                  <Ionicons
                    name="alert-circle-outline"
                    size={16}
                    color={theme.colors.destructive}
                  />
                  <Text
                    style={[
                      styles.feedbackText,
                      { color: theme.colors.destructive },
                    ]}
                  >
                    {errorMessage}
                  </Text>
                </View>
              ) : null}
            </ScrollView>

            {/* Footer CTA + Fallback copy */}
            <View
              style={[
                styles.footer,
                { borderTopColor: theme.colors.separator },
              ]}
            >
              <TouchableOpacity
                activeOpacity={0.8}
                disabled={isBusy || effectiveSats <= 0 || allocations.length === 0}
                onPress={handlePrimaryAction}
                style={[
                  styles.primaryBtn,
                  {
                    backgroundColor:
                      effectiveSats <= 0 || allocations.length === 0
                        ? theme.colors.border
                        : theme.colors.accent,
                    opacity: isBusy ? 0.78 : 1,
                  },
                ]}
              >
                {isBusy ? (
                  <ActivityIndicator
                    size="small"
                    color={theme.colors.accentText}
                    style={{ marginRight: 8 }}
                  />
                ) : (
                  <Ionicons
                    name={allRecipientsPaid ? 'checkmark-circle' : 'flash'}
                    size={18}
                    color={theme.colors.accentText}
                    style={{ marginRight: 6 }}
                  />
                )}
                <Text
                  numberOfLines={1}
                  style={[
                    styles.primaryBtnText,
                    { color: theme.colors.accentText },
                  ]}
                >
                  {primaryButtonLabel}
                </Text>
              </TouchableOpacity>

              {/* Secondary Copy fallback for the next recipient (BOLT11 or Keysend Node) */}
              {!allRecipientsPaid && nextUnpaidEntry && effectiveSats > 0 ? (
                nextUnpaidEntry.alloc.recipient.type === 'lnaddress' ? (
                  <TouchableOpacity
                    activeOpacity={0.75}
                    disabled={isBusy}
                    onPress={() => {
                      const alreadyPaid = Boolean(paidKeys[nextUnpaidEntry.key]);
                      if (primaryActiveInvoice && !alreadyPaid) {
                        copyTextSafe(
                          primaryActiveInvoice.bolt11,
                          totalRecipientsCount === 1
                            ? 'Copied BOLT11 Invoice'
                            : `Copied BOLT11 (${nextUnpaidEntry.alloc.recipient.name})`,
                          `${targetTitle} BOLT11 Invoice`
                        );
                      } else {
                        handleCopyBolt11Entry(nextUnpaidEntry, alreadyPaid);
                      }
                    }}
                    style={[
                      styles.secondaryBtn,
                      {
                        backgroundColor: theme.colors.surface,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Ionicons
                      name="copy-outline"
                      size={15}
                      color={theme.colors.accent}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.secondaryBtnText,
                        { color: theme.colors.accent },
                      ]}
                    >
                      {totalRecipientsCount === 1
                        ? 'Copy BOLT11 Invoice'
                        : `Copy ${nextUnpaidEntry.alloc.recipient.name} BOLT11 Invoice`}
                    </Text>
                  </TouchableOpacity>
                ) : (
                  <TouchableOpacity
                    activeOpacity={0.75}
                    onPress={() => handleCopyKeysendNode(nextUnpaidEntry)}
                    style={[
                      styles.secondaryBtn,
                      {
                        backgroundColor: theme.colors.surface,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Ionicons
                      name="copy-outline"
                      size={15}
                      color={theme.colors.accent}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.secondaryBtnText,
                        { color: theme.colors.accent },
                      ]}
                    >
                      {totalRecipientsCount === 1
                        ? 'Copy Node Pubkey & Boostagram'
                        : `Copy ${nextUnpaidEntry.alloc.recipient.name} Node & Boostagram`}
                    </Text>
                  </TouchableOpacity>
                )
              ) : null}
            </View>
          </Pressable>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.52)',
    justifyContent: 'flex-end',
  },
  sheet: {
    maxHeight: '90%',
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  handleWrap: {
    alignItems: 'center',
    paddingVertical: 8,
  },
  handle: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerBoltBadge: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 11,
  },
  headerTextCol: {
    flex: 1,
    paddingRight: 8,
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: '700',
  },
  headerSubtitle: {
    fontSize: 13,
    marginTop: 2,
  },
  closeBtn: {
    padding: 4,
  },
  scroll: {
    flexGrow: 0,
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 16,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  sectionSpacing: {
    marginTop: 16,
    marginBottom: 8,
  },
  suggestedHint: {
    fontSize: 12,
    fontWeight: '600',
  },
  progressCount: {
    fontSize: 12,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  presetGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 10,
  },
  presetChip: {
    flexBasis: '30%',
    flexGrow: 1,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  presetChipText: {
    fontSize: 14,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  inputCard: {
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  customAmountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 9,
    gap: 8,
  },
  customAmountInput: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    paddingVertical: 2,
  },
  satsUnitLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  textInputRow: {
    fontSize: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  messageInput: {
    fontSize: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 62,
    textAlignVertical: 'top',
  },
  walletRow: {
    flexDirection: 'row',
    gap: 8,
    paddingVertical: 2,
  },
  walletChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
  walletChipText: {
    fontSize: 13,
  },
  helperText: {
    fontSize: 12,
    lineHeight: 16,
    marginTop: 6,
  },
  splitsCard: {
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  emptySplitsText: {
    fontSize: 13,
    padding: 14,
    textAlign: 'center',
  },
  splitRow: {
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  splitTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  splitNameWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  splitName: {
    fontSize: 14,
    fontWeight: '600',
    flexShrink: 1,
  },
  miniTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  miniTagText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  splitAmount: {
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  splitMetaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 3,
    gap: 8,
  },
  splitAddress: {
    fontSize: 12,
    flex: 1,
  },
  paidPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  paidPillText: {
    fontSize: 11,
    fontWeight: '700',
  },
  recipientActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 8,
  },
  smallActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  smallActionText: {
    fontSize: 12,
    fontWeight: '600',
  },
  infoBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 10,
  },
  infoBoxText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 11,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 12,
  },
  statusBannerText: {
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 18,
  },
  feedbackBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 12,
  },
  feedbackText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '500',
    lineHeight: 17,
  },
  footer: {
    paddingHorizontal: 16,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 13,
    paddingHorizontal: 16,
    borderRadius: 12,
  },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  secondaryBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
});

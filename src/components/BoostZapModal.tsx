import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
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
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Text, TextInput } from './ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { NotificationFeedbackType, ImpactFeedbackStyle } from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { Podcast } from '../models/types';
import { PineTheme } from '../theme/theme';
import { useChromeRaise, useContentAppFactor } from '../theme/textSizeContext';
import { usePineStore } from '../store/usePineStore';
import { horizontalSafePadding } from './layoutMath';
import {
  hapticImpact,
  hapticNotification,
  hapticSelection,
} from '../engine/utils/haptics';
import {
  type BoostagramParams,
  buildBoostagramPayload,
  buildKeysendFallbackInfo,
  buildWalletDeepLink,
  calculateValueSplits,
  canOneTapKeysend,
  canPayByInvoice,
  canZapRecipient,
  zapCustomRecord,
  checkLnurlPaymentSettled,
  DEFAULT_ZAP_PRESET_SATS,
  formatBoostagramComment,
  formatSats,
  LIGHTNING_WALLETS,
  LnurlPayInvoiceResult,
  requestRecipientInvoice,
  ValueBlock,
  ValueRecipient,
  WalletAppDescriptor,
} from '../engine/v4v/value4value';
import {
  allPayableZapEntriesPaid,
  buildZapSheetEntries,
  buildZapTargetKey,
  countPaidRecipients,
  createZapSessionStore,
  handoffStands,
  isZapRecipientPaid,
  listZapVerifyJobs,
  MAX_ZAP_SATS,
  MAX_ZAP_SATS_DIGITS,
  needsZapConfirmation,
  nextZapEntry,
  nextZapHandoffId,
  parseZapAmountInput,
  pollUntilSettled,
  reusableZapInvoice,
  selectTargetProgress,
  ZapInvoiceRef,
  ZapCompletion,
  zapCompletion,
  ZapSessionState,
  ZapSheetRow,
  ZapVerifyJob,
} from '../engine/v4v/zapProgress';

export interface BoostZapModalProps {
  visible: boolean;
  onClose: () => void;
  valueBlock: ValueBlock;
  podcastTitle: string;
  podcast: Pick<Podcast, 'feedUrl' | 'settings' | 'isImportedMedia'> | undefined;
  episodeTitle?: string;
  episodeGuid?: string;
  positionMs?: number;
  theme: PineTheme;
  zapTarget?: 'episode' | 'podcast';
}

const DEFAULT_ZAP_SATS = 1000;
const COPIED_TOAST_MS = 2400;
/** Every share needs a record an invoice cannot carry: nothing here for Spruce to pay. */
const NOTHING_PAYABLE_LABEL = "Can't Pay From Spruce";

// One store for the app session: zap progress outlives closing the sheet,
// leaving the screen, and the player moving on to another episode.
const zapSessionStore = createZapSessionStore();

/** `alloc.sats` is what the row pays now, never past what is left of the Zap's amount. */
type ZapEntry = ZapSheetRow;

interface ZapTargetSnapshot {
  valueBlock: ValueBlock;
  podcastTitle: string;
  feedUrl: string;
  feedAccess: BoostagramParams['feedAccess'];
  episodeTitle?: string;
  episodeGuid?: string;
  positionMs?: number;
  zapTarget: 'episode' | 'podcast';
}

function truncateAddress(address: string): string {
  if (address.length <= 28) return address;
  return `${address.slice(0, 14)}…${address.slice(-10)}`;
}

function recipientRefKey(targetKey: string, recipientKey: string): string {
  return JSON.stringify([targetKey, recipientKey]);
}

/** The record the listener adds by hand: the sanitized one, never a record on the Boostagram key. */
function formatCustomRecord(recipient: ValueRecipient): string {
  const { customKey, customValue } = zapCustomRecord(recipient);
  return [customKey, customValue].filter(Boolean).join('=');
}

/** ` • TLV key:value` after a node's address, when its payment carries a record. */
function formatTlvSuffix(recipient: ValueRecipient): string {
  const { customKey, customValue } = zapCustomRecord(recipient);
  if (!customKey) return '';
  return ` • TLV ${customKey}${customValue ? `:${customValue}` : ''}`;
}

/** A share the split grew after earlier payments of this Zap: it gets only what is left. */
function cappedShareNote(sats: number, zapSats: number): string {
  const spent = `The split changed after earlier payments of this Zap, and its ${formatSats(zapSats)} sats`;
  return sats === 0 ? `${spent} are spent: nothing is left for this share.` : `${spent} are nearly spent: this share gets the ${formatSats(sats)} sats left.`;
}

function recipientsLabel(count: number): string {
  return `${count} ${count === 1 ? 'recipient' : 'recipients'}`;
}

/** Only paid shares count as sent; a share Spruce cannot pay is named, never counted. */
function completionText(targetTitle: string, done: ZapCompletion): string {
  const sent = `${targetTitle} complete! ${formatSats(done.sentSats)} sats sent to ${recipientsLabel(done.sentCount)}.`;
  if (done.unsentCount === 0) return sent;
  return `${sent} ${formatSats(done.unsentSats)} sats for ${recipientsLabel(done.unsentCount)} Spruce can't pay were not sent.`;
}

function keysendInfoText(hasLnAddresses: boolean, hasCopyOnlyNodes: boolean): string {
  if (!hasLnAddresses) {
    return "This show takes Lightning payments by keysend. Phoenix, Muun, Glow, Wallet of Satoshi, Blink, Alby Go, BlueWallet and Strike can't send keysend. Use Zeus or another keysend-capable Lightning wallet.";
  }
  const howTo = hasCopyOnlyNodes
    ? 'Copy the recipient details, include the custom record shown when sending from Zeus or another keysend-capable Lightning wallet, then tap Done.'
    : 'Use Zeus, or copy the node pubkey and Boostagram (TLV 7629169) into a keysend-capable Lightning wallet, then tap Done.';
  return `Keysend recipients do not issue BOLT11 invoices. ${howTo}`;
}

function secondaryCopyLabel(recipient: ValueRecipient, totalRecipients: number): string {
  const single = totalRecipients === 1;
  if (recipient.type === 'lnaddress') {
    return single ? 'Copy BOLT11 Invoice' : `Copy ${recipient.name} BOLT11 Invoice`;
  }
  return single
    ? 'Copy Node Pubkey & Boostagram'
    : `Copy ${recipient.name} Node & Boostagram`;
}

/** Tries each wallet link in order. Returns false when no wallet opened. */
async function openFirstUrl(urls: readonly string[]): Promise<boolean> {
  for (const url of urls) {
    try {
      await Linking.openURL(url);
      return true;
    } catch {
      // Try the next wallet link
    }
  }
  return false;
}

/**
 * Freezes the zap target when the sheet opens. If the player moves to the
 * next episode while the user is in their wallet, the rest of the split must
 * still go to the episode the user chose.
 */
interface PendingZeusSelection {
  openId: number;
  targetKey: string;
  valueBlock: ValueBlock;
  entry: ZapEntry;
}

// Monotonic counter tagging each BoostZapModal open so stale async work never bleeds across opens.
let nextBoostOpenId = 0;

function useZapSession(): ZapSessionState {
  return useSyncExternalStore(zapSessionStore.subscribe, zapSessionStore.getState);
}

/** Tells the session store when the app comes back from a wallet. */
function useWalletReturn(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    // Opening the sheet means the user is back in Spruce, so a handoff made
    // before it was closed is checked now instead of waiting forever.
    zapSessionStore.dispatch({ type: 'walletReturned' });
    let previousState = AppState.currentState;
    const subscription = AppState.addEventListener('change', (nextState) => {
      const cameBack =
        (previousState === 'background' || previousState === 'inactive') &&
        nextState === 'active';
      previousState = nextState;
      if (cameBack) zapSessionStore.dispatch({ type: 'walletReturned' });
    });
    return () => subscription.remove();
  }, [active]);
}

function startSettlementPoll(polls: Map<string, AbortController>, job: ZapVerifyJob): void {
  const pollKey = recipientRefKey(job.targetKey, job.recipientKey);
  if (polls.has(pollKey)) return;
  const controller = new AbortController();
  polls.set(pollKey, controller);
  pollUntilSettled((signal) => checkLnurlPaymentSettled(job.verifyUrl, signal), {
    signal: controller.signal,
  })
    .then((result) => {
      // A cancelled poll leaves the recipient in "verifying"; it restarts on reopen.
      if (result === 'cancelled') return;
      const settled = result === 'settled';
      zapSessionStore.dispatch({ type: 'verifyFinished', ...job, settled });
      hapticNotification(
        settled ? NotificationFeedbackType.Success : NotificationFeedbackType.Warning
      );
    })
    .finally(() => {
      if (polls.get(pollKey) === controller) polls.delete(pollKey);
    });
}

/** Polls LNURL verify URLs (bounded) for recipients the user just paid. */
function useSettlementPolling(active: boolean, session: ZapSessionState): void {
  const pollsRef = useRef(new Map<string, AbortController>());

  useEffect(() => {
    if (!active) return;
    for (const job of listZapVerifyJobs(session)) {
      startSettlementPoll(pollsRef.current, job);
    }
  }, [active, session]);

  useEffect(() => {
    if (!active) return;
    const polls = pollsRef.current;
    return () => {
      polls.forEach((controller) => controller.abort());
      polls.clear();
    };
  }, [active]);
}

/**
 * Downcast-styled Podcasting 2.0 Value-for-Value (V4V) one-time Zap / Boostagram modal.
 *
 * - Supports one-time Episode Zaps and Podcast Zaps (no realtime streaming).
 * - Zero custody & zero account setup: resolves live BOLT11 invoices via LNURL-pay
 *   and hands off to any Lightning wallet installed on iOS or Android.
 * - Transparent creator split breakdown with multi-recipient step-through,
 *   Copy BOLT11 fallback, and Keysend Node Pubkey + Boostagram TLV fallback.
 * - A recipient counts as paid only when its LNURL verify URL says so or the
 *   user confirms it; coming back from the wallet proves nothing.
 * - Heavy body, timers, wallet probes, and session hooks mount ONLY while `visible` is true.
 */
export function BoostZapModal(props: BoostZapModalProps) {
  if (!props.visible) return null;
  return <BoostZapModalContent {...props} />;
}

function BoostZapModalContent(props: BoostZapModalProps) {
  const { visible, onClose, theme } = props;
  const insets = useSafeAreaInsets();
  // Freeze the zap target once on open; if `positionMs` is omitted for an episode zap,
  // snapshot the live playback position from the store without subscribing the parent to ticks.
  const [{ target, openId }] = useState<{ target: ZapTargetSnapshot; openId: number }>(() => {
    const zapTarget = props.zapTarget ?? (props.episodeTitle ? 'episode' : 'podcast');
    const resolvedPositionMs =
      props.positionMs !== undefined
        ? props.positionMs
        : zapTarget === 'episode'
          ? usePineStore.getState().playback.positionMs
          : undefined;
    return {
      openId: ++nextBoostOpenId,
      target: {
        valueBlock: props.valueBlock,
        podcastTitle: props.podcastTitle,
        feedUrl: props.podcast?.feedUrl ?? '',
        feedAccess: {
          username: props.podcast?.settings.username,
          hasPassword: props.podcast?.settings.hasPassword,
          isImportedMedia: props.podcast?.isImportedMedia,
        },
        episodeTitle: props.episodeTitle,
        episodeGuid: props.episodeGuid,
        positionMs: resolvedPositionMs,
        zapTarget,
      },
    };
  });
  const { valueBlock, podcastTitle, feedUrl, feedAccess, episodeTitle, episodeGuid, positionMs } = target;
  const resolvedTarget = target.zapTarget;
  const targetTitle = resolvedTarget === 'episode' ? 'Episode Zap' : 'Podcast Zap';

  const [amountText, setAmountText] = useState<string>(String(DEFAULT_ZAP_SATS));
  const [amountCapped, setAmountCapped] = useState<boolean>(false);
  const [senderName, setSenderName] = useState<string>('');
  const [message, setMessage] = useState<string>('');

  const [availableWallets, setAvailableWallets] = useState<WalletAppDescriptor[]>([
    LIGHTNING_WALLETS[0],
  ]);
  const [selectedWalletId, setSelectedWalletId] = useState<string>('default');

  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [resolvingKey, setResolvingKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null);
  const [pendingZeus, setPendingZeus] = useState<PendingZeusSelection | null>(null);
  const [amountCopiedFor, setAmountCopiedFor] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const amountCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const session = useZapSession();
  useWalletReturn(visible);
  useSettlementPolling(visible, session);

  const suggestedSats = useMemo(() => {
    if (!valueBlock.suggestedBtc || !Number.isFinite(valueBlock.suggestedBtc)) {
      return undefined;
    }
    const sats = Math.round(valueBlock.suggestedBtc * 100_000_000);
    return sats >= 1 && sats <= MAX_ZAP_SATS ? sats : undefined;
  }, [valueBlock.suggestedBtc]);

  const effectiveSats = useMemo(() => parseZapAmountInput(amountText).sats, [amountText]);

  const targetKey = useMemo(
    () =>
      buildZapTargetKey({
        zapTarget: resolvedTarget,
        feedUrl,
        podcastTitle,
        episodeGuid,
        episodeTitle,
        totalSats: effectiveSats,
      }),
    [resolvedTarget, feedUrl, podcastTitle, episodeGuid, episodeTitle, effectiveSats]
  );
  const progress = selectTargetProgress(session, targetKey);

  const allocations = useMemo(
    () => calculateValueSplits(valueBlock, effectiveSats),
    [valueBlock, effectiveSats]
  );

  const allEntries = useMemo<ZapEntry[]>(
    () => buildZapSheetEntries(allocations, progress, effectiveSats),
    [allocations, progress, effectiveSats]
  );

  // An address with a custom record is not here: it stays listed, and Spruce never pays it.
  const invoiceEntries = useMemo(
    () => allEntries.filter((entry) => canPayByInvoice(entry.alloc.recipient)),
    [allEntries]
  );

  const nodeAllocations = useMemo(
    () => allEntries.filter((entry) => entry.alloc.recipient.type === 'node'),
    [allEntries]
  );

  const hasCopyOnlyNodes = nodeAllocations.some(
    (entry) => !canOneTapKeysend(entry.alloc.recipient)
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
        feedAccess,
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
      feedAccess,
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
  const keysendOpensZeus = zeusInstalled || selectedWallet.id === 'zeusln';

  const pendingZeusEntry =
    visible &&
    pendingZeus &&
    pendingZeus.openId === openId &&
    pendingZeus.targetKey === targetKey &&
    pendingZeus.valueBlock === valueBlock
      ? pendingZeus.entry
      : null;

  const pendingCopyScopeKey = pendingZeusEntry
    ? `${openId}:${recipientRefKey(targetKey, pendingZeusEntry.key)}`
    : null;
  const amountCopied =
    pendingCopyScopeKey !== null && amountCopiedFor === pendingCopyScopeKey;

  const abortInvoiceRequest = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setResolvingKey(null);
  }, []);

  const clearPendingZeus = useCallback(() => {
    setPendingZeus(null);
    setAmountCopiedFor(null);
    if (amountCopiedTimerRef.current) {
      clearTimeout(amountCopiedTimerRef.current);
      amountCopiedTimerRef.current = null;
    }
  }, []);

  const handleClose = useCallback(() => {
    abortInvoiceRequest();
    clearPendingZeus();
    setErrorMessage(null);
    onClose();
  }, [abortInvoiceRequest, clearPendingZeus, onClose]);

  // The LNURL comment is part of the invoice: an edit cancels a request in flight.
  const handleSenderNameChange = useCallback(
    (text: string) => {
      setSenderName(text);
      abortInvoiceRequest();
    },
    [abortInvoiceRequest]
  );

  const handleMessageChange = useCallback(
    (text: string) => {
      setMessage(text);
      abortInvoiceRequest();
    },
    [abortInvoiceRequest]
  );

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

  // Cleanup timers and aborts on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
      if (amountCopiedTimerRef.current) {
        clearTimeout(amountCopiedTimerRef.current);
      }
    };
  }, []);

  const flashCopied = useCallback((label: string) => {
    setCopiedLabel(label);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      setCopiedLabel(null);
    }, COPIED_TOAST_MS);
  }, []);

  const copyTextSafe = useCallback(
    async (text: string, label: string, shareTitle: string) => {
      try {
        Clipboard.setString(text);
        hapticNotification(NotificationFeedbackType.Success);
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

  // An invoice in flight is for the old amount: never let it open a wallet.
  const handleSelectPreset = useCallback(
    (sats: number) => {
      abortInvoiceRequest();
      setAmountText(String(sats));
      setAmountCapped(false);
      hapticSelection();
    },
    [abortInvoiceRequest]
  );

  const handleAmountChange = useCallback(
    (text: string) => {
      abortInvoiceRequest();
      const parsed = parseZapAmountInput(text);
      setAmountText(parsed.text);
      setAmountCapped(parsed.capped);
    },
    [abortInvoiceRequest]
  );

  /**
   * Records that this recipient was handed to a wallet, so the return is checked. Null when the
   * store refused it (it would pass the Zap's amount): then no wallet opens and nothing is copied.
   */
  const recordHandoff = useCallback(
    (entry: ZapEntry, invoice?: ZapInvoiceRef): number | null => {
      const handoffId = nextZapHandoffId();
      zapSessionStore.dispatch({
        type: 'handedOff',
        targetKey,
        recipientKey: entry.key,
        handoffId,
        sats: entry.alloc.sats,
        zapSats: effectiveSats,
        ...(invoice ? { invoice } : {}),
      });
      const recorded = selectTargetProgress(zapSessionStore.getState(), targetKey)[entry.key];
      if (handoffStands(recorded, handoffId)) return handoffId;
      setErrorMessage(
        `${entry.alloc.recipient.name}: this payment would pass the Zap's ${formatSats(effectiveSats)} sats, so Spruce did not start it.`
      );
      return null;
    },
    [effectiveSats, targetKey]
  );

  const recordHandoffFailed = useCallback(
    (entry: ZapEntry, handoffId: number) => {
      zapSessionStore.dispatch({
        type: 'handoffFailed',
        targetKey,
        recipientKey: entry.key,
        handoffId,
      });
    },
    [targetKey]
  );

  const fetchInvoice = useCallback(
    async (entry: ZapEntry): Promise<LnurlPayInvoiceResult | null> => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setErrorMessage(null);
      setActiveKey(entry.key);
      setResolvingKey(entry.key);
      try {
        const invoice = await requestRecipientInvoice(
          entry.alloc.recipient,
          entry.alloc.sats,
          lnurlComment,
          controller.signal
        );
        // The sheet was closed or the request replaced: never open a wallet now.
        return controller.signal.aborted ? null : invoice;
      } catch (err) {
        if (controller.signal.aborted) return null;
        const msg =
          err instanceof Error
            ? err.message
            : 'Unable to fetch Lightning invoice for this recipient.';
        setErrorMessage(`${entry.alloc.recipient.name}: ${msg}`);
        hapticNotification(NotificationFeedbackType.Error);
        return null;
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        setResolvingKey((prev) => (prev === entry.key ? null : prev));
      }
    },
    [lnurlComment]
  );

  /**
   * A retry reuses the invoice already handed to a wallet (from any screen),
   * so the wallet refuses to pay twice; `forceFresh` is for a deliberate extra tip.
   */
  const ensureInvoiceForRecipient = useCallback(
    async (entry: ZapEntry, forceFresh = false): Promise<ZapInvoiceRef | null> => {
      const handedOff = selectTargetProgress(zapSessionStore.getState(), targetKey)[entry.key];
      const reusable = forceFresh ? undefined : reusableZapInvoice(handedOff, Date.now());
      return reusable ?? fetchInvoice(entry);
    },
    [fetchInvoice, targetKey]
  );

  const launchBolt11InWallet = useCallback(
    async (entry: ZapEntry, invoice: ZapInvoiceRef) => {
      setErrorMessage(null);
      const walletUrls = [buildWalletDeepLink(selectedWallet.scheme, invoice.bolt11)];
      if (selectedWallet.scheme !== 'lightning') {
        // If the chosen wallet's scheme fails, try the universal lightning: link
        walletUrls.push(buildWalletDeepLink('lightning', invoice.bolt11));
      }
      const handoffId = recordHandoff(entry, invoice);
      if (handoffId === null) return;
      if (await openFirstUrl(walletUrls)) return;

      recordHandoffFailed(entry, handoffId);
      setErrorMessage(
        `No Lightning wallet opened for ${entry.alloc.recipient.name}. Tap "Copy BOLT11 Invoice" below and paste it into any Lightning wallet.`
      );
    },
    [recordHandoff, recordHandoffFailed, selectedWallet.scheme]
  );

  const handleZapLnAddressEntry = useCallback(
    async (entry: ZapEntry, forceFresh = false) => {
      hapticImpact(ImpactFeedbackStyle.Medium);
      const invoice = await ensureInvoiceForRecipient(entry, forceFresh);
      if (!invoice) return;
      await launchBolt11InWallet(entry, invoice);
    },
    [ensureInvoiceForRecipient, launchBolt11InWallet]
  );

  const handleCopyBolt11Entry = useCallback(
    async (entry: ZapEntry, forceFresh = false) => {
      const invoice = await ensureInvoiceForRecipient(entry, forceFresh);
      if (!invoice || recordHandoff(entry, invoice) === null) return;
      await copyTextSafe(
        invoice.bolt11,
        `Copied BOLT11 (${entry.alloc.recipient.name})`,
        `${targetTitle} BOLT11 Invoice`
      );
    },
    [copyTextSafe, ensureInvoiceForRecipient, recordHandoff, targetTitle]
  );

  const handleCopyKeysendNode = useCallback(
    async (entry: ZapEntry) => {
      setErrorMessage(null);
      setActiveKey(entry.key);
      const info = buildKeysendFallbackInfo(
        entry.alloc.recipient,
        entry.alloc.sats,
        boostagramJson
      );
      if (recordHandoff(entry) === null) return;
      await copyTextSafe(
        info.copyText,
        `Copied Node & Boostagram (${entry.alloc.recipient.name})`,
        `${targetTitle} Keysend Details`
      );
    },
    [boostagramJson, copyTextSafe, recordHandoff, targetTitle]
  );

  const copyBoostMessageForKeysend = useCallback((): boolean => {
    // Zeus has a Keysend message field; users paste the Boostagram message there.
    const trimmedBoostMsg = message.trim();
    if (!trimmedBoostMsg) return false;
    try {
      Clipboard.setString(trimmedBoostMsg);
      return true;
    } catch {
      return false;
    }
  }, [message]);

  const handleLaunchKeysendNode = useCallback(
    async (entry: ZapEntry) => {
      // A deep link cannot carry the custom record, so these recipients use the copy flow.
      if (!canOneTapKeysend(entry.alloc.recipient)) {
        await handleCopyKeysendNode(entry);
        return;
      }
      setErrorMessage(null);
      setActiveKey(entry.key);
      setAmountCopiedFor(null);
      if (amountCopiedTimerRef.current) {
        clearTimeout(amountCopiedTimerRef.current);
        amountCopiedTimerRef.current = null;
      }
      setPendingZeus({ openId, targetKey, valueBlock, entry });
      hapticSelection();
    },
    [handleCopyKeysendNode, openId, targetKey, valueBlock]
  );

  const handleCopyPendingAmount = useCallback(() => {
    if (!pendingZeusEntry || !pendingCopyScopeKey) return;
    try {
      Clipboard.setString(String(pendingZeusEntry.alloc.sats));
      hapticNotification(NotificationFeedbackType.Success);
      const copiedKey = pendingCopyScopeKey;
      setAmountCopiedFor(copiedKey);
      if (amountCopiedTimerRef.current) {
        clearTimeout(amountCopiedTimerRef.current);
      }
      amountCopiedTimerRef.current = setTimeout(() => {
        setAmountCopiedFor((prev) => (prev === copiedKey ? null : prev));
        amountCopiedTimerRef.current = null;
      }, COPIED_TOAST_MS);
    } catch {
      // OS clipboard unavailable
    }
  }, [pendingCopyScopeKey, pendingZeusEntry]);

  const handleCancelPendingZeus = useCallback(() => {
    clearPendingZeus();
    hapticSelection();
  }, [clearPendingZeus]);

  const handleConfirmLaunchZeus = useCallback(async () => {
    if (!pendingZeusEntry) return;
    const entry = pendingZeusEntry;
    clearPendingZeus();
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    setCopiedLabel(null);
    setErrorMessage(null);
    setActiveKey(entry.key);

    const info = buildKeysendFallbackInfo(
      entry.alloc.recipient,
      entry.alloc.sats,
      boostagramJson
    );
    hapticImpact(ImpactFeedbackStyle.Medium);
    copyBoostMessageForKeysend();

    const handoffId = recordHandoff(entry);
    if (handoffId === null) return;
    const walletUrls = keysendOpensZeus
      ? [info.zeusDeepLinkUrl, info.deepLinkUrl]
      : [info.deepLinkUrl];
    if (await openFirstUrl(walletUrls)) return;

    recordHandoffFailed(entry, handoffId);
    setErrorMessage(
      `No keysend wallet opened for ${entry.alloc.recipient.name}. Use "Copy Node Pubkey & Boostagram" to send via Zeus or another keysend-capable Lightning wallet.`
    );
  }, [
    boostagramJson,
    clearPendingZeus,
    copyBoostMessageForKeysend,
    keysendOpensZeus,
    pendingZeusEntry,
    recordHandoff,
    recordHandoffFailed,
  ]);

  /** Pays one recipient the only safe way its type allows. */
  const runRecipientAction = useCallback(
    async (entry: ZapEntry) => {
      if (entry.alloc.recipient.type === 'lnaddress') {
        await handleZapLnAddressEntry(entry);
      } else {
        await handleLaunchKeysendNode(entry);
      }
    },
    [handleLaunchKeysendNode, handleZapLnAddressEntry]
  );

  const handleConfirmPaid = useCallback(
    (entry: ZapEntry) => {
      zapSessionStore.dispatch({ type: 'confirmedPaid', targetKey, recipientKey: entry.key });
      hapticNotification(NotificationFeedbackType.Success);
    },
    [targetKey]
  );

  const handleMarkUnpaid = useCallback(
    (entry: ZapEntry) => {
      zapSessionStore.dispatch({ type: 'reset', targetKey, recipientKey: entry.key });
      hapticSelection();
    },
    [targetKey]
  );

  // No reset first: the retry reuses the handed-off invoice, and a failed
  // relaunch falls back to asking about the earlier attempt.
  const handleTryAgain = useCallback(
    async (entry: ZapEntry) => {
      hapticSelection();
      await runRecipientAction(entry);
    },
    [runRecipientAction]
  );

  const nextUnpaidEntry = useMemo(
    () => nextZapEntry(allEntries, progress),
    [allEntries, progress]
  );
  const nextEntryProgress = nextUnpaidEntry ? progress[nextUnpaidEntry.key] : undefined;
  const nextIsVerifying = nextEntryProgress?.phase === 'verifying';
  const nextNeedsConfirmation = needsZapConfirmation(nextEntryProgress);
  const nextIsCopyOnlyNode =
    nextUnpaidEntry?.alloc.recipient.type === 'node' &&
    !canOneTapKeysend(nextUnpaidEntry.alloc.recipient);

  const totalRecipientsCount = allocations.length;
  const paidRecipientsCount = countPaidRecipients(
    progress,
    allEntries.map((entry) => entry.key)
  );
  const allRecipientsPaid = allPayableZapEntriesPaid(allEntries, progress);
  const nothingPayable = allEntries.length > 0 && !allEntries.some((e) => canZapRecipient(e.alloc.recipient));

  const handlePrimaryAction = useCallback(async () => {
    if (effectiveSats <= 0 || allocations.length === 0) return;

    if (allRecipientsPaid) {
      handleClose();
      return;
    }

    if (!nextUnpaidEntry) return;
    await runRecipientAction(nextUnpaidEntry);
  }, [
    allRecipientsPaid,
    allocations.length,
    effectiveSats,
    handleClose,
    nextUnpaidEntry,
    runRecipientAction,
  ]);

  const primaryButtonLabel = useMemo(() => {
    if (resolvingKey) return 'Requesting Lightning Invoice…';
    if (allRecipientsPaid) return 'Done';
    if (effectiveSats <= 0 || allocations.length === 0) return 'Enter Sat Amount';
    if (nextIsVerifying) return 'Checking Payment…';
    if (nothingPayable) return NOTHING_PAYABLE_LABEL;

    // One row pays what it pays now: after a split change that can be less than the amount.
    const onlySats = formatSats(allEntries[0]?.alloc.sats ?? effectiveSats);
    if (totalRecipientsCount === 1 && invoiceEntries.length === 1) {
      return `Zap ${onlySats} sats`;
    }

    if (totalRecipientsCount === 1 && nodeAllocations.length === 1) {
      if (nextIsCopyOnlyNode) return `Copy Keysend Details (${onlySats} sats)`;
      return keysendOpensZeus ? `Open in Zeus (${onlySats} sats)` : `Open Keysend Wallet (${onlySats} sats)`;
    }

    if (nextUnpaidEntry) {
      const { recipient, sats } = nextUnpaidEntry.alloc;
      if (recipient.type === 'lnaddress') {
        if (paidRecipientsCount === 0 && invoiceEntries.length === totalRecipientsCount) {
          return `Zap ${formatSats(effectiveSats)} sats (1 of ${totalRecipientsCount})`;
        }
        if (paidRecipientsCount > 0) {
          return `Pay Next: ${recipient.name} (${formatSats(sats)} sats)`;
        }
        return `Zap ${recipient.name} (${formatSats(sats)} sats)`;
      }

      if (nextIsCopyOnlyNode) return `Copy Details: ${recipient.name} (${formatSats(sats)} sats)`;
      const keysendVerb = keysendOpensZeus ? 'Open in Zeus' : 'Keysend';
      return `${keysendVerb}: ${recipient.name} (${formatSats(sats)} sats)`;
    }

    return `Zap ${formatSats(effectiveSats)} sats`;
  }, [
    allEntries,
    allRecipientsPaid,
    allocations.length,
    effectiveSats,
    invoiceEntries.length,
    keysendOpensZeus,
    nextIsCopyOnlyNode,
    nextIsVerifying,
    nextUnpaidEntry,
    nodeAllocations.length,
    nothingPayable,
    paidRecipientsCount,
    resolvingKey,
    totalRecipientsCount,
  ]);

  const headerSubtitle =
    resolvedTarget === 'episode' && episodeTitle
      ? `${podcastTitle} • ${episodeTitle}`
      : podcastTitle;

  const isBusy = resolvingKey !== null;
  const primaryDisabled =
    isBusy || nextIsVerifying || effectiveSats <= 0 || allocations.length === 0 || nothingPayable;
  const chromeRaised = useChromeRaise() > 1;
  const headerRaised = useContentAppFactor() > 1 || chromeRaised;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={pendingZeusEntry ? handleCancelPendingZeus : handleClose}
    >
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        {/* The tap-to-close backdrop sits behind the sheet, not around it, so the main,
            keysend, and payment-check scroll views work on iOS and Android at large text. */}
        <View style={styles.backdrop}>
          <Pressable
            accessible={false}
            importantForAccessibility="no"
            style={StyleSheet.absoluteFill}
            onPress={handleClose}
          />
          <View
            accessibilityViewIsModal
            onAccessibilityEscape={pendingZeusEntry ? handleCancelPendingZeus : handleClose}
            style={[
              styles.sheet,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
                paddingBottom: Math.max(18, insets.bottom + 8),
                ...horizontalSafePadding(insets),
              },
            ]}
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
                onPress={handleClose}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                accessibilityRole="button"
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

            {pendingZeusEntry ? (
              <KeysendAmountPrompt
                recipientName={pendingZeusEntry.alloc.recipient.name}
                sats={pendingZeusEntry.alloc.sats}
                opensZeus={keysendOpensZeus}
                hasBoostMessage={message.trim().length > 0}
                amountCopied={amountCopied}
                onCopyAmount={handleCopyPendingAmount}
                onOpenZeus={handleConfirmLaunchZeus}
                onCancel={handleCancelPendingZeus}
                theme={theme}
              />
            ) : (
              <>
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
                    {completionText(targetTitle, zapCompletion(allEntries, progress))}
                  </Text>
                </View>
              ) : null}

              {/* Amount selector */}
              <View style={[styles.sectionHeaderRow, headerRaised && styles.sectionHeaderRowWrap]}>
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
                      chrome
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
                        chrome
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
                    value={amountText}
                    onChangeText={handleAmountChange}
                    keyboardType="number-pad"
                    placeholder="Custom sats"
                    placeholderTextColor={theme.colors.textTertiary}
                    maxLength={MAX_ZAP_SATS_DIGITS}
                    accessibilityLabel="Zap amount in sats"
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
              {amountCapped ? (
                <Text
                  accessibilityLiveRegion="polite"
                  style={[styles.helperText, { color: theme.colors.textSecondary }]}
                >
                  Max {formatSats(MAX_ZAP_SATS)} sats per zap.
                </Text>
              ) : null}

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
                  onChangeText={handleSenderNameChange}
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
                  onChangeText={handleMessageChange}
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
                        hapticSelection();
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
                        chrome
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
                  Opens your device&apos;s default Lightning wallet (Phoenix, Zeus, Muun, Glow,
                  Blink, Alby Go, Strike, Wallet of Satoshi, BlueWallet, etc.).
                </Text>
              ) : null}

              {/* Creator Split Breakdown */}
              <View
                style={[
                  styles.sectionHeaderRow,
                  headerRaised && styles.sectionHeaderRowWrap,
                  styles.sectionSpacing,
                ]}
              >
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
                  allEntries.map((entry) => {
                    const { alloc, key } = entry;
                    const recipientName = alloc.recipient.name;
                    const recipientProgress = progress[key];
                    const isPaid = isZapRecipientPaid(recipientProgress);
                    const isVerifying = recipientProgress?.phase === 'verifying';
                    const awaitingConfirmation = needsZapConfirmation(recipientProgress);
                    const isResolving = resolvingKey === key;
                    const isNode = alloc.recipient.type === 'node';
                    const needsCustomRecord = isNode && !canOneTapKeysend(alloc.recipient);
                    const cannotPay = !canZapRecipient(alloc.recipient);
                    // The split changed after earlier payments: nothing past the Zap's amount.
                    const nothingLeft = !cannotPay && !recipientProgress && alloc.sats === 0;
                    const isLast = entry.index === allEntries.length - 1;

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
                              {recipientName}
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
                                  chrome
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
                                  chrome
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
                                  chrome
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
                            {formatTlvSuffix(alloc.recipient)}
                          </Text>

                          {isPaid ? (
                            <TouchableOpacity
                              activeOpacity={0.7}
                              onPress={() => handleMarkUnpaid(entry)}
                              accessibilityRole="button"
                              accessibilityLabel={`${recipientName} paid. Mark as not paid`}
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
                                chrome
                                style={[
                                  styles.paidPillText,
                                  { color: theme.colors.accent },
                                ]}
                              >
                                Paid
                              </Text>
                            </TouchableOpacity>
                          ) : isResolving || isVerifying ? (
                            <ActivityIndicator
                              size="small"
                              color={theme.colors.accent}
                            />
                          ) : null}
                        </View>

                        {needsCustomRecord && !isPaid ? (
                          <Text
                            style={[
                              styles.customRecordNote,
                              { color: theme.colors.text },
                            ]}
                          >
                            In your wallet, add custom record{' '}
                            {formatCustomRecord(alloc.recipient)}. Without it, the
                            node owner gets the sats, not {recipientName}.
                          </Text>
                        ) : null}

                        {cannotPay ? (
                          <Text
                            style={[
                              styles.customRecordNote,
                              { color: theme.colors.text },
                            ]}
                          >
                            Spruce can&apos;t pay this share: a Lightning invoice can&apos;t
                            carry its custom record {formatCustomRecord(alloc.recipient)}.
                            Without it, the address owner gets the sats, not {recipientName}.
                          </Text>
                        ) : null}

                        {entry.capped && !cannotPay ? (
                          <Text
                            style={[
                              styles.customRecordNote,
                              { color: theme.colors.text },
                            ]}
                          >
                            {cappedShareNote(alloc.sats, effectiveSats)}
                          </Text>
                        ) : null}

                        {/* Per-recipient action chips for multi-recipient or node recipients */}
                        {!cannotPay && !nothingLeft && (totalRecipientsCount > 1 || isNode || recipientProgress) ? (
                          <View style={styles.recipientActionsRow}>
                            {awaitingConfirmation ? (
                              <>
                                <Text
                                  accessibilityLiveRegion="polite"
                                  style={[
                                    styles.rowStatusText,
                                    { color: theme.colors.text },
                                  ]}
                                >
                                  Did the payment go through?
                                </Text>
                                <TouchableOpacity
                                  activeOpacity={0.75}
                                  disabled={isBusy}
                                  onPress={() => handleTryAgain(entry)}
                                  accessibilityRole="button"
                                  accessibilityLabel={`Try paying ${recipientName} again`}
                                  style={[
                                    styles.smallActionBtn,
                                    chromeRaised && styles.smallActionBtnRaised,
                                    {
                                      backgroundColor: theme.colors.surfaceElevated,
                                      borderColor: theme.colors.border,
                                    },
                                  ]}
                                >
                                  <Ionicons
                                    name="refresh"
                                    size={13}
                                    color={theme.colors.textSecondary}
                                  />
                                  <Text
                                    chrome
                                    style={[
                                      styles.smallActionText,
                                      chromeRaised && styles.smallActionTextRaised,
                                      { color: theme.colors.text },
                                    ]}
                                  >
                                    Try Again
                                  </Text>
                                </TouchableOpacity>
                                <TouchableOpacity
                                  activeOpacity={0.75}
                                  onPress={() => handleConfirmPaid(entry)}
                                  accessibilityRole="button"
                                  accessibilityLabel={`Done paying ${recipientName}`}
                                  style={[
                                    styles.smallActionBtn,
                                    chromeRaised && styles.smallActionBtnRaised,
                                    {
                                      backgroundColor: theme.colors.accentSubtle,
                                      borderColor: theme.colors.accent,
                                    },
                                  ]}
                                >
                                  <Ionicons
                                    name="checkmark-outline"
                                    size={13}
                                    color={theme.colors.accent}
                                  />
                                  <Text
                                    chrome
                                    style={[
                                      styles.smallActionText,
                                      chromeRaised && styles.smallActionTextRaised,
                                      { color: theme.colors.accent },
                                    ]}
                                  >
                                    Done
                                  </Text>
                                </TouchableOpacity>
                              </>
                            ) : isVerifying ? (
                              <Text
                                accessibilityLiveRegion="polite"
                                style={[
                                  styles.rowStatusText,
                                  { color: theme.colors.textSecondary },
                                ]}
                              >
                                Checking payment…
                              </Text>
                            ) : isNode ? (
                              <>
                                {needsCustomRecord ? null : (
                                  <TouchableOpacity
                                    activeOpacity={0.75}
                                    disabled={isBusy}
                                    onPress={() => handleLaunchKeysendNode(entry)}
                                    accessibilityRole="button"
                                    accessibilityLabel={`Open wallet to pay ${recipientName}`}
                                    style={[
                                      styles.smallActionBtn,
                                      chromeRaised && styles.smallActionBtnRaised,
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
                                      chrome
                                      style={[
                                        styles.smallActionText,
                                        chromeRaised && styles.smallActionTextRaised,
                                        { color: theme.colors.accent },
                                      ]}
                                    >
                                      {keysendOpensZeus ? 'Open in Zeus' : 'Open Wallet'}
                                    </Text>
                                  </TouchableOpacity>
                                )}

                                <TouchableOpacity
                                  activeOpacity={0.75}
                                  onPress={() => handleCopyKeysendNode(entry)}
                                  accessibilityRole="button"
                                  accessibilityLabel={`Copy node and Boostagram for ${recipientName}`}
                                  style={[
                                    styles.smallActionBtn,
                                    chromeRaised && styles.smallActionBtnRaised,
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
                                    chrome
                                    style={[
                                      styles.smallActionText,
                                      chromeRaised && styles.smallActionTextRaised,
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
                                    onPress={() => handleZapLnAddressEntry(entry, isPaid)}
                                    accessibilityRole="button"
                                    accessibilityLabel={
                                      isPaid
                                        ? `Pay ${recipientName} again`
                                        : `Pay ${recipientName} now`
                                    }
                                    style={[
                                      styles.smallActionBtn,
                                      chromeRaised && styles.smallActionBtnRaised,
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
                                      chrome
                                      style={[
                                        styles.smallActionText,
                                        chromeRaised && styles.smallActionTextRaised,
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
                                  onPress={() => handleCopyBolt11Entry(entry, isPaid)}
                                  accessibilityRole="button"
                                  accessibilityLabel={`Copy BOLT11 invoice for ${recipientName}`}
                                  style={[
                                    styles.smallActionBtn,
                                    chromeRaised && styles.smallActionBtnRaised,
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
                                    chrome
                                    style={[
                                      styles.smallActionText,
                                      chromeRaised && styles.smallActionTextRaised,
                                      { color: theme.colors.text },
                                    ]}
                                  >
                                    Copy BOLT11
                                  </Text>
                                </TouchableOpacity>
                              </>
                            )}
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
                    {keysendInfoText(invoiceEntries.length > 0, hasCopyOnlyNodes)}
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
                  Your wallet opens once per recipient. When you come back, Spruce
                  checks the payment or asks you to confirm it.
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
              {nextNeedsConfirmation && nextUnpaidEntry ? (
                <PaymentCheckPrompt
                  recipientName={nextUnpaidEntry.alloc.recipient.name}
                  busy={isBusy}
                  onTryAgain={() => handleTryAgain(nextUnpaidEntry)}
                  onMarkPaid={() => handleConfirmPaid(nextUnpaidEntry)}
                  theme={theme}
                />
              ) : (
                <>
                  <TouchableOpacity
                    activeOpacity={0.8}
                    disabled={primaryDisabled}
                    onPress={handlePrimaryAction}
                    accessibilityRole="button"
                    accessibilityState={{ disabled: primaryDisabled, busy: isBusy }}
                    style={[
                      styles.primaryBtn,
                      {
                        backgroundColor:
                          effectiveSats <= 0 || allocations.length === 0 || nothingPayable
                            ? theme.colors.border
                            : theme.colors.accent,
                        opacity: isBusy || nextIsVerifying ? 0.78 : 1,
                      },
                    ]}
                  >
                    {isBusy || nextIsVerifying ? (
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
                      chrome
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
                  {!allRecipientsPaid &&
                  nextUnpaidEntry &&
                  effectiveSats > 0 &&
                  !nextIsVerifying &&
                  !nextIsCopyOnlyNode ? (
                    <TouchableOpacity
                      activeOpacity={0.75}
                      disabled={isBusy}
                      onPress={() =>
                        nextUnpaidEntry.alloc.recipient.type === 'lnaddress'
                          ? handleCopyBolt11Entry(nextUnpaidEntry)
                          : handleCopyKeysendNode(nextUnpaidEntry)
                      }
                      accessibilityRole="button"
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
                        chrome
                        numberOfLines={1}
                        style={[
                          styles.secondaryBtnText,
                          { color: theme.colors.accent },
                        ]}
                      >
                        {secondaryCopyLabel(nextUnpaidEntry.alloc.recipient, totalRecipientsCount)}
                      </Text>
                    </TouchableOpacity>
                  ) : null}
                </>
              )}
            </View>
              </>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

interface KeysendAmountPromptProps {
  recipientName: string;
  sats: number;
  opensZeus: boolean;
  hasBoostMessage: boolean;
  amountCopied: boolean;
  onCopyAmount: () => void;
  onOpenZeus: () => void;
  onCancel: () => void;
  theme: PineTheme;
}

/** Shows the exact keysend amount before handing off to the wallet, since the URI cannot carry it. */
function KeysendAmountPrompt({
  recipientName,
  sats,
  opensZeus,
  hasBoostMessage,
  amountCopied,
  onCopyAmount,
  onOpenZeus,
  onCancel,
  theme,
}: KeysendAmountPromptProps) {
  const formattedSats = formatSats(sats);
  const openWalletLabel = opensZeus ? 'Open Zeus' : 'Open Wallet';

  return (
    <>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        <View
          style={[
            styles.zeusConfirmCard,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={2}
            style={[
              styles.zeusRecipientName,
              { color: theme.colors.textSecondary },
            ]}
          >
            {recipientName}
          </Text>

          <Text
            style={[styles.zeusAmountHeading, { color: theme.colors.text }]}
          >
            {opensZeus
              ? `Enter ${formattedSats} sats in Zeus`
              : `Enter ${formattedSats} sats in your keysend wallet`}
          </Text>

          <Text
            style={[
              styles.zeusHelperText,
              { color: theme.colors.textSecondary },
            ]}
          >
            {hasBoostMessage
              ? opensZeus
                ? 'Keysend links do not carry the amount. Your boost message will be copied when Zeus opens.'
                : 'Keysend links do not carry the amount. Your boost message will be copied when your wallet opens.'
              : 'Keysend links open the recipient without pre-filling the amount.'}
          </Text>

          <TouchableOpacity
            activeOpacity={0.75}
            onPress={onCopyAmount}
            accessibilityRole="button"
            accessibilityLabel={
              amountCopied ? 'Amount copied' : `Copy ${formattedSats} sats`
            }
            style={[
              styles.zeusCopyBtn,
              {
                backgroundColor: amountCopied
                  ? theme.colors.accentSubtle
                  : theme.colors.surfaceElevated,
                borderColor: amountCopied
                  ? theme.colors.accent
                  : theme.colors.border,
              },
            ]}
          >
            <Ionicons
              name={amountCopied ? 'checkmark-circle-outline' : 'copy-outline'}
              size={16}
              color={amountCopied ? theme.colors.accent : theme.colors.text}
            />
            <Text
              chrome
              accessibilityLiveRegion="polite"
              style={[
                styles.zeusCopyBtnText,
                { color: amountCopied ? theme.colors.accent : theme.colors.text },
              ]}
            >
              {amountCopied ? 'Copied' : 'Copy Amount'}
            </Text>
          </TouchableOpacity>
        </View>
      </ScrollView>

      <View
        style={[
          styles.footer,
          { borderTopColor: theme.colors.separator },
        ]}
      >
        <TouchableOpacity
          activeOpacity={0.8}
          onPress={onOpenZeus}
          accessibilityRole="button"
          accessibilityLabel={
            opensZeus
              ? `Open Zeus to pay ${recipientName}`
              : `Open wallet to pay ${recipientName}`
          }
          style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
        >
          <Ionicons
            name="flash"
            size={18}
            color={theme.colors.accentText}
            style={{ marginRight: 6 }}
          />
          <Text
            chrome
            style={[styles.primaryBtnText, { color: theme.colors.accentText }]}
          >
            {openWalletLabel}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          activeOpacity={0.75}
          onPress={onCancel}
          accessibilityRole="button"
          accessibilityLabel="Back"
          style={[
            styles.secondaryBtn,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text
            chrome
            style={[
              styles.secondaryBtnText,
              { color: theme.colors.textSecondary },
            ]}
          >
            Back
          </Text>
        </TouchableOpacity>
      </View>
    </>
  );
}

interface PaymentCheckPromptProps {
  recipientName: string;
  busy: boolean;
  onTryAgain: () => void;
  onMarkPaid: () => void;
  theme: PineTheme;
}

/** Asks whether a wallet payment went through: coming back proves nothing. */
function PaymentCheckPrompt({
  recipientName,
  busy,
  onTryAgain,
  onMarkPaid,
  theme,
}: PaymentCheckPromptProps) {
  const { height: windowHeight } = useWindowDimensions();
  return (
    <View style={styles.checkPrompt}>
      {/* A long name at large text scrolls here, so Try Again and Done stay on screen. */}
      <ScrollView
        style={[styles.checkPromptScroll, { maxHeight: windowHeight * CHECK_PROMPT_MAX_FRACTION }]}
        bounces={false}
      >
        <Text
          accessibilityLiveRegion="polite"
          style={[styles.checkPromptText, { color: theme.colors.text }]}
        >
          Did the payment to {recipientName} go through?
        </Text>
      </ScrollView>
      <View style={styles.checkPromptButtons}>
        <TouchableOpacity
          activeOpacity={0.75}
          disabled={busy}
          onPress={onTryAgain}
          accessibilityRole="button"
          accessibilityLabel={`Try paying ${recipientName} again`}
          style={[
            styles.secondaryBtn,
            styles.checkPromptButton,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
        >
          <Ionicons name="refresh" size={15} color={theme.colors.accent} />
          <Text chrome style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
            Try Again
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          activeOpacity={0.8}
          onPress={onMarkPaid}
          accessibilityRole="button"
          accessibilityLabel={`Done paying ${recipientName}`}
          style={[
            styles.primaryBtn,
            styles.checkPromptButton,
            { backgroundColor: theme.colors.accent },
          ]}
        >
          <Ionicons
            name="checkmark-circle"
            size={18}
            color={theme.colors.accentText}
            style={{ marginRight: 6 }}
          />
          <Text chrome style={[styles.primaryBtnText, { color: theme.colors.accentText }]}>
            Done
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

/** The payment question takes at most this share of the window, then scrolls. */
const CHECK_PROMPT_MAX_FRACTION = 0.25;

const styles = StyleSheet.create({
  checkPromptScroll: {
    flexGrow: 0,
    flexShrink: 0,
  },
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
  // Wraps only while Text Size raises section headers so 100% stays identical to main.
  sectionHeaderRowWrap: {
    flexWrap: 'wrap',
    columnGap: 8,
    rowGap: 4,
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
  // Applied only while Text Size raises chrome so 100% stays identical to main.
  smallActionBtnRaised: {
    maxWidth: '100%',
  },
  smallActionText: {
    fontSize: 12,
    fontWeight: '600',
  },
  smallActionTextRaised: {
    flexShrink: 1,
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
  customRecordNote: {
    fontSize: 12,
    fontWeight: '500',
    lineHeight: 16,
    marginTop: 6,
  },
  rowStatusText: {
    flexBasis: '100%',
    fontSize: 12,
    fontWeight: '600',
  },
  checkPrompt: {
    gap: 8,
  },
  checkPromptText: {
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
  },
  checkPromptButtons: {
    flexDirection: 'row',
    gap: 8,
  },
  checkPromptButton: {
    flex: 1,
  },
  zeusConfirmCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingVertical: 24,
    alignItems: 'center',
    gap: 10,
  },
  zeusRecipientName: {
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center',
  },
  zeusAmountHeading: {
    fontSize: 26,
    fontWeight: '700',
    lineHeight: 32,
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
  },
  zeusHelperText: {
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
    marginTop: 2,
  },
  zeusCopyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 8,
  },
  zeusCopyBtnText: {
    fontSize: 14,
    fontWeight: '600',
  },
});

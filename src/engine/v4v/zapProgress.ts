/**
 * Zap payment progress for Value-for-Value splits.
 *
 * Pure TypeScript (no React Native / Expo imports) so node:test covers every
 * transition. Coming back from a wallet proves nothing: the user may have
 * cancelled, or the payment may have failed. A recipient counts as paid only
 * when its LNURL verify URL (LUD-21) reports `settled: true`, or when the user
 * confirms the payment.
 *
 * Progress is kept per zap target (feed + episode + amount), so closing and
 * reopening the sheet, or the player moving to another episode, never loses
 * or redirects a split that is part-way paid.
 */

import {
  canZapRecipient,
  decodeBolt11ExpiresAtMs,
  type ValueSplitAllocation,
  zapCustomRecord,
} from './value4value';

/** Largest single zap, in sats. */
export const MAX_ZAP_SATS = 10_000_000;
export const MAX_ZAP_SATS_DIGITS = String(MAX_ZAP_SATS).length;

/** Gap between LUD-21 verify checks after the user returns from the wallet. */
export const VERIFY_POLL_INTERVAL_MS = 2_500;
/** How long to wait for a verify URL to report settled before asking the user. */
export const VERIFY_POLL_TIMEOUT_MS = 30_000;
/**
 * A device clock running fast must not make a still-payable invoice look
 * expired: that would fetch a second invoice the wallet could also pay.
 */
export const ZAP_INVOICE_CLOCK_SKEW_MS = 60_000;

/** The BOLT11 invoice handed to a wallet, kept so a retry can reuse it. */
export interface ZapInvoiceRef {
  bolt11: string;
  verifyUrl?: string;
}

/** Every phase keeps the sats handed to the wallet: what this recipient was (or may be) paid. */
export type ZapRecipientProgress =
  /** Handed to a wallet (deep link or copy); the user has not come back yet. */
  | { phase: 'opened'; sats: number; handoffId: number; invoice?: ZapInvoiceRef; isRetry: boolean }
  /** Back from the wallet; polling the LUD-21 verify URL. */
  | { phase: 'verifying'; sats: number; verifyUrl: string; invoice: ZapInvoiceRef }
  /** Back from the wallet with no proof of payment; the user must confirm. */
  | { phase: 'unconfirmed'; sats: number; invoice?: ZapInvoiceRef }
  | { phase: 'paid'; sats: number; via: 'verified' | 'confirmed' };

export type ZapTargetProgress = Readonly<Record<string, ZapRecipientProgress>>;

export interface ZapRecipientRef {
  targetKey: string;
  recipientKey: string;
}

export interface ZapSessionState {
  progressByTarget: Readonly<Record<string, ZapTargetProgress>>;
}

export type ZapSessionAction =
  /** `sats` for this recipient, out of `zapSats`, the amount the listener chose for the Zap. */
  | ({ type: 'handedOff'; handoffId: number; sats: number; zapSats: number; invoice?: ZapInvoiceRef } & ZapRecipientRef)
  | ({ type: 'handoffFailed'; handoffId: number } & ZapRecipientRef)
  | { type: 'walletReturned' }
  | ({ type: 'verifyFinished'; settled: boolean } & ZapRecipientRef)
  | ({ type: 'confirmedPaid' } & ZapRecipientRef)
  | ({ type: 'reset' } & ZapRecipientRef);

export const EMPTY_ZAP_SESSION: ZapSessionState = { progressByTarget: {} };

const EMPTY_TARGET_PROGRESS: ZapTargetProgress = {};

let lastHandoffId = 0;

/** A unique id per wallet handoff, so a late launch failure cannot undo a newer one. */
export function nextZapHandoffId(): number {
  lastHandoffId += 1;
  return lastHandoffId;
}

export interface ZapTargetIdentity {
  zapTarget: 'episode' | 'podcast';
  feedUrl: string;
  podcastTitle: string;
  episodeGuid?: string;
  episodeTitle?: string;
  totalSats: number;
}

/** Identifies one zap: the same show, episode and amount map to the same progress. */
export function buildZapTargetKey(target: ZapTargetIdentity): string {
  const show = target.feedUrl.trim() || target.podcastTitle.trim();
  const episode =
    target.zapTarget === 'episode'
      ? target.episodeGuid?.trim() || target.episodeTitle?.trim() || ''
      : '';
  return JSON.stringify([target.zapTarget, show, episode, Math.floor(target.totalSats)]);
}

/**
 * Identifies each split recipient by who it pays, not by its position, so a
 * feed that reorders its recipients keeps their paid state. Sats are left out
 * on purpose: rounding ties break by position, so a reorder can move 1 sat
 * between recipients, and a changed key would offer a paid recipient again.
 * The zap amount is already part of the target key.
 * The record is the one a payment carries (`zapCustomRecord`): a block stored with a record on
 * the Boostagram key and the same block refreshed without it name the same recipient.
 * Identical recipients are told apart by how often each one appeared before.
 */
export function buildZapRecipientKeys(
  allocations: readonly ValueSplitAllocation[]
): string[] {
  const seen = new Map<string, number>();
  return allocations.map((alloc) => {
    const { type, address } = alloc.recipient;
    const { customKey, customValue } = zapCustomRecord(alloc.recipient);
    const identity = JSON.stringify([
      type,
      address.trim().toLowerCase(),
      customKey ?? '',
      customValue ?? '',
    ]);
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    return JSON.stringify([identity, occurrence]);
  });
}

export interface ZapAmountInput {
  /** Text to show in the field: digits only, never above the maximum. */
  text: string;
  sats: number;
  /** True when the typed amount was above the maximum and was lowered to it. */
  capped: boolean;
}

export function parseZapAmountInput(rawText: string): ZapAmountInput {
  const digits = rawText.replace(/[^0-9]/g, '');
  const parsed = Number.parseInt(digits, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { text: digits, sats: 0, capped: false };
  }
  const sats = Math.min(parsed, MAX_ZAP_SATS);
  return { text: String(sats), sats, capped: parsed > MAX_ZAP_SATS };
}

export function selectTargetProgress(
  state: ZapSessionState,
  targetKey: string
): ZapTargetProgress {
  return state.progressByTarget[targetKey] ?? EMPTY_TARGET_PROGRESS;
}

export function isZapRecipientPaid(progress: ZapRecipientProgress | undefined): boolean {
  return progress?.phase === 'paid';
}

/** The wallet was opened, but nothing proves the payment went through. */
export function needsZapConfirmation(progress: ZapRecipientProgress | undefined): boolean {
  return progress?.phase === 'opened' || progress?.phase === 'unconfirmed';
}

export function countPaidRecipients(
  progress: ZapTargetProgress,
  recipientKeys: readonly string[]
): number {
  return recipientKeys.filter((key) => isZapRecipientPaid(progress[key])).length;
}

/** One split row of the Zap sheet: who it pays, and its key in the session store. */
export interface ZapSheetEntry {
  alloc: ValueSplitAllocation;
  key: string;
}

/** A row as the sheet shows it: `alloc.sats` is what it pays now (`buildZapSheetEntries`). */
export interface ZapSheetRow extends ZapSheetEntry {
  index: number;
  /** Its split share is more than what is left of the Zap's amount. */
  capped: boolean;
}

/** Sats this Zap handed to wallets (paid, or maybe paid), except `exceptKey`'s. */
function handedOffSats(progress: ZapTargetProgress, exceptKey?: string): number {
  return Object.entries(progress).reduce(
    (sum, [key, recipient]) => (key === exceptKey ? sum : sum + recipient.sats),
    0
  );
}

/**
 * Whether handoff `handoffId` stands, so the wallet may open: the store recorded it, or the
 * row was paid already (a deliberate extra tip, which the store does not count).
 */
export function handoffStands(progress: ZapRecipientProgress | undefined, handoffId: number): boolean {
  if (progress?.phase === 'paid') return true;
  return progress?.phase === 'opened' && progress.handoffId === handoffId;
}

/** What `recipientKey` may still be handed: the Zap's amount less every other handoff. */
export function zapBudgetFor(progress: ZapTargetProgress, recipientKey: string, zapSats: number): number {
  return Math.max(0, zapSats - handedOffSats(progress, recipientKey));
}

/**
 * The Zap sheet's rows for the current split. A row handed to a wallet keeps the sats it was
 * handed (a retry asks for the same amount). Any other row pays its split share, capped at what
 * is left of the Zap's amount: a split that changed between openings never pays past it. With
 * the split unchanged the cap never applies, since the shares add up to the amount at most.
 */
export function buildZapSheetEntries(
  allocations: readonly ValueSplitAllocation[],
  progress: ZapTargetProgress,
  zapSats: number
): ZapSheetRow[] {
  const keys = buildZapRecipientKeys(allocations);
  const leftSats = Math.max(0, zapSats - handedOffSats(progress));
  return allocations.map((alloc, index) => {
    const handed = progress[keys[index]];
    const sats = handed ? handed.sats : Math.min(alloc.sats, leftSats);
    return { alloc: { ...alloc, sats }, key: keys[index], index, capped: !handed && sats < alloc.sats };
  });
}

/** Rows Spruce can pay with something left to pay: a row the Zap's amount ran out for has 0. */
function payableEntries<T extends ZapSheetEntry>(entries: readonly T[]): T[] {
  return entries.filter((entry) => canZapRecipient(entry.alloc.recipient) && entry.alloc.sats > 0);
}

/**
 * The next row to pay, in feed order. A share Spruce cannot pay (`canZapRecipient`) is
 * skipped: it stays listed with its own sats and never moves to anyone else.
 */
export function nextZapEntry<T extends ZapSheetEntry>(
  entries: readonly T[],
  progress: ZapTargetProgress
): T | null {
  return payableEntries(entries).find((entry) => !isZapRecipientPaid(progress[entry.key])) ?? null;
}

/** What a finished Zap sent: the paid shares, and the shares Spruce could not pay. */
export interface ZapCompletion {
  sentSats: number;
  sentCount: number;
  unsentSats: number;
  unsentCount: number;
}

function sumShares(entries: readonly ZapSheetEntry[]): { sats: number; count: number } {
  return { sats: entries.reduce((sum, entry) => sum + entry.alloc.sats, 0), count: entries.length };
}

/** The Done banner's numbers: only paid shares count as sent. */
export function zapCompletion(entries: readonly ZapSheetEntry[], progress: ZapTargetProgress): ZapCompletion {
  const sent = sumShares(entries.filter((entry) => isZapRecipientPaid(progress[entry.key])));
  const unsent = sumShares(entries.filter((entry) => !canZapRecipient(entry.alloc.recipient)));
  return { sentSats: sent.sats, sentCount: sent.count, unsentSats: unsent.sats, unsentCount: unsent.count };
}

/** True once every share Spruce can pay is paid; never with nothing payable. */
export function allPayableZapEntriesPaid(
  entries: readonly ZapSheetEntry[],
  progress: ZapTargetProgress
): boolean {
  const payable = payableEntries(entries);
  return payable.length > 0 && payable.every((entry) => isZapRecipientPaid(progress[entry.key]));
}

/**
 * The invoice a retry must reuse. While it can still be paid, a wallet refuses
 * to pay it twice; once it has expired, a fresh invoice is needed.
 */
export function reusableZapInvoice(
  progress: ZapRecipientProgress | undefined,
  nowMs: number
): ZapInvoiceRef | undefined {
  if (!progress || progress.phase === 'paid' || !progress.invoice) return undefined;
  const expiresAtMs = decodeBolt11ExpiresAtMs(progress.invoice.bolt11);
  // An unknown expiry keeps the invoice: a wallet error beats a second payment.
  if (expiresAtMs === null || nowMs < expiresAtMs + ZAP_INVOICE_CLOCK_SKEW_MS) {
    return progress.invoice;
  }
  return undefined;
}

interface ZapRecipientEntry {
  ref: ZapRecipientRef;
  progress: ZapRecipientProgress;
}

function listRecipientEntries(state: ZapSessionState): ZapRecipientEntry[] {
  return Object.entries(state.progressByTarget).flatMap(([targetKey, recipients]) =>
    Object.entries(recipients).map(([recipientKey, progress]) => ({
      ref: { targetKey, recipientKey },
      progress,
    }))
  );
}

export interface ZapVerifyJob extends ZapRecipientRef {
  verifyUrl: string;
}

export function listZapVerifyJobs(state: ZapSessionState): ZapVerifyJob[] {
  return listRecipientEntries(state).flatMap(({ ref, progress }) =>
    progress.phase === 'verifying' ? [{ ...ref, verifyUrl: progress.verifyUrl }] : []
  );
}

export function zapSessionReducer(
  state: ZapSessionState,
  action: ZapSessionAction
): ZapSessionState {
  switch (action.type) {
    case 'handedOff':
      return handOff(state, action);
    case 'handoffFailed':
      return failHandoff(state, action, action.handoffId);
    case 'walletReturned':
      return returnFromWallet(state);
    case 'verifyFinished':
      return finishVerify(state, action, action.settled);
    case 'confirmedPaid':
      return confirmPaid(state, action);
    case 'reset':
      return setProgress(state, action, undefined);
  }
}

function handOff(
  state: ZapSessionState,
  action: Extract<ZapSessionAction, { type: 'handedOff' }>
): ZapSessionState {
  const current = getProgress(state, action);
  // A paid recipient stays paid: paying it again is an extra tip, not a retry.
  if (isZapRecipientPaid(current)) return state;
  // The bound itself: the sats handed to wallets for one Zap never pass its amount.
  const budget = zapBudgetFor(selectTargetProgress(state, action.targetKey), action.recipientKey, action.zapSats);
  if (action.sats <= 0 || action.sats > budget) return state;
  return setProgress(state, action, {
    phase: 'opened',
    sats: action.sats,
    handoffId: action.handoffId,
    isRetry: current !== undefined,
    ...(action.invoice ? { invoice: action.invoice } : {}),
  });
}

function failHandoff(
  state: ZapSessionState,
  ref: ZapRecipientRef,
  handoffId: number
): ZapSessionState {
  const current = getProgress(state, ref);
  // Only the latest handoff may fail; an older launch failing late changes nothing.
  if (current?.phase !== 'opened' || current.handoffId !== handoffId) return state;
  // An earlier attempt may still have paid, so a failed retry keeps asking.
  const fallback: ZapRecipientProgress | undefined = current.isRetry
    ? { phase: 'unconfirmed', sats: current.sats, ...(current.invoice ? { invoice: current.invoice } : {}) }
    : undefined;
  return setProgress(state, ref, fallback);
}

/**
 * Every recipient handed to a wallet may have been paid there. Verify the ones
 * with a verify URL; ask the user about the rest.
 */
function returnFromWallet(state: ZapSessionState): ZapSessionState {
  return listRecipientEntries(state).reduce((next, { ref, progress }) => {
    if (progress.phase !== 'opened') return next;
    const { invoice, sats } = progress;
    return setProgress(
      next,
      ref,
      invoice?.verifyUrl
        ? { phase: 'verifying', sats, verifyUrl: invoice.verifyUrl, invoice }
        : { phase: 'unconfirmed', sats, ...(invoice ? { invoice } : {}) }
    );
  }, state);
}

function finishVerify(
  state: ZapSessionState,
  ref: ZapRecipientRef,
  settled: boolean
): ZapSessionState {
  const current = getProgress(state, ref);
  // Ignore a late result for a recipient the user already confirmed, reset or retried.
  if (current?.phase !== 'verifying') return state;
  return setProgress(
    state,
    ref,
    settled
      ? { phase: 'paid', sats: current.sats, via: 'verified' }
      : { phase: 'unconfirmed', sats: current.sats, invoice: current.invoice }
  );
}

function confirmPaid(state: ZapSessionState, ref: ZapRecipientRef): ZapSessionState {
  const current = getProgress(state, ref);
  if (!current) return state;
  return setProgress(state, ref, { phase: 'paid', sats: current.sats, via: 'confirmed' });
}

function getProgress(
  state: ZapSessionState,
  ref: ZapRecipientRef
): ZapRecipientProgress | undefined {
  return state.progressByTarget[ref.targetKey]?.[ref.recipientKey];
}

function setProgress(
  state: ZapSessionState,
  ref: ZapRecipientRef,
  progress: ZapRecipientProgress | undefined
): ZapSessionState {
  const recipients: Record<string, ZapRecipientProgress> = {
    ...selectTargetProgress(state, ref.targetKey),
  };
  delete recipients[ref.recipientKey];
  if (progress) recipients[ref.recipientKey] = progress;

  // Drop empty targets so the session only holds zaps with real progress.
  const progressByTarget: Record<string, ZapTargetProgress> = { ...state.progressByTarget };
  delete progressByTarget[ref.targetKey];
  if (Object.keys(recipients).length > 0) progressByTarget[ref.targetKey] = recipients;
  return { progressByTarget };
}

export interface ZapSessionStore {
  getState: () => ZapSessionState;
  dispatch: (action: ZapSessionAction) => void;
  subscribe: (listener: () => void) => () => void;
}

/** Minimal external store, shaped for React's `useSyncExternalStore`. */
export function createZapSessionStore(
  initial: ZapSessionState = EMPTY_ZAP_SESSION
): ZapSessionStore {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    dispatch: (action) => {
      const next = zapSessionReducer(state, action);
      if (next === state) return;
      state = next;
      listeners.forEach((listener) => listener());
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type SettlementCheck = (signal: AbortSignal) => Promise<boolean>;
export type SettlementPollResult = 'settled' | 'unsettled' | 'cancelled';

export interface SettlementPollOptions {
  signal: AbortSignal;
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * Calls `check` until it reports settled, the timeout passes, or `signal`
 * aborts. A failed check counts as "not settled yet", never as paid.
 */
export async function pollUntilSettled(
  check: SettlementCheck,
  options: SettlementPollOptions
): Promise<SettlementPollResult> {
  const {
    signal,
    intervalMs = VERIFY_POLL_INTERVAL_MS,
    timeoutMs = VERIFY_POLL_TIMEOUT_MS,
    now = Date.now,
    sleep = abortableDelay,
  } = options;
  const deadline = now() + timeoutMs;
  while (!signal.aborted) {
    if (await checkSafely(check, signal)) return 'settled';
    if (signal.aborted) break;
    if (now() + intervalMs > deadline) return 'unsettled';
    await sleep(intervalMs, signal);
  }
  return 'cancelled';
}

async function checkSafely(check: SettlementCheck, signal: AbortSignal): Promise<boolean> {
  try {
    return (await check(signal)) === true;
  } catch {
    return false;
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

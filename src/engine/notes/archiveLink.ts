/**
 * Signed links to archived episodes. While an episode's storage is unpaid (it is in grace),
 * the server refuses its link with 402 `ARCHIVE_PAYMENT_DUE`, so the app says "add credits"
 * rather than blaming the connection. The server alone decides: older servers still allow
 * grace playback, and a cached list or balance may predate a top-up on another device.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { NotesApiError } from './notesModel';
import { ARCHIVE_LINK_UNAVAILABLE_MESSAGE } from './archivePlayback';
import { walletEpoch } from './walletEpoch';

/**
 * A server answer carries the wallet epoch it was asked in (`walletEpoch.ts`). `stale`: the
 * recovery key changed since. The answer belongs to an Archive this device no longer
 * shows: drop it, and say nothing.
 */
export type ArchiveLinkResult =
  | { kind: 'ok'; url: string; epoch: number }
  | { kind: 'payment_due'; epoch: number }
  | { kind: 'failed' }
  | { kind: 'stale' };

export const ARCHIVE_PAYMENT_DUE_MESSAGE = 'Add credits to play archived episodes.';

const PAYMENT_REQUIRED_STATUS = 402;
const PAYMENT_DUE_SERVER_CODES: ReadonlySet<string> = new Set([
  'ARCHIVE_PAYMENT_DUE',
  'INSUFFICIENT_CREDITS',
]);

/**
 * True when the server refused a link because the episode's storage is unpaid: an HTTP 402
 * with a payment code. Any other status is a failure, whatever its body says.
 */
export function isArchivePaymentDue(err: unknown): boolean {
  if (!(err instanceof NotesApiError) || err.statusCode !== PAYMENT_REQUIRED_STATUS) return false;
  return err.code === 'INSUFFICIENT_CREDITS' || PAYMENT_DUE_SERVER_CODES.has(err.serverCode ?? '');
}

/** What a link request that failed in wallet `epoch` means for the listener. */
export function archiveLinkFailure(err: unknown, epoch: number): ArchiveLinkResult {
  return isArchivePaymentDue(err) ? { kind: 'payment_due', epoch } : { kind: 'failed' };
}

/**
 * The answer as it stands now: one asked under a replaced recovery key is `stale`. Call it
 * synchronously right before acting on the answer, not only when it arrives.
 */
export function currentArchiveLink(result: ArchiveLinkResult): ArchiveLinkResult {
  return 'epoch' in result && !walletEpoch.isCurrent(result.epoch) ? { kind: 'stale' } : result;
}

/** The archived copy can't be streamed or downloaded until credits are added. */
export class ArchivePaymentDueError extends Error {
  constructor() {
    super(ARCHIVE_PAYMENT_DUE_MESSAGE);
    this.name = 'ArchivePaymentDueError';
  }
}

/** The recovery key changed meanwhile: whatever asked stops, and nothing is shown. */
export class ArchiveKeyChangedError extends Error {
  constructor() {
    super('The recovery key changed.');
    this.name = 'ArchiveKeyChangedError';
  }
}

/** The link, still this wallet's, or the error whose message tells the listener what to do. */
export function requireArchiveLink(answer: ArchiveLinkResult): string {
  const result = currentArchiveLink(answer);
  if (result.kind === 'ok') return result.url;
  if (result.kind === 'payment_due') throw new ArchivePaymentDueError();
  if (result.kind === 'stale') throw new ArchiveKeyChangedError();
  throw new Error(ARCHIVE_LINK_UNAVAILABLE_MESSAGE);
}

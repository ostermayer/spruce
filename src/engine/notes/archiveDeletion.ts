/**
 * Deleting from the Archive is permanent, so every delete asks twice: first what goes, then
 * that it cannot be undone. Bulk deletes run one at a time, wait out the server's rate limit
 * and report what failed.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { ConfirmationCopy } from '../utils/confirmationCopy';
import { NotesApiError } from './notesModel';

export type ArchiveDeleteScope =
  | { kind: 'episode'; title: string }
  | { kind: 'show'; showTitle: string; episodeCount: number }
  | { kind: 'all'; episodeCount: number; showCount: number };

const LIBRARY_UNCHANGED = 'Your library does not change.';

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function firstDeletePrompt(scope: ArchiveDeleteScope): ConfirmationCopy {
  const base = { confirmLabel: 'Delete', destructive: true };
  if (scope.kind === 'episode') {
    return { ...base, title: `Delete “${scope.title}” from your Archive?`, message: LIBRARY_UNCHANGED };
  }
  if (scope.kind === 'show') {
    return {
      ...base,
      title: `Delete “${scope.showTitle}” from your Archive?`,
      message: `${plural(scope.episodeCount, 'archived episode')} will be deleted. ${LIBRARY_UNCHANGED}`,
    };
  }
  return {
    ...base,
    title: 'Delete your entire Archive?',
    message: `${plural(scope.episodeCount, 'archived episode')} from ${plural(scope.showCount, 'show')} will be deleted. ${LIBRARY_UNCHANGED}`,
  };
}

function secondDeletePrompt(scope: ArchiveDeleteScope): ConfirmationCopy {
  const single = scope.kind === 'episode' || scope.episodeCount === 1;
  return {
    title: 'Delete permanently?',
    message: single
      ? "This can't be undone. The archived copy is deleted from the server."
      : "This can't be undone. The archived copies are deleted from the server.",
    confirmLabel: 'Delete Permanently',
    destructive: true,
  };
}

/** The two prompts every Archive delete shows, in order. */
export function archiveDeletePrompts(
  scope: ArchiveDeleteScope
): readonly [ConfirmationCopy, ConfirmationCopy] {
  return [firstDeletePrompt(scope), secondDeletePrompt(scope)];
}

export interface SequentialRunResult<T> {
  succeeded: T[];
  failed: T[];
  /** True when `shouldStop` ended the run early; the items after it were not tried. */
  stopped: boolean;
}

export interface SequentialRunOptions {
  onProgress?: (done: number, total: number) => void;
  /** Checked before each item: true ends the run (the wallet changed under a bulk delete). */
  shouldStop?: () => boolean;
  /** Milliseconds to wait before retrying a failed item, or null to give up on it. */
  retryDelayMs?: (error: unknown, attempt: number) => number | null;
  wait?: (ms: number) => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function runWithRetry<T>(
  item: T,
  task: (item: T) => Promise<void>,
  options: SequentialRunOptions
): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await task(item);
      return true;
    } catch (err) {
      const delay = options.retryDelayMs?.(err, attempt) ?? null;
      if (delay === null) return false;
      await (options.wait ?? sleep)(delay);
    }
  }
}

/** Runs `task` on each item in order, never two at once, and reports progress after each. */
export async function runSequentially<T>(
  items: readonly T[],
  task: (item: T) => Promise<void>,
  options: SequentialRunOptions = {}
): Promise<SequentialRunResult<T>> {
  const result: SequentialRunResult<T> = { succeeded: [], failed: [], stopped: false };
  for (const item of items) {
    if (options.shouldStop?.()) {
      result.stopped = true;
      break;
    }
    const ok = await runWithRetry(item, task, options);
    (ok ? result.succeeded : result.failed).push(item);
    options.onProgress?.(result.succeeded.length + result.failed.length, items.length);
  }
  return result;
}

const MAX_RATE_LIMIT_RETRIES = 5;
const DEFAULT_RATE_LIMIT_WAIT_SEC = 10;
const MAX_RATE_LIMIT_WAIT_SEC = 60;
const MS_PER_SEC = 1000;

/** The server allows about 120 deletes a minute; a bulk delete waits when told to slow down. */
export function archiveDeleteRetryDelayMs(error: unknown, attempt: number): number | null {
  if (!(error instanceof NotesApiError) || error.code !== 'RATE_LIMITED') return null;
  if (attempt >= MAX_RATE_LIMIT_RETRIES) return null;
  const waitSec = Math.min(MAX_RATE_LIMIT_WAIT_SEC, error.retryAfterSec ?? DEFAULT_RATE_LIMIT_WAIT_SEC);
  return Math.max(1, waitSec) * MS_PER_SEC;
}

/** The alert after a bulk delete, or null when everything was deleted. */
export function bulkDeleteFailureNotice(failed: number, total: number): { title: string; message: string } | null {
  if (failed === 0) return null;
  const deleted = total - failed;
  return {
    title: "Some episodes weren't deleted",
    message: `Deleted ${deleted} of ${plural(total, 'episode')}. ${plural(failed, 'episode')} couldn't be deleted. Check your connection and try again.`,
  };
}

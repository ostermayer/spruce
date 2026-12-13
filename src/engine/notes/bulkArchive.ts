/**
 * Archive Latest Unplayed: one episode at a time, for the wallet the listener confirmed.
 * It stops when credits run out, and quietly as soon as the recovery key changes, so the
 * new key is never billed for the old key's run.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

export interface BulkArchiveResult {
  /** Episodes archived (a skipped one, already archived or private, does not count). */
  done: number;
  outOfCredits: boolean;
  /** The recovery key changed: the run ended early and says nothing. */
  stopped: boolean;
}

export interface BulkArchiveOptions {
  /** False once the wallet the run was confirmed for is no longer current. */
  isCurrent: () => boolean;
  isOutOfCredits: (err: unknown) => boolean;
  /** Before each episode, with the number archived so far. */
  onStart?: (done: number) => void;
}

export async function archiveEachInTurn<T>(
  candidates: readonly T[],
  archiveOne: (candidate: T) => Promise<unknown>,
  options: BulkArchiveOptions
): Promise<BulkArchiveResult> {
  let done = 0;
  for (const candidate of candidates) {
    if (!options.isCurrent()) return { done, outOfCredits: false, stopped: true };
    options.onStart?.(done);
    try {
      if (await archiveOne(candidate)) done += 1;
    } catch (err) {
      if (options.isOutOfCredits(err)) return { done, outOfCredits: true, stopped: false };
    }
  }
  return { done, outOfCredits: false, stopped: !options.isCurrent() };
}

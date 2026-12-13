/**
 * The wallet epoch counts recovery-key changes. An archive request takes the epoch when it
 * starts, and its result, success or error, is applied only while the epoch is unchanged:
 * after a key change it belongs to an Archive this device no longer shows, so it is dropped
 * quietly (no list change, no cache write, no error message). Archive progress writes and
 * bulk runs follow the same rule.
 *
 * Check `isCurrent` synchronously, right before each state change. A check made when a
 * request resolves is too early: the next await lets another key become current.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

export interface EpochCounter {
  /** The epoch now: take it when a request starts. */
  current(): number;
  /** A recovery-key change: every result of an older epoch is dropped. */
  advance(): void;
  /** True while nothing has changed since `epoch` was taken. */
  isCurrent(epoch: number): boolean;
}

export function createEpochCounter(): EpochCounter {
  let epoch = 0;
  return {
    current: () => epoch,
    advance: () => {
      epoch += 1;
    },
    isCurrent: (taken) => taken === epoch,
  };
}

/**
 * Opens a prompt for the wallet as it is now. `onConfirm` gets that wallet's epoch, and does
 * not run at all when the recovery key changed while the prompt was open: what the prompt
 * showed, and would bill or delete, was the old key's.
 */
export function confirmForWallet(
  counter: EpochCounter,
  openPrompt: (onConfirm: () => void) => void,
  onConfirm: (epoch: number) => void
): void {
  const epoch = counter.current();
  openPrompt(() => {
    if (counter.isCurrent(epoch)) onConfirm(epoch);
  });
}

/** The one wallet epoch. The notes service advances it on every recovery-key change. */
export const walletEpoch = createEpochCounter();

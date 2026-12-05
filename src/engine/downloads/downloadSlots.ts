/**
 * Pure bounded-concurrency gate for download transfers.
 *
 * The store already limits visible downloads, and stream caches skip that limit. The gate
 * mirrors the same rule: a transfer that bypasses the store's limit also bypasses the gate,
 * so a row the store marks "downloading" never sits at 0% waiting for a slot.
 * Zero React Native / Expo imports so the gate stays unit-testable in Node.
 */

export const MIN_CONCURRENT_DOWNLOADS = 1;
export const MAX_CONCURRENT_DOWNLOADS = 3;
export const DEFAULT_CONCURRENT_DOWNLOADS = 2;

export interface SlotLease {
  readonly acquired: boolean;
  /** Idempotent: a second call never frees a slot twice. */
  release(): void;
}

interface SlotWaiter {
  episodeId: string;
  grant: (lease: SlotLease) => void;
}

const DENIED_LEASE: SlotLease = { acquired: false, release: () => {} };
const BYPASS_LEASE: SlotLease = { acquired: true, release: () => {} };

export function clampConcurrentDownloads(limit: number): number {
  const rounded = Math.round(limit) || DEFAULT_CONCURRENT_DOWNLOADS;
  return Math.max(MIN_CONCURRENT_DOWNLOADS, Math.min(MAX_CONCURRENT_DOWNLOADS, rounded));
}

export class DownloadSlotGate {
  private limit: number;
  private running = 0;
  private waiters: SlotWaiter[] = [];

  constructor(limit = DEFAULT_CONCURRENT_DOWNLOADS) {
    this.limit = clampConcurrentDownloads(limit);
  }

  setLimit(limit: number): void {
    this.limit = clampConcurrentDownloads(limit);
    this.pump();
  }

  get runningCount(): number {
    return this.running;
  }

  hasWaiter(episodeId: string): boolean {
    return this.waiters.some((w) => w.episodeId === episodeId);
  }

  acquire(episodeId: string, options: { useSlot: boolean }): Promise<SlotLease> {
    if (!options.useSlot) return Promise.resolve(BYPASS_LEASE);
    if (this.running < this.limit) return Promise.resolve(this.takeSlot());
    return new Promise<SlotLease>((grant) => {
      this.waiters.push({ episodeId, grant });
    });
  }

  /** Resolves every waiter of the episode with a denied lease. */
  cancelWaiters(episodeId: string): void {
    const cancelled = this.waiters.filter((w) => w.episodeId === episodeId);
    this.waiters = this.waiters.filter((w) => w.episodeId !== episodeId);
    for (const waiter of cancelled) waiter.grant(DENIED_LEASE);
  }

  private takeSlot(): SlotLease {
    this.running++;
    let released = false;
    return {
      acquired: true,
      release: () => {
        if (released) return;
        released = true;
        this.running = Math.max(0, this.running - 1);
        this.pump();
      },
    };
  }

  private pump(): void {
    while (this.running < this.limit && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (next) next.grant(this.takeSlot());
    }
  }
}

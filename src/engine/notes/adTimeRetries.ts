/**
 * Asks for ad times to make again at a set time, unprompted: after a rate limit's wait, a
 * failure in transit, or a job that vanished. One timer for the earliest; asks that are due run
 * one after another, so a new rate limit holds the rest. Clock and timers are injected.
 */

/** Episodes kept waiting for a retry at most; the oldest goes first (a new trigger still asks). */
export const MAX_AD_TIME_RETRIES_KEPT = 100;

export interface AdTimeRetriesDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  run(episodeKey: string): Promise<void>;
}

export class AdTimeRetries {
  private readonly dueAtMs = new Map<string, number>();
  private timer: unknown = null;
  private timerAtMs = Infinity;
  private running = false;

  constructor(private readonly deps: AdTimeRetriesDeps) {}

  /** Asks for the episode at `atMs`; a time already set for it stands (retry times only grow). */
  schedule(episodeKey: string, atMs: number): void {
    if (this.dueAtMs.has(episodeKey)) return;
    this.dueAtMs.set(episodeKey, atMs);
    while (this.dueAtMs.size > MAX_AD_TIME_RETRIES_KEPT) this.dueAtMs.delete(this.dueAtMs.keys().next().value as string);
    this.arm();
  }

  isScheduled(episodeKey: string): boolean {
    return this.dueAtMs.has(episodeKey);
  }

  /** Runs the retries that are due. Android runs no JS timers in the background; status ticks still come. */
  pump(): void {
    if (this.running || this.nextDue() === null) return;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
    this.timerAtMs = Infinity;
    void this.runDue();
  }

  private arm(): void {
    if (this.running || this.dueAtMs.size === 0) return;
    const next = Math.min(...this.dueAtMs.values());
    if (this.timer !== null && this.timerAtMs <= next) return;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timerAtMs = next;
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      this.timerAtMs = Infinity;
      void this.runDue();
    }, Math.max(0, next - this.deps.now()));
  }

  private nextDue(): string | null {
    const now = this.deps.now();
    let best: [string, number] | null = null;
    for (const entry of this.dueAtMs) {
      if (entry[1] <= now && (!best || entry[1] < best[1])) best = entry;
    }
    return best ? best[0] : null;
  }

  private async runDue(): Promise<void> {
    this.running = true;
    try {
      for (let key = this.nextDue(); key !== null; key = this.nextDue()) {
        this.dueAtMs.delete(key);
        await this.deps.run(key).catch(() => {});
      }
    } finally {
      this.running = false;
      this.arm();
    }
  }
}

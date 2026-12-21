/**
 * Asks for ad times to make again at a set time, unprompted: after a rate limit's or a busy
 * server's wait, a failure in transit, or a job that vanished. One timer for the earliest; asks
 * that are due run one after another, so a new rate limit holds the rest. A retry runs only
 * while someone is about to hear its episode; one that comes due unheard is parked until they
 * are (`wake`). Clock and timers are injected.
 */

/** Episodes kept waiting for a retry at most; the oldest goes first (a new trigger still asks). */
export const MAX_AD_TIME_RETRIES_KEPT = 100;

export interface AdTimeRetriesDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  run(episodeKey: string): Promise<void>;
  /** Someone is about to hear the episode now (it plays, downloads or plays next). */
  isHeard(episodeKey: string): boolean;
}

export class AdTimeRetries {
  private readonly dueAtMs = new Map<string, number>();
  /** Due retries waiting for someone to hear their episode, with the time they were due. */
  private readonly parked = new Map<string, number>();
  private timer: unknown = null;
  private timerAtMs = Infinity;
  private running = false;

  constructor(private readonly deps: AdTimeRetriesDeps) {}

  /** Asks for the episode at `atMs`; a time already set for it stands (retry times only grow). */
  schedule(episodeKey: string, atMs: number): void {
    if (this.dueAtMs.has(episodeKey) || this.parked.has(episodeKey)) return;
    this.dueAtMs.set(episodeKey, atMs);
    while (this.dueAtMs.size + this.parked.size > MAX_AD_TIME_RETRIES_KEPT) this.dropOldest();
    this.arm();
  }

  isScheduled(episodeKey: string): boolean {
    return this.dueAtMs.has(episodeKey) || this.parked.has(episodeKey);
  }

  cancel(episodeKey: string): void {
    this.dueAtMs.delete(episodeKey);
    this.parked.delete(episodeKey);
    if (this.dueAtMs.size === 0 && this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
      this.timerAtMs = Infinity;
    }
  }

  /** Runs the retries that are due. Android runs no JS timers in the background; status ticks still come. */
  pump(): void {
    if (this.running || this.nextDue() === null) return;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
    this.timerAtMs = Infinity;
    void this.runDue();
  }

  /** Parks every retry whose episode nobody is about to hear (the app went to the background). */
  parkUnheard(): void {
    for (const [key, atMs] of [...this.dueAtMs]) {
      if (this.deps.isHeard(key)) continue;
      this.dueAtMs.delete(key);
      this.parked.set(key, atMs);
    }
    if (this.dueAtMs.size === 0 && this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
      this.timerAtMs = Infinity;
    }
  }

  /** The audience changed: parked retries go when due, if heard now (`runDue` parks the rest again). */
  wake(): void {
    for (const [key, atMs] of this.parked) this.dueAtMs.set(key, atMs);
    this.parked.clear();
    this.pump();
    this.arm();
  }

  clear(): void {
    this.dueAtMs.clear();
    this.parked.clear();
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
    this.timerAtMs = Infinity;
  }

  private dropOldest(): void {
    const from = this.parked.size > 0 ? this.parked : this.dueAtMs;
    from.delete(from.keys().next().value as string);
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
        const atMs = this.dueAtMs.get(key) ?? 0;
        this.dueAtMs.delete(key);
        if (!this.deps.isHeard(key)) {
          this.parked.set(key, atMs);
          continue;
        }
        await this.deps.run(key).catch(() => {});
      }
    } finally {
      this.running = false;
      this.arm();
    }
  }
}

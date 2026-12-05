/**
 * Decides when the Notes search bar may start a search, so one user intent costs at
 * most one paid AI search:
 *  - Typing is debounced; only the text the user pauses on is searched.
 *  - Search (keyboard return) and a final voice result run at once and cancel the
 *    pending debounce.
 *  - While dictation streams partial text, nothing paid is scheduled; only the final
 *    transcript is searched. A keyboard edit ends the dictation hold.
 *  - A query whose paid search already started is never sent again until the text
 *    changes or that same search fails.
 *  - A report for text the user has already replaced (a render that lags behind the
 *    newest keystroke or transcript) changes nothing.
 *
 * Pure and clock-injected so the rules are unit-tested without React or timers.
 */

export const HYBRID_SEARCH_DEBOUNCE_MS = 550;
/** Shorter typed queries stay on-device until the user presses Search. */
export const HYBRID_SEARCH_MIN_CHARS = 4;

export interface SchedulerClock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * `keep`: a search for this exact text is running or done, or the report is stale;
 * keep the current search and result. `scheduled` / `local_only`: the text is new.
 */
export type QueryChangeOutcome = 'keep' | 'scheduled' | 'local_only';

/**
 * Starts a search. `paid` is true when the search may use AI credits; pass `requestId`
 * back to `settled` so a late, superseded search cannot clear a newer one's record.
 */
export type SearchRunner = (query: string, paid: boolean, requestId: number) => void;

export interface HybridSearchSchedulerOptions {
  /** Live check that AI search is on and the wallet has credits. */
  canRunPaid: () => boolean;
  clock?: SchedulerClock;
  debounceMs?: number;
  minChars?: number;
}

interface StartedSearch {
  id: number;
  query: string;
  paid: boolean;
}

const SYSTEM_CLOCK: SchedulerClock = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class HybridSearchScheduler {
  private readonly clock: SchedulerClock;
  private readonly debounceMs: number;
  private readonly minChars: number;
  private pendingTimer: unknown = null;
  private lastStarted: StartedSearch | null = null;
  private nextRequestId = 1;
  private dictating = false;
  /** Trimmed text from the newest input event; null until the first one. */
  private latestInput: string | null = null;

  constructor(private readonly options: HybridSearchSchedulerOptions) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.debounceMs = options.debounceMs ?? HYBRID_SEARCH_DEBOUNCE_MS;
    this.minChars = options.minChars ?? HYBRID_SEARCH_MIN_CHARS;
  }

  /** Call whenever the rendered query text or AI eligibility changes. */
  queryChanged(rawQuery: string, run: SearchRunner): QueryChangeOutcome {
    const query = rawQuery.trim();
    if (this.isStale(query)) return 'keep';
    this.cancelPending();
    if (this.alreadyCovers(query)) return 'keep';
    this.lastStarted = null;
    if (this.dictating || query.length < this.minChars || !this.options.canRunPaid()) {
      return 'local_only';
    }
    this.pendingTimer = this.clock.setTimeout(() => {
      this.pendingTimer = null;
      // The user may have typed on before the render that re-plans this search.
      if (this.isStale(query)) return;
      this.start(query, run);
    }, this.debounceMs);
    return 'scheduled';
  }

  /** The user edited the text with the keyboard: dictation no longer holds searches. */
  keyboardEdit(rawText: string): void {
    this.dictating = false;
    this.latestInput = rawText.trim();
  }

  /** Partial dictation: keep it local and drop any pending paid search. */
  voicePartial(rawText: string): void {
    this.cancelPending();
    this.dictating = true;
    this.latestInput = rawText.trim();
  }

  /** Final dictation result: search it once, right away. Empty text ends dictation. */
  voiceFinal(rawText: string, run: SearchRunner): void {
    this.submit(rawText, run);
  }

  /** Explicit Search: run now unless this exact text already has a search. */
  submit(rawQuery: string, run: SearchRunner): void {
    const query = rawQuery.trim();
    this.cancelPending();
    this.dictating = false;
    this.latestInput = query;
    if (!query || this.alreadyCovers(query)) return;
    this.start(query, run);
  }

  /** Report a finished search. A paid search without an AI result may be retried. */
  settled(requestId: number, aiSucceeded: boolean): void {
    const started = this.lastStarted;
    if (!aiSucceeded && started?.paid && started.id === requestId) {
      this.lastStarted = null;
    }
  }

  dispose(): void {
    this.cancelPending();
  }

  /** True when newer input has replaced this text. */
  private isStale(query: string): boolean {
    return this.latestInput !== null && query !== this.latestInput;
  }

  /** A local search covers the text only while a paid one is still not possible. */
  private alreadyCovers(query: string): boolean {
    const started = this.lastStarted;
    if (!query || started?.query !== query) return false;
    return started.paid || !this.options.canRunPaid();
  }

  private start(query: string, run: SearchRunner): void {
    const id = this.nextRequestId++;
    const paid = this.options.canRunPaid();
    this.lastStarted = { id, query, paid };
    run(query, paid, id);
  }

  private cancelPending(): void {
    if (this.pendingTimer === null) return;
    this.clock.clearTimeout(this.pendingTimer);
    this.pendingTimer = null;
  }
}

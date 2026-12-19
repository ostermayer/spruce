/**
 * Free device space, as the phone's Settings shows it.
 *
 * iOS counts space it can free on demand (purgeable caches, offloadable iCloud files) as
 * available. `Paths.availableDiskSpace` (`systemFreeSize`) leaves that space out, so it can
 * read 11 GB on a phone whose Settings reads 59 GB. The legacy `getFreeDiskStorageAsync()`
 * reads the Settings figure on iOS (`volumeAvailableCapacityForImportantUsage`). On Android it
 * reads `StatFs` on the data partition, which leaves out cache Android can clear, so it can
 * read below Settings (roadmap, review round 1 Astra F1). The strict figure stays as the
 * fallback. Zero React Native / Expo imports so the choice stays unit-testable in Node.
 */

export interface FreeSpaceSources {
  /** The figure the phone's Settings shows. May reject. */
  readSettingsFreeBytes: () => Promise<number>;
  /** The strict free figure, without space the system can free on demand. May throw. */
  readStrictFreeBytes: () => number;
}

/** A byte count a screen can show: finite and above zero. */
export function isKnownByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** The Settings figure when known, else the strict figure, else 0 (unknown). */
export function chooseFreeDiskBytes(settingsBytes: unknown, strictBytes: unknown): number {
  if (isKnownByteCount(settingsBytes)) return settingsBytes;
  return isKnownByteCount(strictBytes) ? strictBytes : 0;
}

/** Reads the strict figure only when the Settings figure is missing or invalid. */
export async function readFreeDiskBytes(sources: FreeSpaceSources): Promise<number> {
  let settingsBytes: unknown;
  try {
    settingsBytes = await sources.readSettingsFreeBytes();
  } catch {
    settingsBytes = undefined;
  }
  if (isKnownByteCount(settingsBytes)) return settingsBytes;
  let strictBytes: unknown;
  try {
    strictBytes = sources.readStrictFreeBytes();
  } catch {
    strictBytes = undefined;
  }
  return chooseFreeDiskBytes(settingsBytes, strictBytes);
}

type Listener = () => void;

/**
 * The free-space figure every screen shows, shared so More and Storage never disagree.
 * Reads can finish out of order (a focus, a finished download, a return to the app): each
 * gets a rising request id. A known reading shows only if its read started after the read now
 * shown. An unknown reading (0, a rejection or a throw) clears the figure, so the row hides,
 * only if it comes from the newest read: a superseded failure never hides a figure that a
 * newer read is about to replace. The figure stays while a read is in flight (no blink).
 */
export class FreeSpaceReadings {
  private bytes = 0;
  private lastRequest = 0;
  private shownRequest = 0;
  private readonly listeners = new Set<Listener>();

  readonly getSnapshot = (): number => this.bytes;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Never rejects: a failed read counts as unknown. */
  async refresh(read: () => Promise<number>): Promise<void> {
    const request = ++this.lastRequest;
    let reading: unknown;
    try {
      reading = await read();
    } catch {
      reading = 0;
    }
    if (request < this.shownRequest) return;
    const bytes = isKnownByteCount(reading) ? reading : 0;
    if (bytes === 0 && request !== this.lastRequest) return;
    this.shownRequest = request;
    this.show(bytes);
  }

  private show(bytes: number): void {
    if (bytes === this.bytes) return;
    this.bytes = bytes;
    for (const listener of [...this.listeners]) listener();
  }
}

/** Starts a one-shot timer; injectable so tests run without real time. */
export type StartTimer = (run: () => void, delayMs: number) => void;

const startRealTimer: StartTimer = (run, delayMs) => {
  setTimeout(run, delayMs);
};

/**
 * Collapses a burst of signals into one call, `delayMs` after the first: a bulk delete reads
 * free space once, and a caller's rollback delete right after a transfer settles is already on
 * disk when the call comes. A signal after the call starts a new burst, so no change is lost.
 */
export class CoalescedSignal {
  private pending = false;
  private readonly listeners = new Set<Listener>();

  constructor(
    private readonly delayMs: number,
    private readonly startTimer: StartTimer = startRealTimer
  ) {}

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  schedule(): void {
    // Nobody watching: the next screen to gain focus reads on its own.
    if (this.pending || this.listeners.size === 0) return;
    this.pending = true;
    this.startTimer(() => this.fire(), this.delayMs);
  }

  private fire(): void {
    this.pending = false;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // One listener's failure never stops the others, nor the delete that signalled.
      }
    }
  }
}

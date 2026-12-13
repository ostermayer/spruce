/**
 * Loads and writes the archive progress map (`archiveProgress.ts`) for the store.
 * - In the foreground, changes are written together a moment later. In the background they
 *   are written at once: Android runs no JS timers there, while playback status still arrives.
 * - The stored map is merged in before any write. After a failed load nothing is written
 *   until a load succeeds, so one bad launch cannot erase the saved progress.
 * - A failed write is retried a few times, each wait twice as long as the last; a new change
 *   is always tried again.
 * - An episode opened while storage could not be read merges with its stored entry field by
 *   field once it can (`mergeUnreadArchiveProgress`), so a failed read never unplays it. A
 *   state the listener set on purpose (Mark Played or Unplayed) is never merged again.
 * - Every change carries the wallet epoch (`walletEpoch.ts`) it was made in: one from before
 *   a recovery-key change is ignored, so nothing of the old key's progress comes back.
 * - The map is stored with its wallet's tag. Once the wallet is known (`setWallet`), a map
 *   of another wallet, or an untagged one from an earlier build, is cleared as at a key
 *   change, also when the old key was never read (both reads failed at launch).
 * Zero React Native / Expo imports: storage, clock, app state and timers are injected.
 */

import {
  ArchivePlaybackProgress,
  ArchivePlaybackProgressMap,
  archivePlaybackProgressFor,
  archiveProgressEntryFor,
  mergeArchivePlaybackProgress,
  mergeUnreadArchiveProgress,
  ProgressEpisode,
  StoredArchiveProgress,
  withArchiveProgressEntry,
  withoutArchivePlaybackProgress,
} from './archiveProgress';

export const ARCHIVE_PROGRESS_SAVE_DELAY_MS = 2_000;
/** Retries of one failed write; any new change starts over. */
export const ARCHIVE_PROGRESS_MAX_RETRIES = 4;

type TimerHandle = ReturnType<typeof setTimeout>;

export interface ArchiveProgressKeeperDeps {
  /** Reads the stored map; throws when storage cannot be read. */
  load: () => Promise<StoredArchiveProgress>;
  save: (stored: StoredArchiveProgress) => Promise<void>;
  now: () => number;
  isForeground: () => boolean;
  setTimer: (run: () => void, delayMs: number) => TimerHandle;
  clearTimer: (handle: TimerHandle) => void;
  /** The wallet epoch now. */
  epoch: () => number;
  /**
   * Storage was read at last, and an episode opened before then turns out played there: the
   * open episode shows it too.
   */
  onLatePlayed?: (episodeKey: string, entry: ArchivePlaybackProgress) => void;
}

export class ArchiveProgressKeeper {
  private map: ArchivePlaybackProgressMap = {};
  /** The tag of the wallet `map` belongs to; null when untagged. */
  private mapWallet: string | null = null;
  /** The tag of the recovery key now; null while none is known. */
  private wallet: string | null = null;
  private loaded = false;
  private dirty = false;
  private failures = 0;
  private timer: TimerHandle | null = null;
  private timerIsRetry = false;
  private writing: Promise<void> | null = null;
  /** Keys deleted from the Archive this session: never saved again, nor merged back in. */
  private readonly deleted = new Set<string>();
  /**
   * Keys opened before the stored map could be read, with their stored entry once it is
   * (null until then, or when none is stored). Their saves merge with it field by field.
   */
  private readonly unread = new Map<string, ArchivePlaybackProgress | null>();
  /** Keys the listener marked on purpose this session: saved as is, never merged again. */
  private readonly confirmed = new Set<string>();
  private readonly deps: ArchiveProgressKeeperDeps;

  constructor(deps: ArchiveProgressKeeperDeps) {
    this.deps = deps;
  }

  /** Merges the stored map in; false while storage cannot be read. */
  async load(): Promise<boolean> {
    if (this.loaded) return true;
    try {
      const stored = await this.deps.load();
      // A clear() during the read replaced everything, so the read is stale.
      if (!this.loaded) this.adopt(stored);
    } catch {
      // Stays unloaded: nothing is written until a read succeeds.
    }
    return this.loaded;
  }

  /** The saved entry for a key. Undefined also when storage can't be read: then later saves merge. */
  async saved(episodeKey: string): Promise<ArchivePlaybackProgress | undefined> {
    if (!(await this.load())) {
      this.markUnread(episodeKey);
      return undefined;
    }
    return archivePlaybackProgressFor(this.map, episodeKey);
  }

  /** The longest length known for a key: its entry, or its stored one read late (0 when none). */
  knownDurationMs(episodeKey: string): number {
    const entry = archivePlaybackProgressFor(this.map, episodeKey);
    return Math.max(entry?.durationMs ?? 0, this.unread.get(episodeKey)?.durationMs ?? 0);
  }

  /** Saves an episode's progress, made in wallet `epoch`. */
  remember(episode: ProgressEpisode, epoch: number): void {
    const key = episode.guid;
    if (epoch !== this.deps.epoch() || this.deleted.has(key)) return;
    const entry = archiveProgressEntryFor(episode, archivePlaybackProgressFor(this.map, key), this.deps.now());
    if (!entry) return;
    if (!this.loaded) this.markUnread(key);
    const saved = this.unread.get(key);
    this.update(withArchiveProgressEntry(this.map, key, saved ? mergeUnreadArchiveProgress(saved, entry) : entry));
  }

  /**
   * The listener set this episode's state on purpose (Mark Played or Unplayed): save it as
   * is, for the rest of the session, whatever storage holds once it can be read.
   */
  confirm(episodeKey: string, epoch: number): void {
    if (epoch !== this.deps.epoch()) return;
    this.unread.delete(episodeKey);
    this.confirmed.add(episodeKey);
  }

  /** An item deleted from the Archive: its entry goes, and this session never saves it again. */
  forget(episodeKey: string, epoch: number): void {
    if (epoch !== this.deps.epoch()) return;
    this.deleted.add(episodeKey);
    this.unread.delete(episodeKey);
    const next = withoutArchivePlaybackProgress(this.map, [episodeKey]);
    // Before the stored map is read, the stored entry still has to go: write once it is.
    if (next === this.map && this.loaded) return;
    this.map = next;
    this.markDirty();
  }

  /**
   * The wallet of the recovery key now (`archiveWalletTag`), null while none is known.
   * Progress of another wallet, or untagged, is cleared at once.
   */
  setWallet(tag: string | null): void {
    this.wallet = tag;
    // Before the read, `adopt` compares the stored tag instead.
    if (this.loaded && tag !== null && this.mapWallet !== tag) void this.clear();
  }

  /**
   * The Archive of this wallet lists these keys now. One deleted this session was archived
   * again: its new copy saves progress again.
   */
  relist(episodeKeys: Iterable<string>): void {
    if (this.deleted.size === 0) return;
    for (const key of episodeKeys) this.deleted.delete(key);
  }

  /** Forgets every entry, stored ones too, and writes that at once. */
  clear(): Promise<void> {
    this.map = {};
    this.mapWallet = this.wallet;
    this.loaded = true;
    this.deleted.clear();
    this.unread.clear();
    this.confirmed.clear();
    this.dirty = true;
    this.failures = 0;
    this.cancelTimer();
    return this.flush();
  }

  /** Writes pending changes now; waits for a write already running. */
  async flush(): Promise<void> {
    this.cancelTimer();
    while (this.writing) await this.writing;
    if (!this.dirty) return;
    this.writing = this.write();
    try {
      await this.writing;
    } finally {
      this.writing = null;
    }
  }

  /** Opened before the stored map could be read: later saves merge with its stored entry. */
  private markUnread(episodeKey: string): void {
    if (this.unread.has(episodeKey) || this.confirmed.has(episodeKey)) return;
    this.unread.set(episodeKey, null);
  }

  private adopt(stored: StoredArchiveProgress): void {
    // Another wallet's map, or an untagged one, is none of this wallet's progress.
    const foreign = this.wallet !== null && stored.wallet !== this.wallet;
    const entries = foreign ? {} : stored.entries;
    this.mapWallet = this.wallet ?? stored.wallet;
    let merged = mergeArchivePlaybackProgress(entries, this.map);
    for (const key of this.unread.keys()) {
      const saved = archivePlaybackProgressFor(entries, key) ?? null;
      this.unread.set(key, saved);
      const current = archivePlaybackProgressFor(this.map, key);
      if (saved && current) merged = withArchiveProgressEntry(merged, key, mergeUnreadArchiveProgress(saved, current));
    }
    this.map = withoutArchivePlaybackProgress(merged, this.deleted);
    this.loaded = true;
    // Its entries go from storage too.
    if (foreign) this.markDirty();
    for (const key of this.unread.keys()) {
      const entry = archivePlaybackProgressFor(this.map, key);
      if (entry?.isPlayed) this.deps.onLatePlayed?.(key, entry);
    }
  }

  private update(next: ArchivePlaybackProgressMap): void {
    if (next === this.map) return;
    this.map = next;
    this.markDirty();
  }

  /** A new change: written soon in the foreground, at once in the background. */
  private markDirty(): void {
    this.dirty = true;
    this.failures = 0;
    if (this.timerIsRetry) this.cancelTimer();
    if (this.deps.isForeground()) this.schedule(ARCHIVE_PROGRESS_SAVE_DELAY_MS, false);
    else void this.flush();
  }

  private schedule(delayMs: number, isRetry: boolean): void {
    if (this.timer !== null) return;
    this.timerIsRetry = isRetry;
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      void this.flush();
    }, delayMs);
  }

  private cancelTimer(): void {
    if (this.timer === null) return;
    this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  private retryLater(): void {
    this.failures += 1;
    if (this.failures > ARCHIVE_PROGRESS_MAX_RETRIES) return;
    this.schedule(ARCHIVE_PROGRESS_SAVE_DELAY_MS * 2 ** this.failures, true);
  }

  private async write(): Promise<void> {
    if (!(await this.load())) return this.retryLater();
    this.dirty = false;
    try {
      await this.deps.save({ wallet: this.mapWallet, entries: this.map });
      this.failures = 0;
    } catch {
      this.dirty = true;
      this.retryLater();
    }
  }
}

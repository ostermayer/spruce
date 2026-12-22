/**
 * When Spruce polls `/ad-timestamps/lookup` for a job the server runs: 5 s, 10 s, then every
 * 20 s, for at most 10 minutes, and only while someone is about to hear the episode. One
 * poller per episode key. The clock, timers and the poll itself are injected, so Node tests
 * run the real schedule on a fake clock.
 */

/** The first waits: the first minutes' ads come about 45 s after the ask. */
export const AD_POLL_FIRST_DELAYS_MS: readonly number[] = [5_000, 10_000];
export const AD_POLL_STEADY_DELAY_MS = 20_000;
/** A job not done 10 minutes after it was seen pending is left to the next play or download. */
export const AD_POLL_WINDOW_MS = 10 * 60_000;
const MS_PER_SECOND = 1000;

/** The wait before the next poll: the schedule, or longer when the server asks for it. */
export function adPollDelayMs(pollsDone: number, retryAfterSec?: number): number {
  const scheduled = AD_POLL_FIRST_DELAYS_MS[pollsDone] ?? AD_POLL_STEADY_DELAY_MS;
  const asked = retryAfterSec && retryAfterSec > 0 ? Math.min(retryAfterSec * MS_PER_SECOND, AD_POLL_WINDOW_MS) : 0;
  return Math.max(scheduled, asked);
}

/** One episode as the audience rule reads the player, the downloads and the app state. */
export interface AdPollAudienceInput {
  episodeId: string;
  currentEpisodeId?: string | null;
  isPlaying: boolean;
  downloading: boolean;
  /** What Next would play after the current episode (never the queue's history). */
  nextEpisodeId?: string | null;
  appInBackground: boolean;
  smartSkipOn: boolean;
}

/**
 * Whether someone is about to hear the episode: it plays, it downloads, or it plays next. A
 * paused episode does not count; in the background only the episode that plays counts.
 */
export function isAdPollAudience(a: AdPollAudienceInput): boolean {
  if (!a.smartSkipOn) return false;
  const plays = a.currentEpisodeId === a.episodeId && a.isPlaying;
  if (a.appInBackground) return plays;
  return plays || a.downloading || a.nextEpisodeId === a.episodeId;
}

/** The player and library now, as the audience rule reads them for a set of episodes. */
export interface AdPollView {
  currentEpisodeId?: string | null;
  isPlaying: boolean;
  /** What Next would play; a thunk is evaluated lazily at most once, only when needed. */
  nextEpisodeId?: string | null | (() => string | null | undefined);
  appInBackground: boolean;
  /**
   * The episode as it is now: whether it may be asked for at all (Smart Skip on, public,
   * subscribed: `planAdTimesAsk`) and whether it downloads. Null when it is gone.
   */
  episode(episodeId: string): { eligible: boolean; downloading: boolean } | null;
}

/** Whether someone is about to hear one of these episodes now, each read as it is now. */
export function anyAdPollAudience(episodeIds: ReadonlySet<string>, view: AdPollView): boolean {
  if (episodeIds.size === 0) return false;
  let nextResolved = false;
  let cachedNextId: string | null | undefined = null;
  const resolveNextId = (): string | null | undefined => {
    if (!nextResolved) {
      nextResolved = true;
      cachedNextId =
        typeof view.nextEpisodeId === 'function' ? view.nextEpisodeId() : view.nextEpisodeId;
    }
    return cachedNextId;
  };

  for (const episodeId of episodeIds) {
    const episode = view.episode(episodeId);
    if (!episode || !episode.eligible) continue;
    const plays = view.currentEpisodeId === episodeId && view.isPlaying;
    if (view.appInBackground) {
      if (plays) return true;
      continue;
    }
    if (plays || episode.downloading) return true;
    const heard = isAdPollAudience({
      episodeId,
      currentEpisodeId: view.currentEpisodeId,
      isPlaying: view.isPlaying,
      downloading: episode.downloading,
      nextEpisodeId: resolveNextId(),
      appInBackground: view.appInBackground,
      smartSkipOn: episode.eligible,
    });
    if (heard) return true;
  }
  return false;
}

/** The player store's parts the audience depends on. */
export interface AdAudienceSnapshot {
  currentEpisodeId: string | null;
  isPlaying: boolean;
  queueEpisodeIds: readonly string[];
  episodes: readonly unknown[];
  podcasts: readonly unknown[];
  settings: unknown;
  playlists: readonly unknown[];
}

/** Direct Zustand store slice shape for zero-allocation `adAudienceChanged` comparisons. */
export interface AdAudienceStoreSlice {
  playback: {
    currentEpisodeId: string | null;
    isPlaying: boolean;
    queueEpisodeIds: readonly string[];
  };
  episodes: readonly unknown[];
  podcasts: readonly unknown[];
  settings: unknown;
  playlists: readonly unknown[];
}

/**
 * Whether a store change can move the audience: what plays, play or pause, the queue (Play
 * Next, edits), a download, Smart Skip or a show's privacy. The store replaces what changed.
 */
export function adAudienceChanged(
  prev: AdAudienceSnapshot | AdAudienceStoreSlice,
  next: AdAudienceSnapshot | AdAudienceStoreSlice
): boolean {
  const prevCur = 'playback' in prev ? prev.playback.currentEpisodeId : prev.currentEpisodeId;
  const nextCur = 'playback' in next ? next.playback.currentEpisodeId : next.currentEpisodeId;
  if (prevCur !== nextCur) return true;
  const prevPlaying = 'playback' in prev ? prev.playback.isPlaying : prev.isPlaying;
  const nextPlaying = 'playback' in next ? next.playback.isPlaying : next.isPlaying;
  if (prevPlaying !== nextPlaying) return true;
  const prevQueue = 'playback' in prev ? prev.playback.queueEpisodeIds : prev.queueEpisodeIds;
  const nextQueue = 'playback' in next ? next.playback.queueEpisodeIds : next.queueEpisodeIds;
  if (prevQueue !== nextQueue) return true;
  return (
    prev.episodes !== next.episodes ||
    prev.podcasts !== next.podcasts ||
    prev.settings !== next.settings ||
    prev.playlists !== next.playlists
  );
}

/**
 * What one poll found. A final, an unavailable job or a job gone (a restart lost it) ends the
 * poller; the rest poll again, no sooner than the server's wait. `apply` puts its ad times in
 * the store, only if the poll still stands.
 */
export interface AdPollOutcome {
  result:
    | { kind: 'final' }
    | { kind: 'unavailable' }
    | { kind: 'gone' }
    | { kind: 'partial' | 'none' | 'error'; retryAfterSec?: number };
  apply?: () => void;
}

export interface AdPollerDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  poll(episodeKey: string): Promise<AdPollOutcome>;
  isAudience(episodeIds: ReadonlySet<string>): boolean;
}

interface PollEntry {
  episodeIds: Set<string>;
  sinceMs: number;
  pollsDone: number;
  dueAtMs: number;
  timer: unknown;
  inFlight: boolean;
}

export class AdTimesPollers {
  private readonly entries = new Map<string, PollEntry>();

  constructor(private readonly deps: AdPollerDeps) {}

  isPolling(episodeKey: string): boolean {
    return this.entries.has(episodeKey);
  }

  hasActive(): boolean {
    return this.entries.size > 0;
  }

  /**
   * Polls a job seen pending since `sinceMs`, while someone is about to hear it. A second
   * start for the same key only adds the episode. False when it does not poll.
   */
  start(episodeKey: string, episodeId: string, sinceMs: number, retryAfterSec?: number): boolean {
    const running = this.entries.get(episodeKey);
    if (running) {
      running.episodeIds.add(episodeId);
      return true;
    }
    const episodeIds = new Set([episodeId]);
    if (this.deps.now() - sinceMs >= AD_POLL_WINDOW_MS || !this.deps.isAudience(episodeIds)) return false;
    const entry: PollEntry = { episodeIds, sinceMs, pollsDone: 0, dueAtMs: 0, timer: null, inFlight: false };
    this.entries.set(episodeKey, entry);
    this.schedule(episodeKey, entry, adPollDelayMs(0, retryAfterSec));
    return true;
  }

  /** Ends a poller; an answer still on its way is dropped. */
  stop(episodeKey: string): void {
    const entry = this.entries.get(episodeKey);
    if (!entry) return;
    if (entry.timer !== null) this.deps.clearTimer(entry.timer);
    this.entries.delete(episodeKey);
  }

  stopAll(): void {
    for (const key of [...this.entries.keys()]) this.stop(key);
  }

  /** Stops every poller nobody is about to hear now (the app went to the background). */
  stopUnheard(): void {
    for (const [key, entry] of [...this.entries]) {
      if (!this.deps.isAudience(entry.episodeIds)) this.stop(key);
    }
  }

  /** Runs the polls that are due. Android runs no JS timers in the background; status ticks still come. */
  pump(): void {
    const now = this.deps.now();
    for (const [key, entry] of [...this.entries]) {
      if (now >= entry.dueAtMs) void this.fire(key);
    }
  }

  private schedule(episodeKey: string, entry: PollEntry, delayMs: number): void {
    if (entry.timer !== null) this.deps.clearTimer(entry.timer);
    entry.dueAtMs = this.deps.now() + delayMs;
    entry.timer = this.deps.setTimer(() => {
      entry.timer = null;
      void this.fire(episodeKey);
    }, delayMs);
  }

  private async fire(episodeKey: string): Promise<void> {
    const entry = this.entries.get(episodeKey);
    if (!entry || entry.inFlight) return;
    if (this.deps.now() - entry.sinceMs >= AD_POLL_WINDOW_MS || !this.deps.isAudience(entry.episodeIds)) {
      this.stop(episodeKey);
      return;
    }
    entry.inFlight = true;
    if (entry.timer !== null) this.deps.clearTimer(entry.timer);
    entry.timer = null;
    let outcome: AdPollOutcome;
    try {
      outcome = await this.deps.poll(episodeKey);
    } catch {
      outcome = { result: { kind: 'error' } };
    }
    if (this.entries.get(episodeKey) !== entry) return;
    entry.inFlight = false;
    entry.pollsDone += 1;
    outcome.apply?.();
    const { result } = outcome;
    if (result.kind === 'final' || result.kind === 'unavailable' || result.kind === 'gone') {
      this.stop(episodeKey);
      return;
    }
    this.schedule(episodeKey, entry, adPollDelayMs(entry.pollsDone, result.retryAfterSec));
  }
}

/**
 * Free ad times for every public episode: ask the server as a download starts, or as an
 * episode plays with none, then poll its job while someone is about to hear the episode, and
 * hand each partial and final answer to the store at once. The rules live in `adTimesAsk.ts`,
 * `adTimesPolling.ts` and `adTimesMaps.ts`; the network, the store, the library and the clock
 * are injected (`notesService.ts` binds the real ones), so Node tests run it whole.
 */

import {
  AD_ASK_ERROR_RETRY_MS,
  AD_ASK_MAX_COME_BACKS,
  AD_ASK_MAX_PER_EPISODE,
  AdAskRecord,
  AdTimesAskInput,
  isPendingJob,
  mayAskForAdTimes,
  comeBackWaitMs,
  planAdTimesAsk,
  recordForAdTimesAnswer,
  recordForAdTimesError,
  unavailableUntilMs,
} from './adTimesAsk';
import { AdTimesUpdate, classifyLookup, LookupReading, requestUpdate } from './adTimesMaps';
import { AdPollOutcome, AdTimesPollers } from './adTimesPolling';
import { AdTimeRetries } from './adTimeRetries';
import { PersistedAdAskHold, persistedHoldForError, persistedHoldForReason } from './adAskHolds';
import {
  AdTimesRequestAnswer,
  AdTimesRequestPayload,
  AdTimestampsLookupResult,
  AdTimesUnavailableReason,
  NotesApiError,
} from './notesModel';

const MS_PER_SECOND = 1000;

/** An episode of the library as it is now, as the ask rule reads it. */
export interface AdTimesEpisode extends AdTimesAskInput {
  episodeId: string;
  /** It has its downloaded file: an exact match for that file then covers it. */
  hasLocalFile?: boolean;
}

export interface AdTimesServiceDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  request(payload: AdTimesRequestPayload): Promise<AdTimesRequestAnswer>;
  /** The free lookup of the episode's job, by its key alone. */
  lookup(episodeKey: string): Promise<{ result: AdTimestampsLookupResult }>;
  /** The episode as the library holds it now (settings, privacy, subscription); null when gone. */
  resolve(episodeId: string): AdTimesEpisode | null;
  /** Final ad times for the episode, as it is now, are already on the device. */
  holdsFinal(episodeKey: string, episode: AdTimesEpisode): boolean;
  /** Puts ad times in the store: a final is saved, a partial stays in memory. */
  apply(update: AdTimesUpdate): void;
  /** Someone is about to hear one of these episodes now (`anyAdPollAudience`). */
  isAudience(episodeIds: ReadonlySet<string>): boolean;
  /** Optional persistence hook for terminal/timed holds (`too_long`, `failed`, `unverified`, `PUBLIC_FEED_REQUIRED`). */
  onPersistHold?(hold: PersistedAdAskHold): void;
  /** Optional persistence cleanup when an episode later settles with a final answer. */
  onClearHold?(episodeKey: string): void;
}

export interface AdTimesService {
  /** Asks for an episode's ads once, or polls the job an earlier ask started. */
  ask(episode: AdTimesEpisode): Promise<void>;
  /** A lookup elsewhere said the episode's job runs: poll it while it matters, no sooner than its wait. */
  watch(episodeKey: string, episodeId: string, retryAfterSec?: number): void;
  /** A lookup elsewhere said no job will run now: no ask until the reason's time. */
  hold(episodeKey: string, reason: AdTimesUnavailableReason, retryAfterSec?: number): void;
  /** Hydrates persisted terminal/timed holds loaded at startup (never overwrites a live record). */
  hydrateHolds(holds: readonly PersistedAdAskHold[]): void;
  /**
   * The episode final's anchors for a download a sampled-hash exact match answered: one lookup a
   * session, so the download is aligned all the same (final check, Carbon F2).
   */
  fetchAnchorsOnce(episodeKey: string): void;
  /** Whether the server runs a job for the episode, as far as this device knows. */
  isPending(episodeKey: string): boolean;
  /** Whether a transient failure deferred an ask for this episode ("ask again later"). */
  isRetrying(episodeKey: string): boolean;
  isPolling(episodeKey: string): boolean;
  /** Runs due polls and retries: status ticks call it where JS timers sleep. */
  pump(): void;
  stopUnheard(): void;
  /** Polls again every pending job that matters now, and looks once at one whose window passed. */
  resume(): void;
  /** The audience changed (play, pause, the queue, a download, a setting): stop and start polls. */
  refresh(): void;
  stopAll(): void;
}

/** What one poll means for its poller. A job gone (a restart lost it) stops it, as a final does. */
function pollResult(reading: LookupReading): AdPollOutcome['result'] {
  if (reading.job === 'final' || reading.job === 'unavailable') return { kind: reading.job };
  if (reading.job === 'none') return { kind: 'gone' };
  return { kind: reading.update ? 'partial' : 'none', retryAfterSec: reading.retryAfterSec };
}

export function createAdTimesService(deps: AdTimesServiceDeps): AdTimesService {
  const records = new Map<string, AdAskRecord>();
  /** The episodes that asked for each key: polls and retries read them as they are now. */
  const askers = new Map<string, Set<string>>();
  const lastAskAt = new Map<string, number>();
  /** Asks per key this session that count against `AD_ASK_MAX_PER_EPISODE`. */
  const asksCounted = new Map<string, number>();
  /** Rate-limit and busy answers per key this session (`AD_ASK_MAX_COME_BACKS`). */
  const comeBacks = new Map<string, number>();
  /** The earliest next lookup the server allows, kept across a pause of polling. */
  const notBeforeMs = new Map<string, number>();
  /** Keys looked at once after their poll window passed (a resume does it once). */
  const rechecked = new Set<string>();
  /** Keys whose anchors were fetched this session for an exact match (`fetchAnchorsOnce`). */
  const anchorsFetched = new Set<string>();
  /** Until-timestamp of the most recent transient failure per key ("ask again later"). */
  const transientRetryUntilMs = new Map<string, number>();
  let holdAllUntilMs = 0;

  const waitFor = (episodeKey: string, retryAfterSec?: number): number | undefined => {
    const left = ((notBeforeMs.get(episodeKey) ?? 0) - deps.now()) / MS_PER_SECOND;
    const wait = Math.max(retryAfterSec ?? 0, left);
    return wait > 0 ? wait : undefined;
  };

  const noteWait = (episodeKey: string, retryAfterSec?: number) => {
    if (retryAfterSec && retryAfterSec > 0) notBeforeMs.set(episodeKey, deps.now() + retryAfterSec * MS_PER_SECOND);
  };

  const holdRecord = (episodeKey: string, reason: AdTimesUnavailableReason, retryAfterSec?: number) => {
    const now = deps.now();
    transientRetryUntilMs.delete(episodeKey);
    retries.cancel(episodeKey);
    const untilMs = unavailableUntilMs(reason, now, retryAfterSec);
    records.set(episodeKey, { kind: 'held', untilMs });
    const persisted = persistedHoldForReason(episodeKey, reason, untilMs, now);
    if (persisted) deps.onPersistHold?.(persisted);
  };

  const pollOnce = async (episodeKey: string): Promise<AdPollOutcome> => {
    let reading: LookupReading;
    try {
      reading = classifyLookup(episodeKey, (await deps.lookup(episodeKey)).result);
    } catch (err) {
      return { result: { kind: 'error', retryAfterSec: err instanceof NotesApiError ? err.retryAfterSec : undefined } };
    }
    return { result: pollResult(reading), apply: () => takeReading(episodeKey, reading) };
  };

  /** A poll's answer: its ads at once, then what the job's status means for the next ask. */
  const takeReading = (episodeKey: string, reading: LookupReading) => {
    if (reading.update) deps.apply(reading.update);
    noteWait(episodeKey, reading.retryAfterSec);
    if (reading.job === 'final') {
      transientRetryUntilMs.delete(episodeKey);
      retries.cancel(episodeKey);
      records.set(episodeKey, { kind: 'ready' });
      deps.onClearHold?.(episodeKey);
    }
    if (reading.job === 'unavailable') holdRecord(episodeKey, reading.reason ?? 'unknown', reading.retryAfterSec);
    if (reading.job === 'none') {
      // The job is gone: free to ask again, a minute after the last ask at most.
      records.delete(episodeKey);
      retries.schedule(episodeKey, Math.max(deps.now(), (lastAskAt.get(episodeKey) ?? 0) + AD_ASK_ERROR_RETRY_MS));
    }
  };

  const pollers = new AdTimesPollers({
    now: deps.now,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    isAudience: deps.isAudience,
    poll: pollOnce,
  });

  const remember = (episodeKey: string, episodeId: string) => {
    const ids = askers.get(episodeKey) ?? new Set<string>();
    ids.add(episodeId);
    askers.set(episodeKey, ids);
  };

  const pollPending = (episodeKey: string, episodeId: string, retryAfterSec?: number) => {
    const record = records.get(episodeKey);
    if (isPendingJob(record, deps.now())) pollers.start(episodeKey, episodeId, record.sinceMs, waitFor(episodeKey, retryAfterSec));
  };

  /** One lookup for a job whose poll window passed while nobody heard it; a running job is polled again. */
  const recheck = async (episodeKey: string, episodeId: string) => {
    rechecked.add(episodeKey);
    const outcome = await pollOnce(episodeKey);
    // No answer: a later resume may look again.
    if (outcome.result.kind === 'error') rechecked.delete(episodeKey);
    outcome.apply?.();
    if (outcome.result.kind !== 'partial' && outcome.result.kind !== 'none') return;
    records.set(episodeKey, { kind: 'pending', sinceMs: deps.now() });
    rechecked.delete(episodeKey);
    pollPending(episodeKey, episodeId);
  };

  const resumeKey = (episodeKey: string, ids: ReadonlySet<string>) => {
    const record = records.get(episodeKey);
    if (record?.kind !== 'pending') return;
    if (!isPendingJob(record, deps.now())) {
      if (!rechecked.has(episodeKey) && deps.isAudience(ids)) void recheck(episodeKey, [...ids][0]);
      return;
    }
    for (const id of ids) pollPending(episodeKey, id);
  };

  const takeAnswer = (episodeKey: string, episodeId: string, answer: AdTimesRequestAnswer) => {
    transientRetryUntilMs.delete(episodeKey);
    retries.cancel(episodeKey);
    if (answer.status === 'unavailable') {
      holdRecord(episodeKey, answer.reason, answer.retryAfterSec);
      rechecked.delete(episodeKey);
      return;
    }
    records.set(episodeKey, recordForAdTimesAnswer(answer, deps.now()));
    rechecked.delete(episodeKey);
    const update = requestUpdate(episodeKey, answer);
    if (update) deps.apply(update);
    if (answer.status === 'pending') {
      noteWait(episodeKey, answer.retryAfterSec);
      pollPending(episodeKey, episodeId);
    }
    // A final that came between the lookup and this ask has anchors the ask's answer leaves out:
    // one lookup brings them, for a download's alignment (review round 2, Astra F14).
    if (answer.status === 'ready') {
      deps.onClearHold?.(episodeKey);
      fetchAnchorsOnce(episodeKey);
    }
  };

  /** The episode final's anchors / full-track descriptor, from one lookup; nothing else is taken. False when it failed. */
  const fetchAnchors = async (episodeKey: string): Promise<boolean> => {
    try {
      const reading = classifyLookup(episodeKey, (await deps.lookup(episodeKey)).result);
      if (reading.job === 'final' && (reading.update?.daiAnchors || reading.update?.daiTrack)) {
        deps.apply(reading.update);
      }
      return true;
    } catch {
      // The download keeps the 1.0.3 rule until its next lookup.
      return false;
    }
  };

  const fetchAnchorsOnce = (episodeKey: string) => {
    if (anchorsFetched.has(episodeKey)) return;
    anchorsFetched.add(episodeKey);
    void fetchAnchors(episodeKey).then((fetched) => {
      // A failed lookup is asked again at the next play.
      if (!fetched) anchorsFetched.delete(episodeKey);
    });
  };

  /**
   * The server only said when to come back: that ask does not count, and it is asked again
   * after a wait twice as long each time, a few times per episode. Past them it counts as an ask.
   */
  const comeBackLater = (episodeKey: string, serverWaitMs: number) => {
    const n = (comeBacks.get(episodeKey) ?? 0) + 1;
    comeBacks.set(episodeKey, n);
    if (n > AD_ASK_MAX_COME_BACKS) {
      transientRetryUntilMs.set(episodeKey, deps.now() + Math.max(serverWaitMs, AD_ASK_ERROR_RETRY_MS));
      return;
    }
    asksCounted.set(episodeKey, (asksCounted.get(episodeKey) ?? 1) - 1);
    const retryAt = deps.now() + comeBackWaitMs(serverWaitMs, n);
    transientRetryUntilMs.set(episodeKey, retryAt);
    retries.schedule(episodeKey, retryAt);
  };

  const takeError = (episodeKey: string, err: unknown) => {
    const now = deps.now();
    const failure = recordForAdTimesError(err, now);
    if (failure.record) records.set(episodeKey, failure.record);
    else records.delete(episodeKey);
    const persisted = persistedHoldForError(episodeKey, err, now);
    if (persisted) deps.onPersistHold?.(persisted);
    if (failure.holdAllUntilMs) holdAllUntilMs = Math.max(holdAllUntilMs, failure.holdAllUntilMs);
    if (failure.comeBackLater) comeBackLater(episodeKey, (failure.retryAtMs ?? now) - now);
    else if (failure.retryAtMs !== undefined) {
      transientRetryUntilMs.set(episodeKey, failure.retryAtMs);
      retries.schedule(episodeKey, failure.retryAtMs);
    } else {
      transientRetryUntilMs.delete(episodeKey);
      retries.cancel(episodeKey);
    }
  };

  const ask = async (episode: AdTimesEpisode): Promise<void> => {
    const plan = planAdTimesAsk(episode);
    if (!plan.ask || deps.holdsFinal(plan.episodeKey, episode)) return;
    const { episodeKey } = plan;
    remember(episodeKey, episode.episodeId);
    const record = records.get(episodeKey);
    if (isPendingJob(record, deps.now())) {
      pollPending(episodeKey, episode.episodeId);
      return;
    }
    if (!mayAskForAdTimes(record, deps.now())) return;
    // A rate limit holds new asks only: this one waits for the server's time, then goes.
    if (deps.now() < holdAllUntilMs) return retries.schedule(episodeKey, holdAllUntilMs);
    const counted = asksCounted.get(episodeKey) ?? 0;
    if (counted >= AD_ASK_MAX_PER_EPISODE) return;
    asksCounted.set(episodeKey, counted + 1);
    records.set(episodeKey, { kind: 'asking' });
    lastAskAt.set(episodeKey, deps.now());
    try {
      takeAnswer(episodeKey, episode.episodeId, await deps.request(plan.payload));
    } catch (err) {
      takeError(episodeKey, err);
    }
  };

  /** A retry reads the episode as it is now: gone, it is dropped; `ask` drops one that may no longer ask. */
  const retry = async (episodeKey: string): Promise<void> => {
    for (const id of askers.get(episodeKey) ?? []) {
      const episode = deps.resolve(id);
      if (episode) return ask(episode);
    }
  };

  const retries = new AdTimeRetries({
    now: deps.now,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    run: retry,
    // Unprompted asks go only while someone is about to hear the episode, as polls do.
    isHeard: (episodeKey) => deps.isAudience(askers.get(episodeKey) ?? new Set()),
  });

  const resume = () => {
    for (const [episodeKey, ids] of askers) resumeKey(episodeKey, ids);
    retries.wake();
  };

  return {
    ask,
    fetchAnchorsOnce,

    watch(episodeKey, episodeId, retryAfterSec) {
      remember(episodeKey, episodeId);
      noteWait(episodeKey, retryAfterSec);
      if (!isPendingJob(records.get(episodeKey), deps.now())) {
        records.set(episodeKey, { kind: 'pending', sinceMs: deps.now() });
        rechecked.delete(episodeKey);
      }
      pollPending(episodeKey, episodeId);
    },

    hold: holdRecord,

    hydrateHolds: (holds) => {
      const now = deps.now();
      for (const hold of holds) {
        if (!Number.isFinite(hold.untilMs) || hold.untilMs <= now) continue;
        if (!records.has(hold.episodeKey)) {
          records.set(hold.episodeKey, { kind: 'held', untilMs: hold.untilMs });
        }
      }
    },

    isPending: (episodeKey) => {
      const record = records.get(episodeKey);
      return record?.kind === 'asking' || isPendingJob(record, deps.now());
    },
    isRetrying: (episodeKey) =>
      retries.isScheduled(episodeKey) || deps.now() < (transientRetryUntilMs.get(episodeKey) ?? 0),
    isPolling: (episodeKey) => pollers.isPolling(episodeKey),
    pump: () => {
      pollers.pump();
      retries.pump();
    },
    stopUnheard: () => {
      pollers.stopUnheard();
      retries.parkUnheard();
    },
    resume,
    refresh: () => {
      pollers.stopUnheard();
      retries.parkUnheard();
      resume();
    },
    stopAll: () => {
      pollers.stopAll();
      retries.clear();
      transientRetryUntilMs.clear();
    },
  };
}

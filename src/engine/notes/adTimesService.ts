/**
 * Free ad times for every public episode: ask the server as a download is queued or starts, or
 * as an episode plays with none, then poll its job while someone is about to hear the episode,
 * and hand each partial and final answer to the store at once. The rules live in
 * `adTimesAsk.ts`, `adTimesPolling.ts` and `adTimesMaps.ts`; the network, the store and the
 * clock are injected (`notesService.ts` binds the real ones), so Node tests run it whole.
 */

import {
  AD_ASK_ERROR_RETRY_MS,
  AD_ASK_MAX_RETRIES,
  AdAskRecord,
  AdTimesAskInput,
  isPendingJob,
  mayAskForAdTimes,
  planAdTimesAsk,
  recordForAdTimesAnswer,
  recordForAdTimesError,
  unavailableUntilMs,
} from './adTimesAsk';
import { AdTimesUpdate, classifyLookup, LookupReading, requestUpdate } from './adTimesMaps';
import { AdPollOutcome, AdTimesPollers } from './adTimesPolling';
import { AdTimeRetries } from './adTimeRetries';
import {
  AdTimesRequestAnswer,
  AdTimesRequestPayload,
  AdTimestampsLookupResult,
  AdTimesUnavailableReason,
  NotesApiError,
} from './notesModel';

/** An episode of the library, as the ask rule reads it. */
export interface AdTimesEpisode extends AdTimesAskInput {
  episodeId: string;
}

export interface AdTimesServiceDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  request(payload: AdTimesRequestPayload): Promise<AdTimesRequestAnswer>;
  /** The free lookup of the episode's job, by its key alone. */
  lookup(episodeKey: string): Promise<{ result: AdTimestampsLookupResult }>;
  /** Final ad times for the episode are already on the device. */
  holdsFinal(episodeKey: string): boolean;
  /** Puts ad times in the store: a final is saved, a partial stays in memory. */
  apply(update: AdTimesUpdate): void;
  /** Someone is about to hear one of these episodes now (`isAdPollAudience`). */
  isAudience(episodeIds: ReadonlySet<string>): boolean;
}

export interface AdTimesService {
  /** Asks for an episode's ads once, or polls the job an earlier ask started. */
  ask(episode: AdTimesEpisode): Promise<void>;
  /** A lookup elsewhere said the episode's job runs: poll it while it matters. */
  watch(episodeKey: string, episodeId: string): void;
  /** A lookup elsewhere said no job will run now: no ask until the reason's time. */
  hold(episodeKey: string, reason: AdTimesUnavailableReason, retryAfterSec?: number): void;
  /** Whether the server runs a job for the episode, as far as this device knows. */
  isPending(episodeKey: string): boolean;
  isPolling(episodeKey: string): boolean;
  pump(): void;
  stopUnheard(): void;
  /** Polls again every job that is still pending and matters now (playback started, the app is back). */
  resume(): void;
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
  /** The episodes that asked for each key (a resume polls for them) and the last of them (a retry asks it). */
  const askers = new Map<string, Set<string>>();
  const lastEpisode = new Map<string, AdTimesEpisode>();
  const lastAskAt = new Map<string, number>();
  /** Unprompted asks in a row after a failure in transit or a vanished job. */
  const retriesInARow = new Map<string, number>();
  let holdAllUntilMs = 0;

  const holdRecord = (episodeKey: string, reason: AdTimesUnavailableReason, retryAfterSec?: number) => {
    records.set(episodeKey, { kind: 'held', untilMs: unavailableUntilMs(reason, deps.now(), retryAfterSec) });
  };

  /** A retry of the server's wait (a rate limit) is free; one after a failure counts. */
  const retryAt = (episodeKey: string, atMs: number, counted: boolean) => {
    if (counted) {
      const done = retriesInARow.get(episodeKey) ?? 0;
      if (done >= AD_ASK_MAX_RETRIES) return;
      retriesInARow.set(episodeKey, done + 1);
    }
    retries.schedule(episodeKey, atMs);
  };

  const pollOnce = async (episodeKey: string): Promise<AdPollOutcome> => {
    let reading: LookupReading;
    try {
      reading = classifyLookup(episodeKey, (await deps.lookup(episodeKey)).result);
    } catch (err) {
      return { result: { kind: 'error', retryAfterSec: err instanceof NotesApiError ? err.retryAfterSec : undefined } };
    }
    const result = pollResult(reading);
    return { result, apply: () => takeReading(episodeKey, reading) };
  };

  /** A poll's answer: its ads at once, then what the job's status means for the next ask. */
  const takeReading = (episodeKey: string, reading: LookupReading) => {
    if (reading.update) deps.apply(reading.update);
    if (reading.job === 'final') records.set(episodeKey, { kind: 'ready' });
    if (reading.job === 'unavailable') holdRecord(episodeKey, reading.reason ?? 'unknown', reading.retryAfterSec);
    if (reading.job === 'none') {
      // The job is gone: free to ask again, once a minute after the last ask at most.
      records.delete(episodeKey);
      retryAt(episodeKey, Math.max(deps.now(), (lastAskAt.get(episodeKey) ?? 0) + AD_ASK_ERROR_RETRY_MS), true);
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
    if (isPendingJob(record, deps.now())) pollers.start(episodeKey, episodeId, record.sinceMs, retryAfterSec);
  };

  const takeAnswer = (episodeKey: string, episodeId: string, answer: AdTimesRequestAnswer) => {
    retriesInARow.delete(episodeKey);
    records.set(episodeKey, recordForAdTimesAnswer(answer, deps.now()));
    const update = requestUpdate(episodeKey, answer);
    if (update) deps.apply(update);
    if (answer.status === 'pending') pollPending(episodeKey, episodeId, answer.retryAfterSec);
  };

  const takeError = (episodeKey: string, err: unknown) => {
    const failure = recordForAdTimesError(err, deps.now());
    if (failure.record) records.set(episodeKey, failure.record);
    else records.delete(episodeKey);
    if (failure.holdAllUntilMs) holdAllUntilMs = Math.max(holdAllUntilMs, failure.holdAllUntilMs);
    if (failure.retryAtMs !== undefined) retryAt(episodeKey, failure.retryAtMs, !failure.holdAllUntilMs);
  };

  const ask = async (episode: AdTimesEpisode): Promise<void> => {
    const plan = planAdTimesAsk(episode);
    if (!plan.ask || deps.holdsFinal(plan.episodeKey)) return;
    const { episodeKey } = plan;
    remember(episodeKey, episode.episodeId);
    lastEpisode.set(episodeKey, episode);
    const record = records.get(episodeKey);
    if (isPendingJob(record, deps.now())) {
      pollers.start(episodeKey, episode.episodeId, record.sinceMs);
      return;
    }
    if (!mayAskForAdTimes(record, deps.now())) return;
    // A rate limit holds new asks only: this one waits for the server's time, then goes.
    if (deps.now() < holdAllUntilMs) return retryAt(episodeKey, holdAllUntilMs, false);
    records.set(episodeKey, { kind: 'asking' });
    lastAskAt.set(episodeKey, deps.now());
    try {
      takeAnswer(episodeKey, episode.episodeId, await deps.request(plan.payload));
    } catch (err) {
      takeError(episodeKey, err);
    }
  };

  const retries = new AdTimeRetries({
    now: deps.now,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    run: async (episodeKey) => {
      const episode = lastEpisode.get(episodeKey);
      if (episode) await ask(episode);
    },
  });

  return {
    ask,

    watch(episodeKey, episodeId) {
      remember(episodeKey, episodeId);
      if (!isPendingJob(records.get(episodeKey), deps.now())) {
        records.set(episodeKey, { kind: 'pending', sinceMs: deps.now() });
      }
      pollPending(episodeKey, episodeId);
    },

    hold: holdRecord,

    isPending: (episodeKey) => {
      const record = records.get(episodeKey);
      return record?.kind === 'asking' || isPendingJob(record, deps.now());
    },
    isPolling: (episodeKey) => pollers.isPolling(episodeKey),
    pump: () => pollers.pump(),
    stopUnheard: () => pollers.stopUnheard(),

    resume() {
      for (const [episodeKey, ids] of askers) {
        for (const id of ids) pollPending(episodeKey, id);
      }
    },

    stopAll: () => pollers.stopAll(),
  };
}

/**
 * Free ad times for every public episode: ask the server as a download is queued or starts, or
 * as an episode plays with none, then poll its job while someone is about to hear the episode,
 * and hand each partial and final answer to the store at once. The rules live in
 * `adTimesAsk.ts`, `adTimesPolling.ts` and `adTimesMaps.ts`; the network, the store and the
 * clock are injected (`notesService.ts` binds the real ones), so Node tests run it whole.
 */

import {
  AdAskRecord,
  AdTimesAskInput,
  isPendingJob,
  mayAskForAdTimes,
  planAdTimesAsk,
  recordForAdTimesAnswer,
  recordForAdTimesError,
} from './adTimesAsk';
import { AdTimesUpdate, lookupUpdate, requestUpdate } from './adTimesMaps';
import { AdPollOutcome, AdTimesPollers } from './adTimesPolling';
import { AdTimesRequestAnswer, AdTimesRequestPayload, AdTimestampsLookupResult, NotesApiError } from './notesModel';

/** An episode of the library, as the ask rule reads it. */
export interface AdTimesEpisode extends AdTimesAskInput {
  episodeId: string;
}

export interface AdTimesServiceDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  request(payload: AdTimesRequestPayload): Promise<AdTimesRequestAnswer>;
  /** The free lookup; `audioHash` is the file hash it sent, if any. */
  lookup(episodeKey: string): Promise<{ result: AdTimestampsLookupResult; audioHash?: string }>;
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
  /** Polls a job a lookup elsewhere found running (a partial answer). */
  watch(episodeKey: string, episodeId: string): void;
  /** Whether the server runs a job for the episode, as far as this device knows. */
  isPending(episodeKey: string): boolean;
  isPolling(episodeKey: string): boolean;
  pump(): void;
  stopUnheard(): void;
  /** Polls again, in the foreground, every job that is still pending and matters now. */
  resume(): void;
  stopAll(): void;
}

/** What one lookup means for its poller, and the ad times it brings. */
function pollOutcome(update: AdTimesUpdate | null, result: AdTimestampsLookupResult): AdPollOutcome['result'] {
  if (update) return { kind: update.partial ? 'partial' : 'final' };
  return { kind: result.unavailable ? 'unavailable' : 'none' };
}

export function createAdTimesService(deps: AdTimesServiceDeps): AdTimesService {
  const records = new Map<string, AdAskRecord>();
  /** The episodes that asked for each key: a resume polls for them. */
  const askers = new Map<string, Set<string>>();
  let holdAllUntilMs = 0;

  const pollOnce = async (episodeKey: string): Promise<AdPollOutcome> => {
    try {
      const { result, audioHash } = await deps.lookup(episodeKey);
      const update = lookupUpdate(episodeKey, result, audioHash);
      const outcome = pollOutcome(update, result);
      return {
        result: outcome,
        apply: () => {
          if (update) deps.apply(update);
          if (outcome.kind === 'final') records.set(episodeKey, { kind: 'ready' });
          if (outcome.kind === 'unavailable') records.set(episodeKey, recordForAdTimesAnswer({ status: 'unavailable', reason: 'failed' }, deps.now()));
        },
      };
    } catch (err) {
      return { result: { kind: 'error', retryAfterSec: err instanceof NotesApiError ? err.retryAfterSec : undefined } };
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
    records.set(episodeKey, recordForAdTimesAnswer(answer, deps.now()));
    const update = requestUpdate(episodeKey, answer);
    if (update) deps.apply(update);
    if (answer.status === 'pending') pollPending(episodeKey, episodeId, answer.retryAfterSec);
  };

  const takeError = (episodeKey: string, err: unknown) => {
    const failure = recordForAdTimesError(err, deps.now());
    records.set(episodeKey, failure.record);
    if (failure.holdAllUntilMs) holdAllUntilMs = Math.max(holdAllUntilMs, failure.holdAllUntilMs);
  };

  return {
    async ask(episode) {
      const plan = planAdTimesAsk(episode);
      if (!plan.ask || deps.holdsFinal(plan.episodeKey)) return;
      const { episodeKey } = plan;
      remember(episodeKey, episode.episodeId);
      const record = records.get(episodeKey);
      if (isPendingJob(record, deps.now())) {
        pollers.start(episodeKey, episode.episodeId, record.sinceMs);
        return;
      }
      if (!mayAskForAdTimes(record, deps.now()) || deps.now() < holdAllUntilMs) return;
      records.set(episodeKey, { kind: 'asking' });
      try {
        takeAnswer(episodeKey, episode.episodeId, await deps.request(plan.payload));
      } catch (err) {
        takeError(episodeKey, err);
      }
    },

    watch(episodeKey, episodeId) {
      remember(episodeKey, episodeId);
      if (!isPendingJob(records.get(episodeKey), deps.now())) {
        records.set(episodeKey, { kind: 'pending', sinceMs: deps.now() });
      }
      pollPending(episodeKey, episodeId);
    },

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

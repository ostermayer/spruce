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
  AD_ASK_MAX_PER_RENEWAL,
  AdAskRecord,
  AdTimesAskInput,
  isPendingJob,
  mayAskForAdTimes,
  comeBackWaitMs,
  heldForRedo,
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
  /** The episode has an older version's ad times, to be asked for once more (ADR-061). */
  isRenewal(episodeKey: string): boolean;
  /** Puts ad times in the store: a final is saved, a partial stays in memory. */
  apply(update: AdTimesUpdate): void;
  /** Someone is about to hear one of these episodes now (`anyAdPollAudience`). */
  isAudience(episodeIds: ReadonlySet<string>): boolean;
}

export interface AdTimesService {
  /** Asks for an episode's ads once, or polls the job an earlier ask started. */
  ask(episode: AdTimesEpisode): Promise<void>;
  /** A lookup elsewhere said the episode's job runs: poll it while it matters, no sooner than its wait. */
  watch(episodeKey: string, episodeId: string, retryAfterSec?: number): void;
  /** A lookup elsewhere said no job will run now: no ask until the reason's time. */
  hold(episodeKey: string, reason: AdTimesUnavailableReason, retryAfterSec?: number): void;
  /**
   * A lookup elsewhere brought older times no search runs for: polls stop, and the next ask waits
   * for the server's time, if it gave one (ADR-061).
   */
  rest(episodeKey: string, retryAfterSec?: number): void;
  /**
   * The episode final's anchors for a download a sampled-hash exact match answered: one lookup a
   * session, so the download is aligned all the same (final check, Carbon F2).
   */
  fetchAnchorsOnce(episodeKey: string): void;
  /** Whether the server runs a job for the episode, as far as this device knows. */
  isPending(episodeKey: string): boolean;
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

/** What one poll means for its poller. A job gone (a restart lost it, a redo failed) stops it, as a final does. */
function pollResult(reading: LookupReading): AdPollOutcome['result'] {
  if (reading.job === 'final' || reading.job === 'unavailable') return { kind: reading.job };
  if (reading.job === 'none' || reading.job === 'redoable') return { kind: 'gone' };
  return { kind: reading.update ? 'partial' : 'none', retryAfterSec: reading.retryAfterSec };
}

export function createAdTimesService(deps: AdTimesServiceDeps): AdTimesService {
  const records = new Map<string, AdAskRecord>();
  /** Keys currently in `kind === 'pending'` so `refresh()`/`resume()` skip idle/settled keys in O(1). */
  const pendingKeys = new Set<string>();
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
  /** Keys whose final anchors/track lookup settled this session (`fetchAnchorsOnce`). */
  const anchorsFetched = new Set<string>();
  /** Keys with an in-flight `fetchAnchorsOnce` lookup (dedupes overlapping calls without marking fetched). */
  const anchorsInFlight = new Set<string>();
  /** Keys that received another `fetchAnchorsOnce` trigger while a non-final lookup was in flight. */
  const anchorsRefetchQueued = new Set<string>();
  let holdAllUntilMs = 0;

  const waitFor = (episodeKey: string, retryAfterSec?: number): number | undefined => {
    const left = ((notBeforeMs.get(episodeKey) ?? 0) - deps.now()) / MS_PER_SECOND;
    const wait = Math.max(retryAfterSec ?? 0, left);
    return wait > 0 ? wait : undefined;
  };

  const noteWait = (episodeKey: string, retryAfterSec?: number) => {
    if (!retryAfterSec || retryAfterSec <= 0) return;
    const untilMs = deps.now() + retryAfterSec * MS_PER_SECOND;
    notBeforeMs.set(episodeKey, Math.max(notBeforeMs.get(episodeKey) ?? 0, untilMs));
  };

  const setRecord = (episodeKey: string, record: AdAskRecord) => {
    records.set(episodeKey, record);
    if (record.kind === 'pending') {
      pendingKeys.add(episodeKey);
    } else {
      pendingKeys.delete(episodeKey);
      if (record.kind === 'ready' && !retries.isScheduled(episodeKey)) {
        askers.delete(episodeKey);
      }
    }
  };

  const deleteRecord = (episodeKey: string) => {
    records.delete(episodeKey);
    pendingKeys.delete(episodeKey);
  };

  const holdRecord = (episodeKey: string, reason: AdTimesUnavailableReason, retryAfterSec?: number) => {
    setRecord(episodeKey, { kind: 'held', untilMs: unavailableUntilMs(reason, deps.now(), retryAfterSec) });
  };

  /** No search runs for its older times: held for the longest wait given. An ask on its way or a final knows more. */
  const holdForRedo = (episodeKey: string, retryAfterSec?: number) => {
    const record = records.get(episodeKey);
    if (record?.kind === 'asking' || record?.kind === 'ready') return;
    noteWait(episodeKey, retryAfterSec);
    const longerHold = record?.kind === 'held' && !mayAskForAdTimes(record, deps.now() + (retryAfterSec ?? 0) * MS_PER_SECOND);
    if (!longerHold) setRecord(episodeKey, heldForRedo(deps.now(), retryAfterSec));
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
    if (reading.job === 'redoable') return holdForRedo(episodeKey, reading.retryAfterSec);
    noteWait(episodeKey, reading.retryAfterSec);
    if (reading.job === 'final') setRecord(episodeKey, { kind: 'ready' });
    if (reading.job === 'unavailable') holdRecord(episodeKey, reading.reason ?? 'unknown', reading.retryAfterSec);
    if (reading.job === 'none') {
      // The job is gone: free to ask again, a minute after the last ask at most.
      deleteRecord(episodeKey);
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
    setRecord(episodeKey, { kind: 'pending', sinceMs: deps.now() });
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
    setRecord(episodeKey, recordForAdTimesAnswer(answer, deps.now()));
    rechecked.delete(episodeKey);
    const update = requestUpdate(episodeKey, answer);
    // A pending ask's older times never replace older times on the device: a poll brings them whole.
    const keepsOlder = answer.status === 'pending' && update?.redo && deps.isRenewal(episodeKey);
    if (update && !keepsOlder) deps.apply(update);
    if (answer.status === 'pending') {
      noteWait(episodeKey, answer.retryAfterSec);
      pollPending(episodeKey, episodeId);
    }
    // A final that came between the lookup and this ask has anchors the ask's answer leaves out:
    // one lookup brings them, for a download's alignment (review round 2, Astra F14).
    if (answer.status === 'ready') fetchAnchorsOnce(episodeKey);
  };

  /** The server looks for the episode's ads now: polled, not asked for. */
  const startJob = (episodeKey: string, retryAfterSec?: number) => {
    noteWait(episodeKey, retryAfterSec);
    if (isPendingJob(records.get(episodeKey), deps.now())) return;
    setRecord(episodeKey, { kind: 'pending', sinceMs: deps.now() });
    rechecked.delete(episodeKey);
  };

  const rest = (episodeKey: string, retryAfterSec?: number) => {
    pollers.stop(episodeKey);
    holdForRedo(episodeKey, retryAfterSec);
  };

  /** What a `redo` seen by the anchors lookup says of the search: its wait, or that one runs. */
  const takeRedoJob = (episodeKey: string, reading: LookupReading) => {
    if (reading.job !== 'pending') return rest(episodeKey, reading.retryAfterSec);
    startJob(episodeKey, reading.retryAfterSec);
    for (const id of askers.get(episodeKey) ?? []) pollPending(episodeKey, id);
  };

  /** The episode's final with its anchors / full-track descriptor, from one lookup. */
  const fetchAnchors = async (episodeKey: string): Promise<'final' | 'not_final' | 'error'> => {
    const heard = records.get(episodeKey);
    try {
      const reading = classifyLookup(episodeKey, (await deps.lookup(episodeKey)).result);
      if (!reading.update || reading.update.partial) return 'not_final';
      deps.apply(reading.update);
      if (!reading.update.redo) return 'final';
      // An ask or a poll that spoke since this lookup went knows more of the search.
      if (records.get(episodeKey) === heard) takeRedoJob(episodeKey, reading);
      // Older times' anchors settle nothing: the final that replaces them has its own.
      return 'not_final';
    } catch {
      // The download keeps the 1.0.3 rule until its next lookup.
      return 'error';
    }
  };

  const fetchAnchorsOnce = (episodeKey: string) => {
    if (anchorsFetched.has(episodeKey)) return;
    if (anchorsInFlight.has(episodeKey)) {
      anchorsRefetchQueued.add(episodeKey);
      return;
    }
    anchorsInFlight.add(episodeKey);
    anchorsRefetchQueued.delete(episodeKey);
    void fetchAnchors(episodeKey).then((outcome) => {
      anchorsInFlight.delete(episodeKey);
      // Mark fetched only after a final reading; pending, unavailable, miss, or error stays retryable.
      if (outcome === 'final') {
        anchorsFetched.add(episodeKey);
        anchorsRefetchQueued.delete(episodeKey);
      } else if (outcome === 'not_final' && anchorsRefetchQueued.delete(episodeKey)) {
        fetchAnchorsOnce(episodeKey);
      } else {
        anchorsRefetchQueued.delete(episodeKey);
      }
    });
  };

  /**
   * The server only said when to come back: that ask does not count, and it is asked again
   * after a wait twice as long each time, a few times per episode. Past them it counts as an ask.
   */
  const comeBackLater = (episodeKey: string, serverWaitMs: number) => {
    const n = (comeBacks.get(episodeKey) ?? 0) + 1;
    comeBacks.set(episodeKey, n);
    if (n > AD_ASK_MAX_COME_BACKS) return;
    asksCounted.set(episodeKey, (asksCounted.get(episodeKey) ?? 1) - 1);
    retries.schedule(episodeKey, deps.now() + comeBackWaitMs(serverWaitMs, n));
  };

  const takeError = (episodeKey: string, err: unknown) => {
    const failure = recordForAdTimesError(err, deps.now());
    if (failure.record) setRecord(episodeKey, failure.record);
    else deleteRecord(episodeKey);
    if (failure.holdAllUntilMs) holdAllUntilMs = Math.max(holdAllUntilMs, failure.holdAllUntilMs);
    // It has its old times: no retry, the next session asks again.
    if (deps.isRenewal(episodeKey)) return;
    if (failure.comeBackLater) comeBackLater(episodeKey, (failure.retryAtMs ?? deps.now()) - deps.now());
    else if (failure.retryAtMs !== undefined) retries.schedule(episodeKey, failure.retryAtMs);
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
    if (counted >= (deps.isRenewal(episodeKey) ? AD_ASK_MAX_PER_RENEWAL : AD_ASK_MAX_PER_EPISODE)) return;
    asksCounted.set(episodeKey, counted + 1);
    setRecord(episodeKey, { kind: 'asking' });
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
    for (const episodeKey of [...pendingKeys]) {
      const ids = askers.get(episodeKey);
      if (ids && ids.size > 0) resumeKey(episodeKey, ids);
    }
    if (retries.hasPending()) retries.wake();
  };

  return {
    ask,
    fetchAnchorsOnce,

    watch(episodeKey, episodeId, retryAfterSec) {
      remember(episodeKey, episodeId);
      startJob(episodeKey, retryAfterSec);
      pollPending(episodeKey, episodeId);
    },

    hold: holdRecord,

    rest,

    isPending: (episodeKey) => {
      const record = records.get(episodeKey);
      return record?.kind === 'asking' || isPendingJob(record, deps.now());
    },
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
      if (!pollers.hasActive() && !retries.hasPending() && pendingKeys.size === 0) return;
      pollers.stopUnheard();
      retries.parkUnheard();
      resume();
    },
    stopAll: () => {
      pollers.stopAll();
      retries.clear();
    },
  };
}

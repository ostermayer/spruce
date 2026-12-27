/**
 * Runs DAI alignment (ADR-049) once per episode key and downloaded file, when both are known: the
 * file (from the lookup at download end or at play) and the server's final ad times with their
 * anchors (from any lookup or poll). A file is known by its content hash (SHA-256 of every byte):
 * the lookup's sampled hash can be the same for two cuts of equal size, so results are kept, found
 * and used only by the content hash, and a run keeps its result only when the file still has the
 * hash it started with (a download replaced at the same address never inherits another's times).
 * One job at a time; a job stops when its file is no longer the episode's download or the app may
 * not run (suspended), and runs again at the next trigger. Pure: storage, decoder, hashing, clock
 * and the app's state are injected.
 */

import { DaiAnchors } from '../playback/daiAnchors';
import { alignDai, DAI_ALIGN_VERSION, DaiAlignResult, DaiServerAds } from '../playback/daiAlignment';
import { DecodedWindow } from '../playback/daiSearch';
import { DaiAlignmentRecord } from './daiAlignmentRows';

/** A downloaded file of an episode, known by its content hash. */
export interface DaiLocalFile {
  episodeKey: string;
  episodeId: string;
  fileUri: string;
  contentHash: string;
}

/** The server's final ad times for an episode, with the anchors of its cut. */
export interface DaiEdition {
  episodeKey: string;
  anchors: DaiAnchors;
  serverAds: DaiServerAds;
  /** The length the server measured on its cut (its blocks' clock). */
  serverDurationSec?: number;
  /** Names the ad times and length (`canonicalTimelineDigest`), when measured. */
  timelineDigest?: string;
}

export interface DaiAlignServiceDeps {
  now(): number;
  /** The native decoder is in this build. */
  available(): boolean;
  decode(fileUri: string, startSec: number, durationSec: number, deadlineMs: number): Promise<DecodedWindow>;
  /** The content hash of the file now at `fileUri`, or null when it cannot be read. */
  contentHash(fileUri: string): Promise<string | null>;
  load(episodeKey: string, contentHash: string): Promise<DaiAlignmentRecord | null>;
  save(record: DaiAlignmentRecord): Promise<void>;
  /** Puts a settled verdict in the player's maps: an aligned file's ad times, or a file found to be another cut. */
  apply(record: DaiAlignmentRecord): void;
  /** The file is still the episode's downloaded file. */
  isStillLocal(file: DaiLocalFile): boolean;
  /** The app may do background work now (not suspended). */
  mayRun(): boolean;
  /** Frees what the decoder kept for the last file (after each job). */
  releaseDecoder(): void;
  /** Stops native work a run abandoned past its deadline. */
  abandonDecode?(): void;
  /** Optional shared lock so v1 and v2 workers never overlap native decoder calls. */
  runExclusive?<T>(fn: () => Promise<T>): Promise<T>;
}

export interface DaiAlignService {
  noteFile(file: DaiLocalFile): void;
  noteEdition(edition: DaiEdition): void;
  /** Drops the episode's edition and what it settled; a run for it keeps nothing. Its file stays known. */
  forget(episodeKey: string): void;
  /** Resolves once no job waits or runs. */
  idle(): Promise<void>;
}

/** A run that took too long may be the device being busy: it is tried again, this many times in all. */
export const DAI_MAX_ATTEMPTS = 3;
const MAX_REMEMBERED = 64;

/** Whether a stored result still answers for these anchors, so nothing runs again. */
export function isSettled(record: DaiAlignmentRecord, anchorsId: string): boolean {
  if (record.anchorsId !== anchorsId || record.version !== DAI_ALIGN_VERSION) return false;
  return !(record.status === 'failed' && record.reason === 'timeout' && record.attempts < DAI_MAX_ATTEMPTS);
}

/** The same anchors for the same ad times: a final noted at each play is one edition. */
function isSameEdition(a: DaiEdition | undefined, b: DaiEdition): a is DaiEdition {
  return a !== undefined && a.anchors.id === b.anchors.id && a.timelineDigest === b.timelineDigest;
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value as string);
}

function recordOf(file: DaiLocalFile, edition: DaiEdition, result: DaiAlignResult, attempts: number, now: number): DaiAlignmentRecord {
  return {
    episodeKey: file.episodeKey,
    contentHash: file.contentHash,
    anchorsId: edition.anchors.id,
    version: DAI_ALIGN_VERSION,
    status: result.status,
    ...(result.status === 'failed' ? { reason: result.reason } : {}),
    coverage: result.status === 'failed' ? 0 : result.coverage,
    adSegments: result.status === 'aligned' ? result.adSegments : [],
    possibleAdSegments: result.status === 'aligned' ? result.possibleAdSegments : [],
    attempts,
    updatedAt: now,
  };
}

export function createDaiAlignService(deps: DaiAlignServiceDeps): DaiAlignService {
  const files = new Map<string, DaiLocalFile>();
  const editions = new Map<string, DaiEdition>();
  /** `episodeKey|contentHash|anchorsId` with a result that stands. */
  const settled = new Set<string>();
  /** Tries whose failed row was not saved over an older result, by the key of `settled`. */
  const unsavedTries = new Map<string, number>();
  const queued = new Set<string>();
  let chain: Promise<void> = Promise.resolve();

  /**
   * No newer final replaced the edition, and it was not forgotten. By identity: one forgotten and
   * noted again is another, so the run that stopped for the first is followed by one for it.
   */
  const isCurrent = (edition: DaiEdition) => editions.get(edition.episodeKey) === edition;

  /** A failed run never costs the file the times it was aligned to before; its tries count all the same. */
  const keep = async (record: DaiAlignmentRecord, stored: DaiAlignmentRecord | null): Promise<void> => {
    const key = `${record.episodeKey}|${record.contentHash}|${record.anchorsId}`;
    if (record.status !== 'failed') deps.apply(record);
    if (isSettled(record, record.anchorsId)) settled.add(key);
    const keepsOlder = record.status === 'failed' && stored?.version === DAI_ALIGN_VERSION && stored.status !== 'failed';
    if (keepsOlder) unsavedTries.set(key, record.attempts);
    else await deps.save(record).catch(() => {});
  };

  const triesBefore = (file: DaiLocalFile, anchorsId: string, stored: DaiAlignmentRecord | null): number =>
    unsavedTries.get(`${file.episodeKey}|${file.contentHash}|${anchorsId}`) ??
    (stored?.anchorsId === anchorsId ? stored.attempts : 0);

  /** Aligns, and keeps the result only if the file still has the content it started with. */
  const align = async (file: DaiLocalFile, edition: DaiEdition, stored: DaiAlignmentRecord | null): Promise<void> => {
    const mayGoOn = () => deps.mayRun() && deps.isStillLocal(file) && isCurrent(edition);
    if (!mayGoOn()) return;
    const result = await alignDai({
      anchors: edition.anchors,
      serverAds: edition.serverAds,
      serverDurationSec: edition.serverDurationSec,
      decode: (startSec, durationSec, deadlineMs) => deps.decode(file.fileUri, startSec, durationSec, deadlineMs),
      now: deps.now,
      shouldStop: () => !mayGoOn(),
      abandon: deps.abandonDecode,
    });
    // Stopped, or the file went or changed while it ran: nothing is kept, the next trigger runs it.
    if (result.status === 'failed' && result.reason === 'cancelled') return;
    const contentHash = await deps.contentHash(file.fileUri).catch(() => null);
    if (contentHash !== file.contentHash || !deps.isStillLocal(file) || !isCurrent(edition)) return;
    const tries = triesBefore(file, edition.anchors.id, stored) + 1;
    await keep(recordOf(file, edition, result, tries, deps.now()), stored);
  };

  /** The edition it ran for, or null when there was nothing to run. */
  const run = async (episodeKey: string): Promise<DaiEdition | null> => {
    const file = files.get(episodeKey);
    const edition = editions.get(episodeKey);
    if (!file || !edition) return null;
    const stored = await deps.load(episodeKey, file.contentHash).catch(() => null);
    if (!isCurrent(edition)) return edition;
    if (stored && isSettled(stored, edition.anchors.id)) {
      settled.add(`${episodeKey}|${file.contentHash}|${edition.anchors.id}`);
      if (stored.status !== 'failed') deps.apply(stored);
      return edition;
    }
    const execute = async () => {
      try {
        await align(file, edition, stored);
      } finally {
        deps.releaseDecoder();
      }
    };
    await (deps.runExclusive ? deps.runExclusive(execute) : execute());
    return edition;
  };

  const consider = (episodeKey: string) => {
    const file = files.get(episodeKey);
    const edition = editions.get(episodeKey);
    if (!file || !edition || !deps.available()) return;
    const key = `${episodeKey}|${file.contentHash}`;
    if (queued.has(key) || settled.has(`${key}|${edition.anchors.id}`)) return;
    queued.add(key);
    chain = chain
      .then(() => run(episodeKey))
      .catch(() => null)
      .then((ran) => {
        queued.delete(key);
        // A final that came while it ran was not queued: it goes now.
        if (ran && !isCurrent(ran)) consider(episodeKey);
      });
  };

  return {
    noteFile(file) {
      remember(files, file.episodeKey, file);
      consider(file.episodeKey);
    },
    noteEdition(edition) {
      const noted = editions.get(edition.episodeKey);
      remember(editions, edition.episodeKey, isSameEdition(noted, edition) ? noted : edition);
      consider(edition.episodeKey);
    },
    forget(episodeKey) {
      editions.delete(episodeKey);
      for (const key of [...settled]) if (key.startsWith(`${episodeKey}|`)) settled.delete(key);
    },
    idle: async () => {
      // A job may queue another while it runs: wait until the chain stops growing.
      let seen: Promise<void> | null = null;
      while (seen !== chain) {
        seen = chain;
        await chain;
      }
    },
  };
}

/**
 * Runs DAI alignment (ADR-047) once per episode key and local file hash, when both are known:
 * the downloaded file (from the lookup at download end or at play) and the server's final ad
 * times with their anchors (from any lookup or poll). One job at a time; a job stops when its
 * file is no longer the episode's download or the app may not run (suspended), and runs again
 * at the next trigger. Results are kept (`dai_alignments`); an aligned one goes to the player's
 * exact maps for that file. Pure: storage, decoder, clock and the app's state are injected.
 */

import { DaiAnchors } from '../playback/daiAnchors';
import { alignDai, DAI_ALIGN_VERSION, DaiAlignResult, DaiServerAds } from '../playback/daiAlignment';
import { DecodedWindow } from '../playback/daiSearch';
import { DaiAlignmentRecord } from './daiAlignmentRows';

/** A downloaded file of an episode, as the lookup that hashed it saw it. */
export interface DaiLocalFile {
  episodeKey: string;
  episodeId: string;
  fileUri: string;
  audioHash: string;
}

/** The server's final ad times for an episode, with the anchors of its cut. */
export interface DaiEdition {
  episodeKey: string;
  anchors: DaiAnchors;
  serverAds: DaiServerAds;
}

export interface DaiAlignServiceDeps {
  now(): number;
  /** The native decoder is in this build. */
  available(): boolean;
  decode(fileUri: string, startSec: number, durationSec: number): Promise<DecodedWindow>;
  load(episodeKey: string, audioHash: string): Promise<DaiAlignmentRecord | null>;
  save(record: DaiAlignmentRecord): Promise<void>;
  /** Puts an aligned file's ad times in the player's maps. */
  apply(record: DaiAlignmentRecord): void;
  /** The file is still the episode's downloaded file. */
  isStillLocal(file: DaiLocalFile): boolean;
  /** The app may do background work now (not suspended). */
  mayRun(): boolean;
}

export interface DaiAlignService {
  noteFile(file: DaiLocalFile): void;
  noteEdition(edition: DaiEdition): void;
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

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value as string);
}

function recordOf(file: DaiLocalFile, edition: DaiEdition, result: DaiAlignResult, previous: DaiAlignmentRecord | null, now: number): DaiAlignmentRecord {
  const again = previous && previous.anchorsId === edition.anchors.id ? previous.attempts : 0;
  return {
    episodeKey: file.episodeKey,
    audioHash: file.audioHash,
    anchorsId: edition.anchors.id,
    version: DAI_ALIGN_VERSION,
    status: result.status,
    ...(result.status === 'failed' ? { reason: result.reason } : {}),
    coverage: result.status === 'failed' ? 0 : result.coverage,
    adSegments: result.status === 'aligned' ? result.adSegments : [],
    possibleAdSegments: result.status === 'aligned' ? result.possibleAdSegments : [],
    attempts: again + 1,
    updatedAt: now,
  };
}

export function createDaiAlignService(deps: DaiAlignServiceDeps): DaiAlignService {
  const files = new Map<string, DaiLocalFile>();
  const editions = new Map<string, DaiEdition>();
  /** `episodeKey|audioHash|anchorsId` with a result that stands. */
  const settled = new Set<string>();
  const queued = new Set<string>();
  let chain: Promise<void> = Promise.resolve();

  const run = async (episodeKey: string): Promise<void> => {
    const file = files.get(episodeKey);
    const edition = editions.get(episodeKey);
    if (!file || !edition) return;
    const id = `${episodeKey}|${file.audioHash}|${edition.anchors.id}`;
    const stored = await deps.load(episodeKey, file.audioHash).catch(() => null);
    if (stored && isSettled(stored, edition.anchors.id)) {
      settled.add(id);
      if (stored.status === 'aligned') deps.apply(stored);
      return;
    }
    const mayGoOn = () => deps.mayRun() && deps.isStillLocal(file);
    if (!mayGoOn()) return;
    const result = await alignDai({
      anchors: edition.anchors,
      serverAds: edition.serverAds,
      decode: (startSec, durationSec) => deps.decode(file.fileUri, startSec, durationSec),
      now: deps.now,
      shouldStop: () => !mayGoOn(),
    });
    // Stopped, or the file went while it ran: nothing is kept, the next trigger runs it again.
    if ((result.status === 'failed' && result.reason === 'cancelled') || !deps.isStillLocal(file)) return;
    const record = recordOf(file, edition, result, stored, deps.now());
    if (record.status === 'aligned') deps.apply(record);
    if (isSettled(record, edition.anchors.id)) settled.add(id);
    await deps.save(record).catch(() => {});
  };

  const consider = (episodeKey: string) => {
    const file = files.get(episodeKey);
    const edition = editions.get(episodeKey);
    if (!file || !edition || !deps.available()) return;
    const key = `${episodeKey}|${file.audioHash}`;
    if (queued.has(key) || settled.has(`${key}|${edition.anchors.id}`)) return;
    queued.add(key);
    chain = chain
      .then(() => run(episodeKey))
      .catch(() => {})
      .then(() => {
        queued.delete(key);
      });
  };

  return {
    noteFile(file) {
      remember(files, file.episodeKey, file);
      consider(file.episodeKey);
    },
    noteEdition(edition) {
      remember(editions, edition.episodeKey, edition);
      consider(edition.episodeKey);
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

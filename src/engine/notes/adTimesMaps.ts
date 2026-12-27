/**
 * What Smart Skip keeps of an ad-times answer, in the notes store's maps. A final answer
 * replaces what was there and is saved, as before. A partial answer (the free ad job's first
 * minutes) stays in memory only: it never replaces a final, and a final always replaces it.
 * Pure, so Node tests run it; `notesService.ts` applies the patches and saves the finals.
 */

import type { DaiAnchors } from '../playback/daiAnchors';
import type { DaiAdLibraryDescriptor, DaiTrackDescriptor } from '../playback/daiTrackDescriptors';
import {
  AdTimesRequestAnswer,
  AdTimesRedo,
  AdTimestampsLookupResult,
  AdTimesUnavailableReason,
  isValidAudioHash,
  NoteAdSegment,
} from './notesModel';

/** The notes store's ad maps (`PineNotesStoreState`), which the player reads on every tick. */
export interface AdTimesMaps {
  exactAdSegmentsByAudioHash: Record<string, NoteAdSegment[]>;
  exactPossibleAdSegmentsByAudioHash: Record<string, NoteAdSegment[]>;
  adSegmentsByKey: Record<string, NoteAdSegment[]>;
  possibleAdSegmentsByKey: Record<string, NoteAdSegment[]>;
  adDurationSecByKey: Record<string, number>;
}

/** One answer's ad times for an episode. */
export interface AdTimesUpdate {
  episodeKey: string;
  /** Set when the server matched this exact file: its times then fit that file alone. */
  audioHash?: string;
  adSegments: NoteAdSegment[];
  possibleAdSegments: NoteAdSegment[];
  /** The length the server measured on its cut (the 1.0.3 length rule). */
  durationSec?: number;
  partial: boolean;
  /** With whole times only: used and saved, yet the episode is still to be asked for (ADR-061). */
  redo?: AdTimesRedo;
  /** The server cut's anchors, with an episode's final only (DAI alignment, ADR-049). */
  daiAnchors?: DaiAnchors;
  /** The server cut's full-track descriptor, with an episode's final only (ADR-051). */
  daiTrack?: DaiTrackDescriptor;
  /** Un-merged server ad spans carried with `daiTrack` or `daiAnchors` for exact `timelineDigest` and alignment. */
  rawServerAdSegments?: NoteAdSegment[];
  rawServerPossibleAdSegments?: NoteAdSegment[];
  /** Tier B confirmed-ad library descriptor, with an episode's final only (ADR-051). */
  adLibrary?: DaiAdLibraryDescriptor;
}

/** What to do with an update: put it in the maps, and save it on the device too. */
export interface AdTimesPlan {
  apply: boolean;
  persist: boolean;
}

const has = (map: object, key: string): boolean => Object.prototype.hasOwnProperty.call(map, key);

export const hasAds = (u: Pick<AdTimesUpdate, 'adSegments' | 'possibleAdSegments'>): boolean =>
  u.adSegments.length > 0 || u.possibleAdSegments.length > 0;

/**
 * What an episode holds of its own: the first minutes (`partial`), whole older times to be asked
 * for once more (`renewing`, ADR-061), or a final for good, an ad-free one too.
 */
export type HeldAdTimes = 'none' | 'partial' | 'renewing' | 'final';

/** Whether the episode's own (episode-key) entry is in the maps, final or partial. */
export function holdsEpisodeAdTimes(maps: AdTimesMaps, episodeKey: string): boolean {
  return has(maps.adSegmentsByKey, episodeKey) || has(maps.possibleAdSegmentsByKey, episodeKey);
}

/**
 * Whether final ad times for the episode are already on the device, so there is nothing to
 * ask for: its own final for good, an exact match for its downloaded file while it has that file
 * (a stream of the episode cannot use it), or a note's ad times.
 */
export function holdsFinalAdTimes(
  maps: AdTimesMaps,
  q: { held: HeldAdTimes; audioHash?: string; hasLocalFile: boolean; noteHasAdTimes: boolean }
): boolean {
  if (q.held === 'final') return true;
  if (q.hasLocalFile && q.audioHash && has(maps.exactAdSegmentsByAudioHash, q.audioHash)) return true;
  return q.noteHasAdTimes;
}

/**
 * Whether a `redo` answer's older times leave the episode's own as they are: a final for good
 * always wins, times being renewed change only for the length theirs lack, and older times
 * without ads say nothing (the server may be about to find some).
 */
export function keepsHeldTimes(maps: AdTimesMaps, u: AdTimesUpdate, held: HeldAdTimes): boolean {
  if (!u.redo) return false;
  if (held === 'final' || !hasAds(u)) return true;
  if (held !== 'renewing') return false;
  const bringsLength = positiveOrUndefined(u.durationSec) !== undefined && !has(maps.adDurationSecByKey, u.episodeKey);
  return holdsEpisodeAdTimes(maps, u.episodeKey) && !bringsLength;
}

/** Whether an update's times are the ones the episode holds: its anchors then fit them. */
export function sameHeldTimes(maps: AdTimesMaps, u: AdTimesUpdate): boolean {
  const spans = (segments: NoteAdSegment[] = []) => segments.map((s) => `${s.startSec}-${s.endSec}`).join();
  return (
    spans(maps.adSegmentsByKey[u.episodeKey]) === spans(u.adSegments) &&
    spans(maps.possibleAdSegmentsByKey[u.episodeKey]) === spans(u.possibleAdSegments)
  );
}

/**
 * A final is applied and saved. A partial is applied in memory only, when it has ads and the
 * episode holds no final of its own (a late partial never undoes a final, an empty one too).
 */
export function planAdTimesUpdate(update: AdTimesUpdate, episodeHoldsFinal: boolean): AdTimesPlan {
  if (!update.partial) return { apply: true, persist: true };
  return { apply: !episodeHoldsFinal && hasAds(update), persist: false };
}

function withEntry<T>(map: Record<string, T>, key: string, value: T | undefined): Record<string, T> {
  if (value === undefined) {
    if (!has(map, key)) return map;
    const next = { ...map };
    delete next[key];
    return next;
  }
  return { ...map, [key]: value };
}

function nonEmpty(segments: NoteAdSegment[]): NoteAdSegment[] | undefined {
  return segments.length > 0 ? segments : undefined;
}

function positiveOrUndefined(sec: number | undefined): number | undefined {
  return typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? sec : undefined;
}

/** The episode-key entry set to these times, or removed when they are empty. */
function episodeEntryPatch(maps: AdTimesMaps, key: string, u: AdTimesUpdate): Partial<AdTimesMaps> {
  return {
    adSegmentsByKey: withEntry(maps.adSegmentsByKey, key, nonEmpty(u.adSegments)),
    possibleAdSegmentsByKey: withEntry(maps.possibleAdSegmentsByKey, key, nonEmpty(u.possibleAdSegments)),
    adDurationSecByKey: withEntry(maps.adDurationSecByKey, key, positiveOrUndefined(u.durationSec)),
  };
}

/**
 * The maps after an applied update, or null when nothing changes. A partial always goes under
 * the episode key, so the length rule decides if it auto-skips. An exact final is kept even
 * when empty (a verified ad-free file) and fits that file alone: the episode's own ad times
 * stay for a stream of it. An empty episode final changes nothing, as before, unless it
 * replaces a partial or an older version's times (`replaces`).
 */
export function withAdTimes(maps: AdTimesMaps, u: AdTimesUpdate, replaces: boolean): Partial<AdTimesMaps> | null {
  const exact = !u.partial && isValidAudioHash(u.audioHash) ? u.audioHash : undefined;
  if (exact) {
    return {
      exactAdSegmentsByAudioHash: { ...maps.exactAdSegmentsByAudioHash, [exact]: u.adSegments },
      exactPossibleAdSegmentsByAudioHash: { ...maps.exactPossibleAdSegmentsByAudioHash, [exact]: u.possibleAdSegments },
    };
  }
  if (!hasAds(u) && !replaces) return null;
  return episodeEntryPatch(maps, u.episodeKey, u);
}

/**
 * A lookup's answer as an update, or null for a miss. A final needs the match the store keys
 * by (an exact match only with the hash it sent); a partial is always the episode's, never an
 * exact match, whatever match it names.
 */
export function lookupUpdate(
  episodeKey: string,
  result: AdTimestampsLookupResult,
  sentAudioHash?: string
): AdTimesUpdate | null {
  const partial = result.partial === true;
  if (!result.hit && !partial) return null;
  const exact = result.matchType === 'audioHash';
  if (exact && !isValidAudioHash(sentAudioHash)) return null;
  if (!exact && result.matchType !== 'episodeKey' && !partial) return null;
  const episodeFinal = !exact && !partial;
  return {
    episodeKey,
    ...(exact && !partial ? { audioHash: sentAudioHash } : {}),
    adSegments: result.adSegments,
    possibleAdSegments: result.possibleAdSegments ?? [],
    ...(result.durationSec !== undefined ? { durationSec: result.durationSec } : {}),
    partial,
    ...(episodeFinal && result.redo ? { redo: result.redo } : {}),
    ...(episodeFinal && result.daiAnchors ? { daiAnchors: result.daiAnchors } : {}),
    ...(episodeFinal && result.daiTrack
      ? { daiTrack: result.daiTrack }
      : {}),
    ...(episodeFinal && (result.daiTrack || result.daiAnchors)
      ? {
          ...(result.rawServerAdSegments !== undefined
            ? { rawServerAdSegments: result.rawServerAdSegments }
            : {}),
          ...(result.rawServerPossibleAdSegments !== undefined
            ? { rawServerPossibleAdSegments: result.rawServerPossibleAdSegments }
            : {}),
        }
      : {}),
    ...(episodeFinal && result.adLibrary ? { adLibrary: result.adLibrary } : {}),
  };
}

/** A request answer as an update: ready is final, pending carries the first minutes' ads, or whole older times. */
export function requestUpdate(episodeKey: string, answer: AdTimesRequestAnswer): AdTimesUpdate | null {
  if (answer.status === 'unavailable') return null;
  return {
    episodeKey,
    adSegments: answer.adSegments,
    possibleAdSegments: answer.possibleAdSegments,
    ...(answer.durationSec !== undefined ? { durationSec: answer.durationSec } : {}),
    partial: answer.status === 'pending' && !answer.redo,
    ...(answer.redo ? { redo: answer.redo } : {}),
  };
}

/** What a lookup says about the episode's free job, and the ad times it brings. */
export interface LookupReading {
  update: AdTimesUpdate | null;
  /**
   * `none`: no final and no job running (a miss, or a partial a restart left behind).
   * `redoable`: whole older times, and the server may look for better ones when asked.
   */
  job: 'final' | 'pending' | 'unavailable' | 'none' | 'redoable';
  reason?: AdTimesUnavailableReason;
  retryAfterSec?: number;
}

/** A final is final; otherwise the job's status decides, whatever ads came with it. */
export function classifyLookup(episodeKey: string, result: AdTimestampsLookupResult, sentAudioHash?: string): LookupReading {
  const update = lookupUpdate(episodeKey, result, sentAudioHash);
  const wait = result.retryAfterSec !== undefined ? { retryAfterSec: result.retryAfterSec } : {};
  if (update?.redo) return { update, job: update.redo === 'pending' ? 'pending' : 'redoable', ...wait };
  if (update && !update.partial) return { update, job: 'final' };
  if (result.unavailable) return { update, job: 'unavailable', reason: result.unavailableReason ?? 'unknown', ...wait };
  if (result.pending) return { update, job: 'pending', ...wait };
  return { update, job: 'none' };
}

/**
 * Saved progress of session-only archive streams (see `archivePlayback.ts`). They have no
 * episode row, so their resume point and played state live in one small map by archive key,
 * on this device only: never synced or backed up. The newest `ARCHIVE_PROGRESS_MAX_ENTRIES`
 * are kept. The map is stored with a one-way tag of its wallet (never the recovery key), so
 * another wallet's progress is recognized even when the old key was never read.
 * `archiveProgressKeeper.ts` loads and writes the map.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { Episode } from '../../models/types';
import { isValidEpisodeKey } from './notesModel';
import { parseWalletTag } from './walletTag';
import { isArchivePlaybackEpisode } from './archivePlayback';

/** Where a session-only archive stream stopped. */
export interface ArchivePlaybackProgress {
  positionMs: number;
  durationMs: number;
  isPlayed: boolean;
  playedAt?: number;
  savedAt: number;
}

/** Saved progress by archive key (the session-only episode's guid). */
export type ArchivePlaybackProgressMap = Record<string, ArchivePlaybackProgress>;

/** Enough for months of listening, yet small enough to load in one row at launch. */
export const ARCHIVE_PROGRESS_MAX_ENTRIES = 200;

/** The map as stored: its entries and the tag of the wallet they belong to. */
export interface StoredArchiveProgress {
  /** `archiveWalletTag` of its recovery key (`walletTag.ts`); null for a map saved by an earlier build. */
  wallet: string | null;
  entries: ArchivePlaybackProgressMap;
}

export type ProgressEpisode = Pick<
  Episode,
  'podcastId' | 'guid' | 'positionMs' | 'durationMs' | 'isPlayed' | 'playedAt'
>;

const isNonNegativeNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** A whole, non-negative millisecond count; anything else counts as zero. */
const wholeMs = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);

const hasEntry = (map: ArchivePlaybackProgressMap, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(map, key);

function parseProgressEntry(value: unknown, nowMs: number): ArchivePlaybackProgress | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (!isNonNegativeNumber(v.positionMs) || !isNonNegativeNumber(v.durationMs)) return null;
  if (!isNonNegativeNumber(v.savedAt) || typeof v.isPlayed !== 'boolean') return null;
  if (v.playedAt != null && !isNonNegativeNumber(v.playedAt)) return null;
  const progress: ArchivePlaybackProgress = {
    // A position past the known end would resume after it.
    positionMs: v.durationMs > 0 ? Math.min(v.positionMs, v.durationMs) : v.positionMs,
    durationMs: v.durationMs,
    isPlayed: v.isPlayed,
    // A clock that once ran ahead must not keep an entry past the cap for good.
    savedAt: Math.min(v.savedAt, nowMs),
  };
  if (isNonNegativeNumber(v.playedAt)) progress.playedAt = v.playedAt;
  return progress;
}

/** The newest entries by `savedAt`, at most the cap. The same map when it is within the cap. */
function capArchivePlaybackProgress(map: ArchivePlaybackProgressMap): ArchivePlaybackProgressMap {
  const entries = Object.entries(map);
  if (entries.length <= ARCHIVE_PROGRESS_MAX_ENTRIES) return map;
  entries.sort(([, a], [, b]) => b.savedAt - a.savedAt);
  return Object.fromEntries(entries.slice(0, ARCHIVE_PROGRESS_MAX_ENTRIES));
}

/** Saved progress as read back from storage: malformed entries and keys are dropped. */
export function parseArchivePlaybackProgress(raw: unknown, nowMs: number): ArchivePlaybackProgressMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: [string, ArchivePlaybackProgress][] = [];
  for (const [key, value] of Object.entries(raw)) {
    const progress = isValidEpisodeKey(key) ? parseProgressEntry(value, nowMs) : null;
    if (progress) entries.push([key, progress]);
  }
  return capArchivePlaybackProgress(Object.fromEntries(entries));
}

/** The stored map with its wallet tag. An earlier build stored the entries alone, untagged. */
export function parseStoredArchiveProgress(raw: unknown, nowMs: number): StoredArchiveProgress {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('entries' in raw)) {
    return { wallet: null, entries: parseArchivePlaybackProgress(raw, nowMs) };
  }
  const { wallet, entries } = raw as { wallet?: unknown; entries?: unknown };
  return {
    wallet: parseWalletTag(wallet),
    entries: parseArchivePlaybackProgress(entries, nowMs),
  };
}

const sameProgress = (a: ArchivePlaybackProgress, b: ArchivePlaybackProgress): boolean =>
  a.positionMs === b.positionMs &&
  a.durationMs === b.durationMs &&
  a.isPlayed === b.isPlayed &&
  a.playedAt === b.playedAt;

/**
 * The entry a session-only episode saves now; null for a library episode. A save without a
 * duration (a Mark Played before the stream reported one) keeps the known one.
 */
export function archiveProgressEntryFor(
  episode: ProgressEpisode,
  previous: ArchivePlaybackProgress | undefined,
  nowMs: number
): ArchivePlaybackProgress | null {
  if (!isArchivePlaybackEpisode(episode) || !isValidEpisodeKey(episode.guid)) return null;
  const entry: ArchivePlaybackProgress = {
    positionMs: wholeMs(episode.positionMs),
    durationMs: wholeMs(episode.durationMs) || (previous?.durationMs ?? 0),
    isPlayed: episode.isPlayed,
    savedAt: nowMs,
  };
  if (isNonNegativeNumber(episode.playedAt)) entry.playedAt = episode.playedAt;
  return entry;
}

/**
 * The map with `entry` under `key`, evicting the oldest entry past the cap. The same map when
 * only the save time would change, so callers can skip the write.
 */
export function withArchiveProgressEntry(
  map: ArchivePlaybackProgressMap,
  key: string,
  entry: ArchivePlaybackProgress
): ArchivePlaybackProgressMap {
  const previous = hasEntry(map, key) ? map[key] : undefined;
  if (previous && sameProgress(previous, entry)) return map;
  return capArchivePlaybackProgress({ ...map, [key]: entry });
}

/** Records a session-only episode's progress; the same map when nothing changed (or for a library episode). */
export function withArchivePlaybackProgress(
  map: ArchivePlaybackProgressMap,
  episode: ProgressEpisode,
  nowMs: number
): ArchivePlaybackProgressMap {
  const entry = archiveProgressEntryFor(episode, archivePlaybackProgressFor(map, episode.guid), nowMs);
  return entry ? withArchiveProgressEntry(map, episode.guid, entry) : map;
}

const laterTime = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b);

/**
 * One entry for an episode opened while its saved entry could not be read: it started
 * unplayed at 0 only because storage failed, so neither side may erase the other. Played
 * stays played, and the farther position, the later play time and the longer duration win.
 */
export function mergeUnreadArchiveProgress(
  saved: ArchivePlaybackProgress,
  current: ArchivePlaybackProgress
): ArchivePlaybackProgress {
  const merged: ArchivePlaybackProgress = {
    positionMs: Math.max(saved.positionMs, current.positionMs),
    durationMs: Math.max(saved.durationMs, current.durationMs),
    isPlayed: saved.isPlayed || current.isPlayed,
    savedAt: Math.max(saved.savedAt, current.savedAt),
  };
  const playedAt = laterTime(saved.playedAt, current.playedAt);
  if (playedAt !== undefined) merged.playedAt = playedAt;
  return merged;
}

/** The stored map with this session's entries on top: what happened since launch wins. */
export function mergeArchivePlaybackProgress(
  stored: ArchivePlaybackProgressMap,
  current: ArchivePlaybackProgressMap
): ArchivePlaybackProgressMap {
  return capArchivePlaybackProgress({ ...stored, ...current });
}

/** The map without these keys; the same map when it holds none of them. */
export function withoutArchivePlaybackProgress(
  map: ArchivePlaybackProgressMap,
  keys: Iterable<string>
): ArchivePlaybackProgressMap {
  const dropped = new Set([...keys].filter((key) => hasEntry(map, key)));
  if (dropped.size === 0) return map;
  return Object.fromEntries(Object.entries(map).filter(([key]) => !dropped.has(key)));
}

/** The saved entry for an archive key, if any. */
export function archivePlaybackProgressFor(
  map: ArchivePlaybackProgressMap,
  episodeKey: string
): ArchivePlaybackProgress | undefined {
  return hasEntry(map, episodeKey) ? map[episodeKey] : undefined;
}

/**
 * Smart Skip's `ad_timestamps_cache` rows: the server's ad-timestamp lookup answers, kept by
 * exact audio hash or by episode. Pure over `NotesDatabase` (`notesSchema.ts`), so it runs in
 * Node tests; `notesStorage.ts` adds the write queue.
 */

import { isValidAudioHash, isValidEpisodeKey, normalizeAdSegments, NoteAdSegment } from './notesModel';
import { safeJsonParse } from './noteRows';
import { NotesDatabase } from './notesSchema';

export interface CachedAdTimestamps {
  byEpisodeKey: Record<string, NoteAdSegment[]>;
  byAudioHash: Record<string, NoteAdSegment[]>;
  possibleByEpisodeKey: Record<string, NoteAdSegment[]>;
  possibleByAudioHash: Record<string, NoteAdSegment[]>;
  /** For an episode's ad times: the length the server measured on the cut they came from. */
  durationSecByEpisodeKey: Record<string, number>;
  /** Every episodeKey that holds a persisted final row (including ad-free `[]` finals). */
  finalEpisodeKeys: string[];
}

export interface AdTimestampsRow {
  key: string;
  type: 'episodeKey' | 'audioHash';
  adSegments: NoteAdSegment[];
  possibleAdSegments: NoteAdSegment[];
  /** Positive seconds, or null when the server did not measure the cut. */
  durationSec: number | null;
  updatedAt: number;
}

interface StoredAdTimestampsRow {
  cache_key: string;
  key_type: string;
  ad_segments_json: string;
  possible_ad_segments_json?: string;
  duration_sec?: number | null;
  duration_updated_at?: number | null;
  updated_at: number;
}

/**
 * Segments and their length are written together. The length is stamped with the row's
 * `updated_at`: 1.0.2 (after a downgrade) rewrites the segments and `updated_at` without seeing
 * the length, and a length whose stamp no longer matches belongs to other ad times.
 */
const UPSERT_AD_TIMESTAMPS_SQL = `INSERT INTO ad_timestamps_cache (cache_key, key_type, ad_segments_json, possible_ad_segments_json, duration_sec, updated_at, duration_updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(cache_key) DO UPDATE SET
    key_type = excluded.key_type,
    ad_segments_json = excluded.ad_segments_json,
    possible_ad_segments_json = excluded.possible_ad_segments_json,
    duration_sec = excluded.duration_sec,
    updated_at = excluded.updated_at,
    duration_updated_at = excluded.duration_updated_at`;

export async function upsertAdTimestampsRow(db: NotesDatabase, row: AdTimestampsRow): Promise<void> {
  await db.runAsync(UPSERT_AD_TIMESTAMPS_SQL, [
    row.key,
    row.type,
    JSON.stringify(row.adSegments),
    JSON.stringify(row.possibleAdSegments),
    row.durationSec,
    row.updatedAt,
    row.durationSec === null ? null : row.updatedAt,
  ]);
}

function isPositiveSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function addRow(out: CachedAdTimestamps, row: StoredAdTimestampsRow): void {
  const parsed = normalizeAdSegments(safeJsonParse<unknown>(row.ad_segments_json, []));
  const parsedPossible = normalizeAdSegments(safeJsonParse<unknown>(row.possible_ad_segments_json, []));
  if (row.key_type === 'audioHash' && isValidAudioHash(row.cache_key)) {
    // Key presence (EVEN for `[]`) marks a verified exact-audio server match!
    out.byAudioHash[row.cache_key] = parsed;
    out.possibleByAudioHash[row.cache_key] = parsedPossible;
  } else if (row.key_type === 'episodeKey' && isValidEpisodeKey(row.cache_key)) {
    out.finalEpisodeKeys.push(row.cache_key);
    if (parsed.length > 0) out.byEpisodeKey[row.cache_key] = parsed;
    if (parsedPossible.length > 0) out.possibleByEpisodeKey[row.cache_key] = parsedPossible;
    const ownLength = row.duration_updated_at === row.updated_at;
    if (ownLength && isPositiveSeconds(row.duration_sec)) out.durationSecByEpisodeKey[row.cache_key] = row.duration_sec;
  }
}

export async function selectCachedAdTimestamps(db: NotesDatabase): Promise<CachedAdTimestamps> {
  const rows = await db.getAllAsync<StoredAdTimestampsRow>(
    `SELECT cache_key, key_type, ad_segments_json, possible_ad_segments_json, duration_sec,
       duration_updated_at, updated_at FROM ad_timestamps_cache`,
    []
  );
  const out: CachedAdTimestamps = {
    byEpisodeKey: {},
    byAudioHash: {},
    possibleByEpisodeKey: {},
    possibleByAudioHash: {},
    durationSecByEpisodeKey: {},
    finalEpisodeKeys: [],
  };
  for (const row of rows) addRow(out, row);
  return out;
}

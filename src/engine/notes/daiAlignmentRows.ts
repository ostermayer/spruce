/**
 * `dai_alignments` rows (ADR-049): the result of aligning one downloaded file of an episode to
 * the server cut's anchors, kept so it runs once per episode key and file content hash. Pure over
 * `NotesDatabase`, so it runs in Node tests; `notesStorage.ts` adds the write queue.
 */

import { DAI_ALIGN_VERSION } from '../playback/daiAlignment';
import { alignedFileKey } from '../playback/smartSkip';
import type { DaiFailReason } from '../playback/daiSearch';
import type { NoteAdSegment } from './notesModel';
import { safeJsonParse } from './noteRows';
import { NotesDatabase } from './notesSchema';

export type DaiAlignmentStatus = 'aligned' | 'divergent' | 'failed';

export interface DaiAlignmentRecord {
  episodeKey: string;
  /** SHA-256 of the file's every byte: the file the times belong to. */
  contentHash: string;
  /** The anchors it was aligned to (`DaiAnchors.id`). */
  anchorsId: string;
  version: number;
  status: DaiAlignmentStatus;
  reason?: DaiFailReason;
  coverage: number;
  /** Times in the local file: auto-skip, and the Skip Ad button. */
  adSegments: NoteAdSegment[];
  possibleAdSegments: NoteAdSegment[];
  attempts: number;
  updatedAt: number;
}

interface StoredRow {
  episode_key: string;
  content_hash: string;
  anchors_id: string;
  version: number;
  status: string;
  reason: string | null;
  coverage: number;
  ad_segments_json: string;
  possible_ad_segments_json: string;
  attempts: number;
  updated_at: number;
}

/** Rows kept; older ones (files long gone) are dropped as new ones come. */
export const DAI_ALIGNMENT_ROWS_KEPT = 1000;

const STATUSES: ReadonlySet<string> = new Set(['aligned', 'divergent', 'failed']);
const REASONS: ReadonlySet<string> = new Set(['decode', 'budget', 'timeout', 'cancelled']);

const COLUMNS = `episode_key, content_hash, anchors_id, version, status, reason, coverage, ad_segments_json,
  possible_ad_segments_json, attempts, updated_at`;

const UPSERT_SQL = `INSERT INTO dai_alignments (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(episode_key, content_hash) DO UPDATE SET
    anchors_id = excluded.anchors_id, version = excluded.version, status = excluded.status,
    reason = excluded.reason, coverage = excluded.coverage, ad_segments_json = excluded.ad_segments_json,
    possible_ad_segments_json = excluded.possible_ad_segments_json, attempts = excluded.attempts,
    updated_at = excluded.updated_at`;

const PRUNE_SQL = `DELETE FROM dai_alignments WHERE rowid IN
  (SELECT rowid FROM dai_alignments ORDER BY updated_at DESC LIMIT -1 OFFSET ?)`;

/** Segments as stored: finite, ordered, at 0.1 s (never the 1 s rounding of server answers). */
function parseSegments(json: string): NoteAdSegment[] {
  const raw = safeJsonParse<unknown>(json, []);
  if (!Array.isArray(raw)) return [];
  const out: NoteAdSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const s = item as Record<string, unknown>;
    if (typeof s.startSec !== 'number' || typeof s.endSec !== 'number') continue;
    if (!Number.isFinite(s.startSec) || !Number.isFinite(s.endSec) || s.startSec < 0 || s.endSec <= s.startSec) continue;
    out.push({
      startSec: s.startSec,
      endSec: s.endSec,
      source: 'ai',
      ...(typeof s.confidence === 'number' && Number.isFinite(s.confidence) ? { confidence: s.confidence } : {}),
      ...(typeof s.sponsor === 'string' && s.sponsor ? { sponsor: s.sponsor } : {}),
    });
  }
  return out;
}

function toRecord(row: StoredRow): DaiAlignmentRecord | null {
  if (!STATUSES.has(row.status)) return null;
  return {
    episodeKey: row.episode_key,
    contentHash: row.content_hash,
    anchorsId: row.anchors_id,
    version: row.version,
    status: row.status as DaiAlignmentStatus,
    ...(row.reason && REASONS.has(row.reason) ? { reason: row.reason as DaiFailReason } : {}),
    coverage: row.coverage,
    adSegments: parseSegments(row.ad_segments_json),
    possibleAdSegments: parseSegments(row.possible_ad_segments_json),
    attempts: row.attempts,
    updatedAt: row.updated_at,
  };
}

export async function upsertDaiAlignmentRow(db: NotesDatabase, r: DaiAlignmentRecord): Promise<void> {
  await db.runAsync(UPSERT_SQL, [
    r.episodeKey,
    r.contentHash,
    r.anchorsId,
    r.version,
    r.status,
    r.reason ?? null,
    r.coverage,
    JSON.stringify(r.adSegments),
    JSON.stringify(r.possibleAdSegments),
    r.attempts,
    r.updatedAt,
  ]);
  await db.runAsync(PRUNE_SQL, [DAI_ALIGNMENT_ROWS_KEPT]);
}

export async function selectDaiAlignmentRow(
  db: NotesDatabase,
  episodeKey: string,
  contentHash: string
): Promise<DaiAlignmentRecord | null> {
  const row = await db.getFirstAsync<StoredRow>(
    `SELECT ${COLUMNS} FROM dai_alignments WHERE episode_key = ? AND content_hash = ?`,
    [episodeKey, contentHash]
  );
  return row ? toRecord(row) : null;
}

/**
 * Every settled verdict of this alignment version (aligned files' ad times, and files found to be
 * another cut), for the player's maps at launch. A failure proves nothing and is not listed.
 */
export async function selectSettledDaiRows(db: NotesDatabase): Promise<DaiAlignmentRecord[]> {
  const rows = await db.getAllAsync<StoredRow>(
    `SELECT ${COLUMNS} FROM dai_alignments WHERE status IN ('aligned', 'divergent') AND version = ?`,
    [DAI_ALIGN_VERSION]
  );
  return rows.map(toRecord).filter((r): r is DaiAlignmentRecord => r !== null);
}

/**
 * The player's maps of aligned ad times by episode and file (`alignedFileKey`), as the rows are
 * kept: two episodes can share one file with different cuts' ads (review round 2, Astra F13).
 * `divergentFiles`: files found to be another cut than the server's, where a sampled-hash exact
 * match must not answer (two cuts of one size can share the sampled bytes; final check, Carbon F2).
 */
export interface AlignedAdTimes {
  alignedAdSegmentsByFile: Record<string, NoteAdSegment[]>;
  alignedPossibleAdSegmentsByFile: Record<string, NoteAdSegment[]>;
  divergentFiles: Record<string, true>;
}

/**
 * The maps with these verdicts applied, in one pass (no copy per record): a file's newest verdict
 * stands, aligned or divergent; a failure proves nothing and changes nothing.
 */
export function withAlignedRecords(maps: AlignedAdTimes, records: readonly DaiAlignmentRecord[]): AlignedAdTimes {
  const ads = { ...maps.alignedAdSegmentsByFile };
  const possible = { ...maps.alignedPossibleAdSegmentsByFile };
  const divergent = { ...maps.divergentFiles };
  for (const r of records) {
    if (r.status === 'failed' || r.version !== DAI_ALIGN_VERSION) continue;
    const key = alignedFileKey(r.episodeKey, r.contentHash);
    if (r.status === 'aligned') {
      ads[key] = r.adSegments;
      possible[key] = r.possibleAdSegments;
      delete divergent[key];
    } else {
      delete ads[key];
      delete possible[key];
      divergent[key] = true;
    }
  }
  return { alignedAdSegmentsByFile: ads, alignedPossibleAdSegmentsByFile: possible, divergentFiles: divergent };
}

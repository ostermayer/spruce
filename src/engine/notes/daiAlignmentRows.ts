/**
 * `dai_alignments` (v1, ADR-049) and `dai_track_alignments` (v2, Revision 2 / ADR-051) rows:
 * kept in separate tables so existing v1 rows always survive upgrade and a failed v2 run never
 * overwrites a working v1 alignment. At launch and in memory, a complete validated v2 verdict
 * (`aligned` or `divergent`) deterministically supersedes v1 for the same `(episodeKey, contentHash)`.
 * Pure over `NotesDatabase`, so it runs in Node tests; `notesStorage.ts` adds the write queue.
 */

import { DAI_ALIGN_VERSION } from '../playback/daiAlignment';
import { parseRunReference, type RunReference } from '../playback/alignedTranscriptClock';
import { alignedFileKey } from '../playback/smartSkip';
import type { DaiFailReason } from '../playback/daiSearch';
import { DAI_TIER_B_ENABLED, DAI_TRACK_V2_ENABLED } from './daiFlags';
import type { NoteAdSegment } from './notesModel';
import { safeJsonParse } from './noteRows';
import { NotesDatabase } from './notesSchema';

/** 3: ads whose edge falls in a pause are known, and a short outro after the last ad is joined. */
export const DAI_TRACK_ALIGN_VERSION = 3;

/** Version 2 was only more careful, so its results stay in use until a run of this version ends. */
const USABLE_TRACK_VERSIONS: readonly number[] = [2, DAI_TRACK_ALIGN_VERSION];
const USABLE_TRACK_VERSIONS_SQL = USABLE_TRACK_VERSIONS.join(', ');

export const isUsableTrackVersion = (version: number): boolean => USABLE_TRACK_VERSIONS.includes(version);

export type DaiAlignmentStatus = 'aligned' | 'divergent' | 'failed';
export type DaiTrackTier = 'A' | 'B';

export interface DaiShowRunSpan {
  startSec: number;
  endSec: number;
  /**
   * Where the server's copy has this run, for following a transcript (ADR-065). Smart Skip never
   * reads it. Absent on a replayed stretch and on rows written before it existed.
   */
  reference?: RunReference;
}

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

export interface DaiTrackAlignmentRecord {
  episodeKey: string;
  contentHash: string;
  trackSha256: string;
  timelineDigest: string;
  adLibrarySha256: string;
  version: number;
  tier: DaiTrackTier;
  status: DaiAlignmentStatus;
  reason?: DaiFailReason;
  coverage: number;
  adSegments: NoteAdSegment[];
  possibleAdSegments: NoteAdSegment[];
  /** Verified continuous show runs on the listener's clock (suppresses feed chapter buttons over show). */
  showRuns: DaiShowRunSpan[];
  attempts: number;
  updatedAt: number;
  failedRerun?: DaiFailedRerun;
}

/** Newer runs that failed over a settled result, which stays in use. */
export interface DaiFailedRerun {
  /** What they tried: the aligner's version, the track, the ad times and the library. */
  edition: string;
  attempts: number;
}

export type AnyDaiAlignmentRecord = DaiAlignmentRecord | DaiTrackAlignmentRecord;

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

interface StoredTrackRow {
  episode_key: string;
  content_hash: string;
  track_sha256: string;
  timeline_digest: string;
  ad_library_sha256: string;
  version: number;
  tier: string;
  status: string;
  reason: string | null;
  coverage: number;
  ad_segments_json: string;
  possible_ad_segments_json: string;
  show_runs_json: string;
  attempts: number;
  updated_at: number;
}

/** Rows kept per table; older ones (files long gone) are dropped as new ones come. */
export const DAI_ALIGNMENT_ROWS_KEPT = 1000;

const STATUSES: ReadonlySet<string> = new Set(['aligned', 'divergent', 'failed']);
const REASONS: ReadonlySet<string> = new Set(['decode', 'budget', 'timeout', 'cancelled']);
const TIERS: ReadonlySet<string> = new Set(['A', 'B']);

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

const TRACK_COLUMNS = `episode_key, content_hash, track_sha256, timeline_digest, ad_library_sha256, version, tier,
  status, reason, coverage, ad_segments_json, possible_ad_segments_json, show_runs_json, attempts, updated_at`;

const UPSERT_TRACK_SQL = `INSERT INTO dai_track_alignments (${TRACK_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(episode_key, content_hash) DO UPDATE SET
    track_sha256 = excluded.track_sha256, timeline_digest = excluded.timeline_digest,
    ad_library_sha256 = excluded.ad_library_sha256, version = excluded.version, tier = excluded.tier,
    status = excluded.status, reason = excluded.reason, coverage = excluded.coverage,
    ad_segments_json = excluded.ad_segments_json, possible_ad_segments_json = excluded.possible_ad_segments_json,
    show_runs_json = excluded.show_runs_json, attempts = excluded.attempts, updated_at = excluded.updated_at
  WHERE NOT (
    excluded.status = 'failed' AND
    dai_track_alignments.version IN (${USABLE_TRACK_VERSIONS_SQL}) AND
    dai_track_alignments.status IN ('aligned', 'divergent')
  )`;

/** Only on the row it belongs to: one deleted or replaced meanwhile must not come back. */
const COUNT_FAILED_RERUN_SQL = `UPDATE dai_track_alignments SET reason = ?, attempts = ?, updated_at = ?
  WHERE episode_key = ? AND content_hash = ? AND version = ? AND track_sha256 = ? AND timeline_digest = ?
    AND ad_library_sha256 = ? AND status = ?`;

const PRUNE_TRACK_SQL = `DELETE FROM dai_track_alignments WHERE rowid IN
  (SELECT rowid FROM dai_track_alignments ORDER BY updated_at DESC LIMIT -1 OFFSET ?)`;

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

function parseShowRuns(json: string): DaiShowRunSpan[] {
  const raw = safeJsonParse<unknown>(json, []);
  if (!Array.isArray(raw)) return [];
  const out: DaiShowRunSpan[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const s = item as Record<string, unknown>;
    if (typeof s.startSec !== 'number' || typeof s.endSec !== 'number') continue;
    if (!Number.isFinite(s.startSec) || !Number.isFinite(s.endSec) || s.startSec < 0 || s.endSec <= s.startSec) continue;
    const reference = parseRunReference(s.reference);
    out.push({ startSec: s.startSec, endSec: s.endSec, ...(reference ? { reference } : {}) });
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

function toTrackRecord(row: StoredTrackRow): DaiTrackAlignmentRecord | null {
  if (!STATUSES.has(row.status) || !TIERS.has(row.tier)) return null;
  // A settled row has no reason of its own, so the column holds what a newer run failed on.
  const failedRerun = row.status !== 'failed' && row.reason ? { edition: row.reason, attempts: row.attempts } : undefined;
  return {
    episodeKey: row.episode_key,
    contentHash: row.content_hash,
    trackSha256: row.track_sha256,
    timelineDigest: row.timeline_digest,
    adLibrarySha256: row.ad_library_sha256,
    version: row.version,
    tier: row.tier as DaiTrackTier,
    status: row.status as DaiAlignmentStatus,
    ...(row.reason && REASONS.has(row.reason) ? { reason: row.reason as DaiFailReason } : {}),
    coverage: row.coverage,
    adSegments: parseSegments(row.ad_segments_json),
    possibleAdSegments: parseSegments(row.possible_ad_segments_json),
    showRuns: parseShowRuns(row.show_runs_json),
    attempts: row.attempts,
    updatedAt: row.updated_at,
    ...(failedRerun ? { failedRerun } : {}),
  };
}

export function isTrackAlignmentRecord(r: AnyDaiAlignmentRecord): r is DaiTrackAlignmentRecord {
  return 'trackSha256' in r;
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

export async function upsertDaiTrackAlignmentRow(db: NotesDatabase, r: DaiTrackAlignmentRecord): Promise<void> {
  await db.runAsync(UPSERT_TRACK_SQL, [
    r.episodeKey,
    r.contentHash,
    r.trackSha256,
    r.timelineDigest,
    r.adLibrarySha256,
    r.version,
    r.tier,
    r.status,
    r.reason ?? null,
    r.coverage,
    JSON.stringify(r.adSegments),
    JSON.stringify(r.possibleAdSegments),
    JSON.stringify(r.showRuns),
    r.attempts,
    r.updatedAt,
  ]);
  await db.runAsync(PRUNE_TRACK_SQL, [DAI_ALIGNMENT_ROWS_KEPT]);
}

/** Counts a newer run that failed beside the settled result `r`, when that is still the file's row. */
export async function countFailedRerun(db: NotesDatabase, r: DaiTrackAlignmentRecord, failed: DaiFailedRerun, now: number): Promise<void> {
  await db.runAsync(COUNT_FAILED_RERUN_SQL, [
    failed.edition,
    failed.attempts,
    now,
    r.episodeKey,
    r.contentHash,
    r.version,
    r.trackSha256,
    r.timelineDigest,
    r.adLibrarySha256,
    r.status,
  ]);
}

export async function selectDaiTrackAlignmentRow(
  db: NotesDatabase,
  episodeKey: string,
  contentHash: string
): Promise<DaiTrackAlignmentRecord | null> {
  const row = await db.getFirstAsync<StoredTrackRow>(
    `SELECT ${TRACK_COLUMNS} FROM dai_track_alignments WHERE episode_key = ? AND content_hash = ?`,
    [episodeKey, contentHash]
  );
  return row ? toTrackRecord(row) : null;
}

/** Removes the aligned ad times of an episode's files; a file found to be another cut stays one. */
export async function deleteAlignedDaiRows(db: NotesDatabase, episodeKey: string): Promise<void> {
  for (const table of ['dai_alignments', 'dai_track_alignments']) {
    await db.runAsync(`DELETE FROM ${table} WHERE episode_key = ? AND status = 'aligned'`, [episodeKey]);
  }
}

/**
 * Keeps an anchor result, then removes the file's full-track one when it is for other ad times
 * than `timelineDigest`: in this order, so the file has one of them whenever the app stops.
 * Whether no full-track verdict is left over it, also when the row was gone before.
 */
export async function saveOverOtherTrackRow(db: NotesDatabase, record: DaiAlignmentRecord, timelineDigest: string): Promise<boolean> {
  await upsertDaiAlignmentRow(db, record);
  await db.runAsync('DELETE FROM dai_track_alignments WHERE episode_key = ? AND content_hash = ? AND timeline_digest <> ?', [
    record.episodeKey,
    record.contentHash,
    timelineDigest,
  ]);
  const left = await selectDaiTrackAlignmentRow(db, record.episodeKey, record.contentHash);
  return !left || left.status === 'failed';
}

/**
 * Every settled v1 verdict (`aligned`, `divergent`) for launch.
 */
export async function selectSettledDaiRows(db: NotesDatabase): Promise<DaiAlignmentRecord[]> {
  const rows = await db.getAllAsync<StoredRow>(
    `SELECT ${COLUMNS} FROM dai_alignments WHERE status IN ('aligned', 'divergent') AND version = ?`,
    [DAI_ALIGN_VERSION]
  );
  return rows.map(toRecord).filter((r): r is DaiAlignmentRecord => r !== null);
}

/**
 * Every settled v2 full-track verdict (`aligned`, `divergent`) for launch.
 */
export async function selectSettledDaiTrackRows(db: NotesDatabase): Promise<DaiTrackAlignmentRecord[]> {
  const rows = await db.getAllAsync<StoredTrackRow>(
    `SELECT ${TRACK_COLUMNS} FROM dai_track_alignments WHERE status IN ('aligned', 'divergent') AND version IN (${USABLE_TRACK_VERSIONS_SQL})`,
    []
  );
  return rows.map(toTrackRecord).filter((r): r is DaiTrackAlignmentRecord => r !== null);
}

/** Feature-flag policy gating which persisted alignment versions/tiers may take effect. */
export interface DaiAlignmentPolicy {
  v2Enabled?: boolean;
  tierBEnabled?: boolean;
}

function isTierBRecord(r: DaiTrackAlignmentRecord): boolean {
  return r.tier === 'B' || r.adLibrarySha256.length > 0;
}

/**
 * Loads settled verdicts for launch (v1 first, v2 second), strictly respecting the v2 and Tier B
 * off switches so disabling either tier immediately stops previously saved rows from activating
 * (Round 1: Astra F5, Neon F2, DeepSeek F4).
 */
export async function selectAllSettledDaiRows(
  db: NotesDatabase,
  policy: DaiAlignmentPolicy = {}
): Promise<AnyDaiAlignmentRecord[]> {
  const v2Enabled = policy.v2Enabled ?? DAI_TRACK_V2_ENABLED;
  const tierBEnabled = policy.tierBEnabled ?? DAI_TIER_B_ENABLED;
  const v1 = await selectSettledDaiRows(db);
  if (!v2Enabled) return v1;
  // Let SQLite read failures propagate so startup does not mistake a failed v2 query for an empty
  // table and authorize unsafe cold-start fallback auto-skips (Round 2, Astra F7).
  const v2 = await selectSettledDaiTrackRows(db);
  const allowedV2 = tierBEnabled ? v2 : v2.filter((r) => !isTierBRecord(r));
  return [...v1, ...allowedV2];
}

/**
 * The player's maps of aligned ad times by episode and file (`alignedFileKey`), as the rows are
 * kept: two episodes can share one file with different cuts' ads (review round 2, Astra F13).
 * `divergentFiles`: files found to be another cut than the server's, where a sampled-hash exact
 * match and same-length fallback auto-skip must not answer (final check Carbon F2; Revision 2).
 */
export interface AlignedAdTimes {
  alignedAdSegmentsByFile: Record<string, NoteAdSegment[]>;
  alignedPossibleAdSegmentsByFile: Record<string, NoteAdSegment[]>;
  divergentFiles: Record<string, true>;
  /** Verified continuous show runs from v2 full-track alignment (absent on v1 rows). */
  alignedShowRunsByFile?: Record<string, DaiShowRunSpan[]>;
  /** Highest settled alignment version applied for each file key (1, or a full-track one). */
  alignedVersionByFile?: Record<string, number>;
}

/** The maps without the aligned ad times of an episode's files (`deleteAlignedDaiRows`). */
export function withoutAlignedFiles(maps: AlignedAdTimes, episodeKey: string): Partial<AlignedAdTimes> {
  const isAligned = (key: string) => key.startsWith(`${episodeKey}|`) && !maps.divergentFiles[key];
  const keep = <T>(map: Record<string, T> = {}): Record<string, T> =>
    Object.fromEntries(Object.entries(map).filter(([key]) => !isAligned(key)));
  return {
    alignedAdSegmentsByFile: keep(maps.alignedAdSegmentsByFile),
    alignedPossibleAdSegmentsByFile: keep(maps.alignedPossibleAdSegmentsByFile),
    alignedShowRunsByFile: keep(maps.alignedShowRunsByFile),
    alignedVersionByFile: keep(maps.alignedVersionByFile),
  };
}

/** The maps with a v1 result in charge of its file, once the full-track result over it is gone. */
export function withV1InCharge(maps: AlignedAdTimes, record: DaiAlignmentRecord): AlignedAdTimes {
  const versions = { ...maps.alignedVersionByFile };
  delete versions[alignedFileKey(record.episodeKey, record.contentHash)];
  return withAlignedRecords({ ...maps, alignedVersionByFile: versions }, [record]);
}

function isSupportedVersion(r: AnyDaiAlignmentRecord): boolean {
  return isTrackAlignmentRecord(r) ? isUsableTrackVersion(r.version) : r.version === DAI_ALIGN_VERSION;
}

/**
 * Applies settled verdicts in one pass with deterministic version precedence:
 * - A `failed` or unsupported-version record changes nothing (never erases v1).
 * - Disabled v2 (`v2Enabled: false`) or disabled Tier B (`tierBEnabled: false`) records are
 *   ignored so off switches immediately stop previously saved rows from taking effect.
 * - A settled v2 (`aligned` or `divergent`) record supersedes v1 for the same file.
 * - A v1 record never downgrades a file that already holds a settled v2 verdict.
 */
export function withAlignedRecords(
  maps: AlignedAdTimes,
  records: readonly AnyDaiAlignmentRecord[],
  policy: DaiAlignmentPolicy = {}
): AlignedAdTimes {
  const v2Enabled = policy.v2Enabled ?? DAI_TRACK_V2_ENABLED;
  const tierBEnabled = policy.tierBEnabled ?? DAI_TIER_B_ENABLED;
  const ads = { ...maps.alignedAdSegmentsByFile };
  const possible = { ...maps.alignedPossibleAdSegmentsByFile };
  const divergent = { ...maps.divergentFiles };
  const showRuns = { ...(maps.alignedShowRunsByFile ?? {}) };
  const versions = { ...(maps.alignedVersionByFile ?? {}) };

  for (const r of records) {
    if (r.status === 'failed' || !isSupportedVersion(r)) continue;
    if (isTrackAlignmentRecord(r)) {
      if (!v2Enabled) continue;
      if (!tierBEnabled && isTierBRecord(r)) continue;
    }
    const key = alignedFileKey(r.episodeKey, r.contentHash);
    const currentVersion = versions[key] ?? 0;
    if (r.version < currentVersion) continue;
    versions[key] = r.version;
    if (r.status === 'aligned') {
      ads[key] = r.adSegments;
      possible[key] = r.possibleAdSegments;
      delete divergent[key];
      if (isTrackAlignmentRecord(r) && r.showRuns.length > 0) {
        showRuns[key] = r.showRuns;
      } else {
        delete showRuns[key];
      }
    } else {
      delete ads[key];
      delete possible[key];
      delete showRuns[key];
      divergent[key] = true;
    }
  }
  return {
    alignedAdSegmentsByFile: ads,
    alignedPossibleAdSegmentsByFile: possible,
    divergentFiles: divergent,
    alignedShowRunsByFile: showRuns,
    alignedVersionByFile: versions,
  };
}

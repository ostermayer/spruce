import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { lookupUpdate } from '../notes/adTimesMaps';
import { upsertAdTimestampsRow } from '../notes/adTimestampRows';
import { createDaiAlignService, DAI_MAX_ATTEMPTS, DaiAlignServiceDeps, DaiLocalFile } from '../notes/daiAlignService';
import {
  countFailedRerun,
  DAI_ALIGNMENT_ROWS_KEPT,
  DAI_TRACK_ALIGN_VERSION,
  DaiAlignmentRecord,
  DaiTrackAlignmentRecord,
  saveOverOtherTrackRow,
  selectAllSettledDaiRows,
  selectSettledDaiRows,
  selectSettledDaiTrackRows,
  selectDaiAlignmentRow,
  selectDaiTrackAlignmentRow,
  upsertDaiAlignmentRow,
  upsertDaiTrackAlignmentRow,
  withAlignedRecords,
} from '../notes/daiAlignmentRows';
import { computeEpisodeKey, lookupAdTimestampsApi, NotesFetchLike } from '../notes/notesModel';
import { migrateNotesDatabase, NOTES_SCHEMA_VERSION, NotesBindValue, NotesDatabase, notesSchemaVersion } from '../notes/notesSchema';
import { DAI_ALIGN_VERSION } from '../playback/daiAlignment';
import { DAI_SPLICE_MARGIN_SEC } from '../playback/daiEdges';
import { decodedWindowFrom, DecodedWindow } from '../playback/daiSearch';
import { encodeFrames } from '../playback/daiFingerprint';
import { alignedFileKey, exactMatchApplies, resolveAlignedContentHash, resolveEpisodeAdSegments } from '../playback/smartSkip';
import { anchorsFor, buildCut, Cut, fakeDecoder, noisy, randomFrames, rng, wireAnchors } from './daiFixtures';

function nodeNotesDatabase(db: DatabaseSync): NotesDatabase {
  return {
    execAsync: async (source) => {
      db.exec(source);
    },
    runAsync: async (source, params) => ({ changes: Number(db.prepare(source).run(...params).changes) }),
    getFirstAsync: async <T>(source: string, params: NotesBindValue[]) => (db.prepare(source).get(...params) as T | undefined) ?? null,
    getAllAsync: async <T>(source: string, params: NotesBindValue[]) => db.prepare(source).all(...params) as T[],
  };
}

const KEY = computeEpisodeKey({ feedUrl: 'https://feeds.example.com/show.xml', guid: 'ep-1' });
const OTHER_KEY = computeEpisodeKey({ feedUrl: 'https://feeds.example.com/show.xml', guid: 'ep-2' });
const HASH = 'a'.repeat(64);
const HASH_2 = 'b'.repeat(64);

function record(overrides: Partial<DaiAlignmentRecord> = {}): DaiAlignmentRecord {
  return {
    episodeKey: KEY,
    contentHash: HASH,
    anchorsId: 'anchors-1',
    version: DAI_ALIGN_VERSION,
    status: 'aligned',
    coverage: 0.93,
    adSegments: [{ startSec: 0, endSec: 75.3, confidence: 0.9, source: 'ai', sponsor: 'Acme' }],
    possibleAdSegments: [{ startSec: 1200.1, endSec: 1230.4, confidence: 0.6, source: 'ai' }],
    attempts: 1,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function trackRecord(overrides: Partial<DaiTrackAlignmentRecord> = {}): DaiTrackAlignmentRecord {
  return {
    episodeKey: KEY,
    contentHash: HASH,
    trackSha256: '1'.repeat(64),
    timelineDigest: '2'.repeat(64),
    adLibrarySha256: '',
    version: DAI_TRACK_ALIGN_VERSION,
    tier: 'A',
    status: 'aligned',
    coverage: 0.97,
    adSegments: [{ startSec: 12.3, endSec: 72.8, confidence: 0.94, source: 'ai', sponsor: 'SponsorCo' }],
    possibleAdSegments: [{ startSec: 1800.4, endSec: 1862.1, confidence: 0.6, source: 'ai' }],
    showRuns: [
      { startSec: 72.8, endSec: 1800.4 },
      { startSec: 1862.1, endSec: 3600 },
    ],
    attempts: 1,
    updatedAt: 1_700_000_000_500,
    ...overrides,
  };
}

describe('Notes database: DAI alignments (schemas 10, 11 and 12)', () => {
  it('rebuilds a test build’s schema-10 table keyed by the sampled audio hash (review round 2, Astra F15)', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    raw.exec(`DROP TABLE dai_alignments;
      CREATE TABLE dai_alignments (episode_key TEXT NOT NULL, audio_hash TEXT NOT NULL, anchors_id TEXT NOT NULL, version INTEGER NOT NULL,
        status TEXT NOT NULL, reason TEXT, coverage REAL NOT NULL DEFAULT 0, ad_segments_json TEXT NOT NULL DEFAULT '[]',
        possible_ad_segments_json TEXT NOT NULL DEFAULT '[]', attempts INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
        PRIMARY KEY (episode_key, audio_hash));
      INSERT INTO dai_alignments (episode_key, audio_hash, anchors_id, version, status, updated_at) VALUES ('k', 'h', 'a', 1, 'aligned', 1);
      PRAGMA user_version = 10;`);
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);
    await upsertDaiAlignmentRow(db, record());
    assert.deepEqual(await selectDaiAlignmentRow(db, KEY, HASH), record());
    assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM dai_alignments').get() as { n: number }).n, 1, 'the old rows are gone');
  });

  it('a new database has the table; a schema-9 one gets it and keeps its rows', async () => {
    const fresh = new DatabaseSync(':memory:');
    await migrateNotesDatabase(nodeNotesDatabase(fresh));
    assert.equal(NOTES_SCHEMA_VERSION, 14);
    const tables = (fresh.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    assert.ok(tables.includes('dai_alignments'));
    assert.ok(tables.includes('dai_track_alignments'));

    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    await upsertAdTimestampsRow(db, { key: KEY, type: 'episodeKey', adSegments: [{ startSec: 1, endSec: 30 }], possibleAdSegments: [], durationSec: 3600, updatedAt: 5 });
    raw.exec('DROP TABLE dai_alignments; DROP TABLE dai_track_alignments; PRAGMA user_version = 9;');
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);
    assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM ad_timestamps_cache').get() as { n: number }).n, 1);
    await upsertDaiAlignmentRow(db, record());
    assert.ok(await selectDaiAlignmentRow(db, KEY, HASH));
    // A step that ran before its version was written runs again without error.
    raw.exec('PRAGMA user_version = 9;');
    await migrateNotesDatabase(db);
    assert.ok(await selectDaiAlignmentRow(db, KEY, HASH));
  });

  it('round-trips a record at 0.1 s, one row per episode and file', async () => {
    const db = nodeNotesDatabase(new DatabaseSync(':memory:'));
    await migrateNotesDatabase(db);
    await upsertDaiAlignmentRow(db, record());
    assert.deepEqual(await selectDaiAlignmentRow(db, KEY, HASH), record());
    await upsertDaiAlignmentRow(db, record({ status: 'divergent', coverage: 0.2, adSegments: [], possibleAdSegments: [], attempts: 2 }));
    const replaced = await selectDaiAlignmentRow(db, KEY, HASH);
    assert.equal(replaced?.status, 'divergent');
    assert.equal(replaced?.attempts, 2);
    await upsertDaiAlignmentRow(db, record({ status: 'failed', reason: 'timeout', contentHash: HASH_2 }));
    assert.equal((await selectDaiAlignmentRow(db, KEY, HASH_2))?.reason, 'timeout');
    assert.equal(await selectDaiAlignmentRow(db, OTHER_KEY, HASH), null);
  });

  it('lists the settled rows (aligned, divergent) of this alignment version for launch, and keeps the newest rows only (review Neon F5; final check, Carbon F2)', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    await upsertDaiAlignmentRow(db, record());
    await upsertDaiAlignmentRow(db, record({ episodeKey: OTHER_KEY, status: 'divergent' }));
    await upsertDaiAlignmentRow(db, record({ contentHash: HASH_2, version: DAI_ALIGN_VERSION - 1 }));
    await upsertDaiAlignmentRow(db, record({ episodeKey: OTHER_KEY, contentHash: HASH_2, status: 'failed', reason: 'budget' }));
    const settled = (await selectSettledDaiRows(db)).map((r) => [r.episodeKey, r.contentHash, r.status]).sort();
    assert.deepEqual(settled, [[KEY, HASH, 'aligned'], [OTHER_KEY, HASH, 'divergent']].sort());
    for (let i = 0; i < DAI_ALIGNMENT_ROWS_KEPT + 5; i += 1) {
      await upsertDaiAlignmentRow(db, record({ contentHash: i.toString(16).padStart(64, '0'), updatedAt: 1_800_000_000_000 + i }));
    }
    assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM dai_alignments').get() as { n: number }).n, DAI_ALIGNMENT_ROWS_KEPT);
    assert.equal(await selectDaiAlignmentRow(db, KEY, HASH), null);
  });

  it('stores v2 dai_track_alignments apart from v1 rows and loads both for deterministic precedence (F13)', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);

    const v1 = record();
    const v2 = trackRecord();
    await upsertDaiAlignmentRow(db, v1);
    await upsertDaiTrackAlignmentRow(db, v2);
    assert.deepEqual(await selectDaiAlignmentRow(db, KEY, HASH), v1, 'v1 row stays intact');
    assert.deepEqual(await selectDaiTrackAlignmentRow(db, KEY, HASH), v2, 'v2 row round-trips with showRuns');

    // A failed v2 run for another file does not erase v1 and is excluded from settled rows.
    await upsertDaiAlignmentRow(db, record({ contentHash: HASH_2 }));
    await upsertDaiTrackAlignmentRow(
      db,
      trackRecord({ contentHash: HASH_2, status: 'failed', reason: 'budget', adSegments: [], possibleAdSegments: [], showRuns: [] })
    );
    assert.equal((await selectSettledDaiTrackRows(db)).length, 1);

    const allSettled = await selectAllSettledDaiRows(db);
    const maps = withAlignedRecords(
      { alignedAdSegmentsByFile: {}, alignedPossibleAdSegmentsByFile: {}, divergentFiles: {} },
      allSettled
    );
    const k1 = alignedFileKey(KEY, HASH);
    const k2 = alignedFileKey(KEY, HASH_2);
    assert.deepEqual(maps.alignedAdSegmentsByFile[k1], v2.adSegments, 'settled v2 supersedes v1');
    assert.deepEqual(maps.alignedShowRunsByFile?.[k1], v2.showRuns);
    assert.equal(maps.alignedVersionByFile?.[k1], DAI_TRACK_ALIGN_VERSION);
    assert.deepEqual(maps.alignedAdSegmentsByFile[k2], v1.adSegments, 'failed v2 keeps working v1 row');
    assert.equal(maps.alignedShowRunsByFile?.[k2], undefined);
    assert.equal(maps.alignedVersionByFile?.[k2], DAI_ALIGN_VERSION);

    // A late v1 verdict never downgrades a settled v2 verdict (aligned or divergent).
    const afterLateV1 = withAlignedRecords(maps, [v1]);
    assert.deepEqual(afterLateV1.alignedAdSegmentsByFile[k1], v2.adSegments);
    assert.equal(afterLateV1.alignedVersionByFile?.[k1], DAI_TRACK_ALIGN_VERSION);

    // A settled v2 divergent verdict supersedes v1 and clears showRuns; late v1 still cannot undo it.
    const v2Div = withAlignedRecords(maps, [
      trackRecord({ status: 'divergent', adSegments: [], possibleAdSegments: [], showRuns: [] }),
    ]);
    assert.equal(v2Div.divergentFiles[k1], true);
    assert.equal(v2Div.alignedAdSegmentsByFile[k1], undefined);
    assert.equal(v2Div.alignedShowRunsByFile?.[k1], undefined);
    const afterLateV1OnDiv = withAlignedRecords(v2Div, [v1]);
    assert.equal(afterLateV1OnDiv.divergentFiles[k1], true);
    assert.equal(afterLateV1OnDiv.alignedAdSegmentsByFile[k1], undefined);

    // Round 1 Astra F5 / Neon F2 / DeepSeek F4: off switches gate persisted v2 and Tier B rows on load & apply.
    const HASH_3 = 'c'.repeat(64);
    const k3 = alignedFileKey(KEY, HASH_3);
    const v1ForTierB = record({ contentHash: HASH_3, adSegments: [{ startSec: 10, endSec: 40, confidence: 0.9, source: 'ai' }] });
    const v2TierB = trackRecord({
      contentHash: HASH_3,
      tier: 'B',
      adLibrarySha256: 'e'.repeat(64),
      adSegments: [{ startSec: 100, endSec: 160, confidence: 0.92, source: 'ai' }],
    });
    await upsertDaiAlignmentRow(db, v1ForTierB);
    await upsertDaiTrackAlignmentRow(db, v2TierB);

    // Default policy (`v2Enabled: true, tierBEnabled: false`): Tier B row is excluded on load and apply; v1 stands.
    const defaultLoaded = await selectAllSettledDaiRows(db);
    assert.equal(defaultLoaded.some((r) => 'tier' in r && r.tier === 'B'), false, 'Tier B rows excluded when tierBEnabled=false');
    const defaultMaps = withAlignedRecords(
      { alignedAdSegmentsByFile: {}, alignedPossibleAdSegmentsByFile: {}, divergentFiles: {} },
      [v1ForTierB, v2TierB]
    );
    assert.deepEqual(defaultMaps.alignedAdSegmentsByFile[k3], v1ForTierB.adSegments, 'Tier B row ignored when off, keeping v1');

    // Disabling v2 (`v2Enabled: false`): ALL v2 rows are excluded on load and apply; v1 stands for k1 too.
    const v2OffLoaded = await selectAllSettledDaiRows(db, { v2Enabled: false, tierBEnabled: false });
    assert.equal(v2OffLoaded.some((r) => 'trackSha256' in r), false, 'all v2 rows excluded when v2Enabled=false');
    const v2OffMaps = withAlignedRecords(
      { alignedAdSegmentsByFile: {}, alignedPossibleAdSegmentsByFile: {}, divergentFiles: {} },
      [v1, v2],
      { v2Enabled: false, tierBEnabled: false }
    );
    assert.deepEqual(v2OffMaps.alignedAdSegmentsByFile[k1], v1.adSegments);
    assert.equal(v2OffMaps.alignedVersionByFile?.[k1], DAI_ALIGN_VERSION);

    // Enabling both (`v2Enabled: true, tierBEnabled: true`): Tier B row loads and applies cleanly.
    const tierBOnLoaded = await selectAllSettledDaiRows(db, { v2Enabled: true, tierBEnabled: true });
    assert.equal(tierBOnLoaded.some((r) => 'tier' in r && r.tier === 'B'), true);
    const tierBOnMaps = withAlignedRecords(
      { alignedAdSegmentsByFile: {}, alignedPossibleAdSegmentsByFile: {}, divergentFiles: {} },
      [v1ForTierB, v2TierB],
      { v2Enabled: true, tierBEnabled: true }
    );
    assert.deepEqual(tierBOnMaps.alignedAdSegmentsByFile[k3], v2TierB.adSegments);
  });

  it('keeps version 2 full-track results in use until a new run replaces them, never by a failed one', async () => {
    const db = nodeNotesDatabase(new DatabaseSync(':memory:'));
    await migrateNotesDatabase(db);
    const maps = { alignedAdSegmentsByFile: {}, alignedPossibleAdSegmentsByFile: {}, divergentFiles: {} };
    const loaded = async () => withAlignedRecords(maps, await selectAllSettledDaiRows(db));
    const other = 'd'.repeat(64);
    await upsertDaiTrackAlignmentRow(db, trackRecord({ version: 2 }));
    await upsertDaiTrackAlignmentRow(db, trackRecord({ version: 2, contentHash: other, status: 'divergent', adSegments: [], possibleAdSegments: [] }));
    await upsertDaiTrackAlignmentRow(db, trackRecord({ status: 'failed', reason: 'budget', adSegments: [], possibleAdSegments: [] }));
    const failedRerun = { edition: 'v3|track|times|', attempts: 2 };
    const row = trackRecord({ version: 2 });
    await countFailedRerun(db, { ...row, timelineDigest: '7'.repeat(64) }, failedRerun, row.updatedAt + 1);
    await countFailedRerun(db, trackRecord({ version: 2, contentHash: 'e'.repeat(64) }), failedRerun, row.updatedAt + 1);
    assert.deepEqual(await selectDaiTrackAlignmentRow(db, KEY, HASH), row, 'the count of another row is dropped');
    assert.equal(await selectDaiTrackAlignmentRow(db, KEY, 'e'.repeat(64)), null, 'and makes no row');
    await countFailedRerun(db, row, failedRerun, row.updatedAt + 1);
    const kept = await selectDaiTrackAlignmentRow(db, KEY, HASH);
    assert.deepEqual(kept, { ...row, attempts: 2, updatedAt: row.updatedAt + 1, failedRerun });
    const before = await loaded();
    assert.equal(before.alignedAdSegmentsByFile[alignedFileKey(KEY, HASH)][0].startSec, 12.3);
    assert.equal(before.divergentFiles[alignedFileKey(KEY, other)], true);
    await upsertDaiTrackAlignmentRow(db, trackRecord({ adSegments: [{ startSec: 20, endSec: 60, source: 'ai' }] }));
    assert.equal((await loaded()).alignedAdSegmentsByFile[alignedFileKey(KEY, HASH)][0].startSec, 20);
    assert.equal((await selectDaiTrackAlignmentRow(db, KEY, HASH))?.failedRerun, undefined);
    await upsertDaiTrackAlignmentRow(db, trackRecord({ version: 1 }));
    assert.deepEqual((await loaded()).alignedAdSegmentsByFile, {}, 'a version before 2 is not used');
  });

  it('Round 2 Astra F7 & F8: selectAllSettledDaiRows propagates v2 query errors and UPSERT_TRACK_SQL never overwrites settled v2 rows with failed', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);

    // Astra F8: SQLite WHERE guard blocks failed upsert over existing settled aligned or divergent v2 row.
    const alignedRow = trackRecord({ status: 'aligned' });
    await upsertDaiTrackAlignmentRow(db, alignedRow);
    await upsertDaiTrackAlignmentRow(
      db,
      trackRecord({ status: 'failed', reason: 'budget', adSegments: [], possibleAdSegments: [], showRuns: [], updatedAt: alignedRow.updatedAt + 100 })
    );
    assert.deepEqual(await selectDaiTrackAlignmentRow(db, KEY, HASH), alignedRow, 'failed row must not overwrite aligned v2 row');

    const divRow = trackRecord({ status: 'divergent', adSegments: [], possibleAdSegments: [], showRuns: [], updatedAt: alignedRow.updatedAt + 200 });
    await upsertDaiTrackAlignmentRow(db, divRow);
    assert.equal((await selectDaiTrackAlignmentRow(db, KEY, HASH))?.status, 'divergent', 'aligned -> divergent transition allowed');
    await upsertDaiTrackAlignmentRow(
      db,
      trackRecord({ status: 'failed', reason: 'timeout', adSegments: [], possibleAdSegments: [], showRuns: [], updatedAt: alignedRow.updatedAt + 300 })
    );
    assert.equal((await selectDaiTrackAlignmentRow(db, KEY, HASH))?.status, 'divergent', 'failed row must not overwrite divergent v2 row');

    // First-time failed insert for a fresh file still persists cleanly.
    await upsertDaiTrackAlignmentRow(
      db,
      trackRecord({ contentHash: HASH_2, status: 'failed', reason: 'budget', adSegments: [], possibleAdSegments: [], showRuns: [] })
    );
    assert.equal((await selectDaiTrackAlignmentRow(db, KEY, HASH_2))?.status, 'failed');

    // Astra F7: v2 query failure propagates instead of returning [] so cold-start hydration stays fail-closed.
    const faultyDb: NotesDatabase = {
      ...db,
      getAllAsync: async <T>(sql: string, params: NotesBindValue[]) => {
        if (sql.includes('dai_track_alignments')) throw new Error('disk read failure');
        return db.getAllAsync<T>(sql, params);
      },
    };
    await assert.rejects(() => selectAllSettledDaiRows(faultyDb), /disk read failure/);
  });
});

describe('DAI alignment rows: an anchor result over a full-track one (ADR-061)', () => {
  it('round 2: keeps the anchor row before the older full-track row goes, and tells who is in charge', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    const older = trackRecord();
    await upsertDaiTrackAlignmentRow(db, older);
    assert.equal(await saveOverOtherTrackRow(db, record(), older.timelineDigest), false, 'the same ad times: v2 stays');
    assert.ok(await selectDaiTrackAlignmentRow(db, KEY, HASH));

    raw.exec('DELETE FROM dai_alignments');
    const full: NotesDatabase = {
      ...db,
      runAsync: async (sql, params) => {
        if (sql.includes('INTO dai_alignments')) throw new Error('disk full');
        return db.runAsync(sql, params);
      },
    };
    await assert.rejects(() => saveOverOtherTrackRow(full, record(), 'newer'));
    assert.ok(await selectDaiTrackAlignmentRow(db, KEY, HASH), 'nothing is lost when the anchor row is not kept');

    for (const again of [false, true]) {
      assert.equal(await saveOverOtherTrackRow(db, record(), 'newer'), true, `row gone before: ${again}`);
      assert.equal(await selectDaiTrackAlignmentRow(db, KEY, HASH), null);
      assert.ok(await selectDaiAlignmentRow(db, KEY, HASH));
    }
  });
});

// --- The service -----------------------------------------------------------------------------

const content = [randomFrames(9375, rng(1)), randomFrames(7000, rng(2))];
const server = buildCut(content, [{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }], rng(3));
const listenerOf = (seed: number): Cut => {
  const cut = buildCut(content, [{ adSec: 40 }, { block: 0 }, { adSec: 45 }, { block: 1 }, { adSec: 30 }], rng(seed));
  return { ...cut, frames: noisy(cut.frames, 0.1, rng(seed + 1)) };
};
const listener = listenerOf(4);
const FILE: DaiLocalFile = { episodeKey: KEY, episodeId: 'ep-1', fileUri: 'file:///downloads/ep-1.mp3', contentHash: HASH };
const FILE_2: DaiLocalFile = { episodeKey: OTHER_KEY, episodeId: 'ep-2', fileUri: 'file:///downloads/ep-2.mp3', contentHash: HASH_2 };
const edition = (anchors = anchorsFor(server)) => ({ episodeKey: KEY, anchors, serverAds: { adSegments: [], possibleAdSegments: [] } });

interface Harness {
  deps: DaiAlignServiceDeps;
  saved: DaiAlignmentRecord[];
  applied: DaiAlignmentRecord[];
  decodes: string[];
  /** The content hash of the file now at each address. */
  hashes: Record<string, string>;
  released: number;
  state: { available: boolean; mayRun: boolean; local: boolean; clockStep: number; maxConcurrent: number };
}

function harness(cut: Cut = listener, stored = new Map<string, DaiAlignmentRecord>()): Harness {
  const decoder = fakeDecoder(cut);
  const h: Harness = {
    saved: [],
    applied: [],
    decodes: [],
    hashes: { [FILE.fileUri]: HASH, [FILE_2.fileUri]: HASH_2 },
    released: 0,
    state: { available: true, mayRun: true, local: true, clockStep: 0, maxConcurrent: 0 },
    deps: null!,
  };
  let clock = 0;
  let running = 0;
  h.deps = {
    now: () => (clock += h.state.clockStep),
    available: () => h.state.available,
    decode: async (fileUri, startSec, durationSec, deadlineMs) => {
      h.decodes.push(fileUri);
      running += 1;
      h.state.maxConcurrent = Math.max(h.state.maxConcurrent, running);
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      return decoder.decode(startSec, durationSec, deadlineMs);
    },
    contentHash: async (fileUri) => h.hashes[fileUri] ?? null,
    load: async (episodeKey, contentHash) => stored.get(`${episodeKey}|${contentHash}`) ?? null,
    save: async (r) => {
      h.saved.push(r);
      stored.set(`${r.episodeKey}|${r.contentHash}`, r);
    },
    apply: (r) => {
      h.applied.push(r);
    },
    isStillLocal: () => h.state.local,
    mayRun: () => h.state.mayRun,
    releaseDecoder: () => {
      h.released += 1;
    },
  };
  return h;
}

describe('DAI alignment service: once per episode and downloaded file', () => {
  it('runs when both the file and the final with anchors are known, and applies an aligned result', async () => {
    const h = harness();
    const service = createDaiAlignService(h.deps);
    service.noteEdition(edition());
    await service.idle();
    assert.equal(h.decodes.length, 0, 'a stream (no file yet) never decodes');
    service.noteFile(FILE);
    await service.idle();
    assert.equal(h.saved.length, 1);
    assert.equal(h.saved[0].status, 'aligned');
    assert.deepEqual(h.applied, h.saved);
    const preRollEnd = listener.ads[0].endSec;
    // The splice found to a few words, the ad ending the splice margin inside it (never past).
    const inside = preRollEnd - h.saved[0].adSegments[0].endSec;
    assert.ok(inside >= DAI_SPLICE_MARGIN_SEC - 0.05 && inside <= DAI_SPLICE_MARGIN_SEC + 0.3, `${inside} s inside`);
    assert.equal(h.released, 1, 'the decoder lets go of the file after the job');
    const decodes = h.decodes.length;
    service.noteFile(FILE);
    service.noteEdition(edition());
    await service.idle();
    assert.equal(h.decodes.length, decodes, 'the same file and anchors never run twice');
  });

  it('round 1: a run whose edition was replaced or forgotten keeps nothing; the new edition runs after it', async () => {
    const other = { ...anchorsFor(server), id: 'other-anchors' };
    for (const next of ['replaced', 'forgotten'] as const) {
      const h = harness();
      const service = createDaiAlignService(h.deps);
      service.noteFile(FILE);
      service.noteEdition(edition());
      while (h.decodes.length === 0) await new Promise((resolve) => setImmediate(resolve));
      if (next === 'replaced') service.noteEdition(edition(other));
      else service.forget(KEY);
      await service.idle();
      assert.deepEqual(h.saved.map((r) => r.anchorsId), next === 'replaced' ? ['other-anchors'] : []);
      assert.deepEqual(h.applied, h.saved);
      service.noteFile(FILE);
      await service.idle();
      assert.equal(h.saved.length, next === 'replaced' ? 1 : 0, 'nothing older is remembered');
    }
  });

  it('round 1: a kept result read as its edition is forgotten is not applied', async () => {
    const stored = new Map([[`${KEY}|${HASH}`, record({ anchorsId: anchorsFor(server).id })]]);
    const h = harness(listener, stored);
    const load = h.deps.load;
    const service = createDaiAlignService({
      ...h.deps,
      load: async (episodeKey, contentHash) => {
        const kept = await load(episodeKey, contentHash);
        service.forget(KEY);
        return kept;
      },
    });
    service.noteFile(FILE);
    service.noteEdition(edition());
    await service.idle();
    assert.deepEqual(h.applied, []);
  });

  it('round 2: the same edition noted again after it was forgotten runs, though the first run was still going', async () => {
    const h = harness();
    const service = createDaiAlignService(h.deps);
    service.noteFile(FILE);
    service.noteEdition(edition());
    while (h.decodes.length === 0) await new Promise((resolve) => setImmediate(resolve));
    // Forgotten, seen by the run, then noted again before the run has ended.
    service.forget(KEY);
    const abandoned = new Promise<void>((resolve) => {
      const release = h.deps.releaseDecoder;
      h.deps.releaseDecoder = () => {
        release();
        h.deps.releaseDecoder = release;
        service.noteEdition(edition());
        resolve();
      };
    });
    await abandoned;
    await service.idle();
    assert.equal(h.saved.length, 1);
    assert.deepEqual(h.applied, h.saved);
  });

  it('round 2: a timeout for new anchors over an older aligned result is tried again, three times in all', async () => {
    const stored = new Map([[`${KEY}|${HASH}`, record({ anchorsId: 'older' })]]);
    const h = harness(listener, stored);
    h.state.clockStep = 60_000;
    const service = createDaiAlignService(h.deps);
    service.noteEdition(edition());
    let runs = 0;
    for (let i = 0; i < 5; i += 1) {
      const released = h.released;
      service.noteFile(FILE);
      await service.idle();
      runs += h.released - released;
    }
    assert.equal(runs, 3);
    assert.deepEqual(h.saved, [], 'the older result stays');
  });

  it('round 1: a failed run for new anchors leaves the older aligned result on the device', async () => {
    const stored = new Map([[`${KEY}|${HASH}`, record({ anchorsId: 'older' })]]);
    const h = harness(listener, stored);
    const service = createDaiAlignService({
      ...h.deps,
      decode: async () => {
        h.decodes.push(FILE.fileUri);
        throw new Error('unreadable');
      },
    });
    service.noteFile(FILE);
    service.noteEdition(edition());
    await service.idle();
    assert.ok(h.decodes.length > 0);
    assert.deepEqual(h.saved, []);
    const runs = h.decodes.length;
    service.noteFile(FILE);
    await service.idle();
    assert.equal(h.decodes.length, runs, 'once a session');
  });

  it('after a restart, a kept result is applied without decoding', async () => {
    const stored = new Map([[`${KEY}|${HASH}`, record({ anchorsId: anchorsFor(server).id })]]);
    const h = harness(listener, stored);
    const service = createDaiAlignService(h.deps);
    service.noteFile(FILE);
    service.noteEdition(edition());
    await service.idle();
    assert.equal(h.decodes.length, 0);
    assert.equal(h.applied.length, 1);
  });

  it('runs again for other anchors, or another download of the episode', async () => {
    const h = harness();
    const service = createDaiAlignService(h.deps);
    service.noteFile(FILE);
    service.noteEdition(edition());
    await service.idle();
    const otherServer = buildCut(content, [{ adSec: 20 }, { block: 0 }, { adSec: 60 }, { block: 1 }], rng(30));
    service.noteEdition(edition(anchorsFor(otherServer)));
    await service.idle();
    assert.equal(h.saved.length, 2);
    // Downloaded again at the same address: another file, found by its content.
    h.hashes[FILE.fileUri] = HASH_2;
    service.noteFile({ ...FILE, contentHash: HASH_2 });
    await service.idle();
    assert.equal(h.saved.length, 3);
    assert.deepEqual(h.saved.map((r) => r.contentHash), [HASH, HASH, HASH_2]);
  });

  it('keeps nothing for a file deleted while its content was hashed again', async () => {
    const h = harness();
    const service = createDaiAlignService(h.deps);
    const realHash = h.deps.contentHash;
    h.deps.contentHash = async (uri) => {
      h.state.local = false;
      return realHash(uri);
    };
    service.noteFile(FILE);
    service.noteEdition(edition());
    await service.idle();
    assert.ok(h.decodes.length > 0);
    assert.equal(h.saved.length + h.applied.length, 0);
  });

  it('keeps nothing when the file was replaced while it ran: its content is no longer the one it started with (review Astra F9, Neon F6)', async () => {
    const h = harness();
    const service = createDaiAlignService(h.deps);
    const realDecode = h.deps.decode;
    h.deps.decode = async (...args) => {
      h.hashes[FILE.fileUri] = HASH_2;
      return realDecode(...args);
    };
    service.noteFile(FILE);
    service.noteEdition(edition());
    await service.idle();
    assert.ok(h.decodes.length > 0);
    assert.equal(h.saved.length + h.applied.length, 0, 'nothing kept under either hash');
    assert.equal(h.released, 1);
  });

  it('never runs without the native decoder, and a divergent file runs once', async () => {
    const none = harness();
    none.state.available = false;
    const s1 = createDaiAlignService(none.deps);
    s1.noteFile(FILE);
    s1.noteEdition(edition());
    await s1.idle();
    assert.equal(none.decodes.length + none.saved.length, 0);

    const otherEpisode = buildCut([randomFrames(9375, rng(70)), randomFrames(7000, rng(71))], [{ adSec: 30 }, { block: 0 }, { block: 1 }], rng(72));
    const stored = new Map<string, DaiAlignmentRecord>();
    const h = harness(otherEpisode, stored);
    const s2 = createDaiAlignService(h.deps);
    s2.noteFile(FILE);
    s2.noteEdition(edition());
    await s2.idle();
    assert.deepEqual(h.saved.map((r) => r.status), ['divergent']);
    // The file is known to be another cut: a sampled-hash exact match no longer answers for it
    // (final check, Carbon F2).
    assert.deepEqual(h.applied.map((r) => r.status), ['divergent']);
    const s3 = createDaiAlignService(h.deps);
    s3.noteFile(FILE);
    s3.noteEdition(edition());
    await s3.idle();
    assert.equal(h.saved.length, 1);
    assert.deepEqual(h.applied.map((r) => r.status), ['divergent', 'divergent'], 'the kept verdict is applied again, without decoding');
  });

  it(`a run that took too long is tried again, ${DAI_MAX_ATTEMPTS} times in all`, async () => {
    const h = harness();
    h.state.clockStep = 1000;
    for (let i = 0; i < DAI_MAX_ATTEMPTS + 1; i += 1) {
      const service = createDaiAlignService(h.deps);
      service.noteFile(FILE);
      service.noteEdition(edition());
      await service.idle();
    }
    assert.deepEqual(
      h.saved.map((r) => [r.status, r.reason, r.attempts]),
      [
        ['failed', 'timeout', 1],
        ['failed', 'timeout', 2],
        ['failed', 'timeout', 3],
      ]
    );
    assert.equal(h.applied.length, 0);
  });

  it('keeps nothing when the app is suspended or the file deleted mid-run; the next trigger runs it', async () => {
    const h = harness();
    const service = createDaiAlignService(h.deps);
    const realDecode = h.deps.decode;
    h.deps.decode = async (...args) => {
      if (h.decodes.length === 2) h.state.mayRun = false;
      return realDecode(...args);
    };
    service.noteFile(FILE);
    service.noteEdition(edition());
    await service.idle();
    assert.equal(h.saved.length + h.applied.length, 0);
    h.state.mayRun = true;
    h.deps.decode = async (...args) => {
      if (h.decodes.length === 6) h.state.local = false;
      return realDecode(...args);
    };
    service.noteFile(FILE);
    await service.idle();
    assert.equal(h.saved.length + h.applied.length, 0);
    h.state.local = true;
    h.deps.decode = realDecode;
    service.noteFile(FILE);
    await service.idle();
    assert.deepEqual(h.saved.map((r) => r.status), ['aligned']);
  });

  it('keeps nothing for a file deleted after its last window was read', async () => {
    const probe = harness();
    const first = createDaiAlignService(probe.deps);
    first.noteFile(FILE);
    first.noteEdition(edition());
    await first.idle();
    const windows = probe.decodes.length;

    const h = harness();
    const service = createDaiAlignService(h.deps);
    const realDecode = h.deps.decode;
    h.deps.decode = async (...args) => {
      const w = await realDecode(...args);
      if (h.decodes.length === windows) h.state.local = false;
      return w;
    };
    service.noteFile(FILE);
    service.noteEdition(edition());
    await service.idle();
    assert.equal(h.decodes.length, windows);
    assert.equal(h.saved.length + h.applied.length, 0);
  });

  it('cancels the native decode it abandons past its deadline (review round 2, Neon F5)', async () => {
    const h = harness();
    let abandoned = 0;
    h.deps.abandonDecode = () => {
      abandoned += 1;
    };
    // The clock moves 1.4 s at each reading: 200 ms are left when the decode starts, and it hangs.
    h.state.clockStep = 1400;
    h.deps.decode = () => new Promise<never>(() => undefined);
    const service = createDaiAlignService(h.deps);
    service.noteFile(FILE);
    service.noteEdition(edition());
    await service.idle();
    assert.equal(abandoned, 1);
    assert.deepEqual(h.saved.map((r) => [r.status, r.reason]), [['failed', 'timeout']]);
  });

  it('runs one job at a time', async () => {
    const h = harness();
    const service = createDaiAlignService(h.deps);
    service.noteFile(FILE);
    service.noteFile(FILE_2);
    service.noteEdition(edition());
    service.noteEdition({ ...edition(), episodeKey: OTHER_KEY });
    await service.idle();
    assert.equal(h.saved.length, 2);
    assert.equal(h.state.maxConcurrent, 1);
  });
});

describe('DAI alignment: the lookup asks for anchors', () => {
  const wire = wireAnchors(server);
  const fetchOf =
    (body: Record<string, unknown>, seen: { body?: Record<string, unknown> }): NotesFetchLike =>
    async (_url, init) => {
      seen.body = JSON.parse(init?.body ?? '{}');
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) };
    };
  const final = { hit: true, matchType: 'episodeKey', adSegments: [{ startSec: 0, endSec: 30 }], durationSec: 3600, daiAnchors: wire };

  it('sends includeAnchors only when asked, and reads anchors with an episode final', async () => {
    const seen: { body?: Record<string, unknown> } = {};
    const asked = await lookupAdTimestampsApi({ episodeKey: KEY, audioHash: HASH, includeAnchors: true, fetchImpl: fetchOf(final, seen) });
    assert.equal(seen.body?.includeAnchors, true);
    assert.equal(asked.daiAnchors?.anchors.length, anchorsFor(server).anchors.length);
    const plain = await lookupAdTimestampsApi({ episodeKey: KEY, fetchImpl: fetchOf(final, seen) });
    assert.equal(seen.body?.includeAnchors, undefined);
    assert.equal(plain.daiAnchors, undefined);
  });

  it('never takes anchors with an exact match, a partial, or a malformed payload', async () => {
    const seen = {};
    const exact = await lookupAdTimestampsApi({ episodeKey: KEY, audioHash: HASH, includeAnchors: true, fetchImpl: fetchOf({ ...final, matchType: 'audioHash' }, seen) });
    assert.equal(exact.daiAnchors, undefined);
    const partial = await lookupAdTimestampsApi({ episodeKey: KEY, includeAnchors: true, fetchImpl: fetchOf({ ...final, partial: true }, seen) });
    assert.equal(partial.daiAnchors, undefined);
    const malformed = await lookupAdTimestampsApi({ episodeKey: KEY, includeAnchors: true, fetchImpl: fetchOf({ ...final, daiAnchors: { ...wire, v: 9 } }, seen) });
    assert.equal(malformed.daiAnchors, undefined);
    assert.equal(malformed.hit, true, 'the ad times themselves still count');
  });

  it("an episode final's update carries its anchors; an exact or partial one never does", async () => {
    const result = await lookupAdTimestampsApi({ episodeKey: KEY, includeAnchors: true, fetchImpl: fetchOf(final, {}) });
    assert.ok(lookupUpdate(KEY, result)?.daiAnchors);
    assert.equal(lookupUpdate(KEY, { ...result, matchType: 'audioHash' }, HASH)?.daiAnchors, undefined);
    assert.equal(lookupUpdate(KEY, { ...result, partial: true })?.daiAnchors, undefined);
  });
});

describe('DAI alignment: Smart Skip treats an aligned result as exact for that file only', () => {
  const empty = { alignedAdSegmentsByFile: {}, alignedPossibleAdSegmentsByFile: {}, divergentFiles: {} };
  const fileKey = alignedFileKey(KEY, HASH);

  it('marks a divergent file, and the newest verdict for a file stands: aligned or divergent (final check, Carbon F2)', () => {
    const divergent = withAlignedRecords(empty, [record({ status: 'divergent', adSegments: [], possibleAdSegments: [] })]);
    assert.deepEqual(divergent.divergentFiles, { [fileKey]: true });
    assert.deepEqual(divergent.alignedAdSegmentsByFile, {});
    const realigned = withAlignedRecords(divergent, [record()]);
    assert.deepEqual(realigned.divergentFiles, {});
    assert.deepEqual(realigned.alignedAdSegmentsByFile, { [fileKey]: record().adSegments });
    const diverged = withAlignedRecords(realigned, [record({ status: 'divergent', adSegments: [], possibleAdSegments: [] })]);
    assert.deepEqual([diverged.alignedAdSegmentsByFile, diverged.alignedPossibleAdSegmentsByFile, diverged.divergentFiles], [{}, {}, { [fileKey]: true }]);
    // A failure proves nothing: the verdict before it stands.
    assert.deepEqual(withAlignedRecords(realigned, [record({ status: 'failed', reason: 'budget' })]), realigned);
  });

  it('lets a sampled-hash exact match answer only for a file neither aligned nor found to be another cut (final check, Carbon F2)', () => {
    assert.equal(exactMatchApplies({ hasExact: true, aligned: false, divergent: false }), true);
    assert.equal(exactMatchApplies({ hasExact: true, aligned: true, divergent: false }), false, 'aligned times win');
    assert.equal(exactMatchApplies({ hasExact: true, aligned: false, divergent: true }), false, 'two cuts can share the sampled bytes');
    assert.equal(exactMatchApplies({ hasExact: false, aligned: false, divergent: false }), false);
  });

  it("puts aligned times under the file's content hash, apart from the server's exact matches, in one pass (review Astra F18)", () => {
    const maps = withAlignedRecords(empty, [
      record(),
      record({ contentHash: HASH_2, status: 'divergent' }),
      record({ contentHash: 'c'.repeat(64), version: DAI_ALIGN_VERSION + 1 }),
    ]);
    assert.deepEqual(maps.alignedAdSegmentsByFile, { [fileKey]: record().adSegments });
    assert.deepEqual(maps.alignedPossibleAdSegmentsByFile, { [fileKey]: record().possibleAdSegments });
    assert.deepEqual(empty.alignedAdSegmentsByFile, {}, 'the maps given are not changed');
    const many = Array.from({ length: 1000 }, (_, i) => record({ contentHash: i.toString(16).padStart(64, '0') }));
    const started = Date.now();
    assert.equal(Object.keys(withAlignedRecords(empty, many).alignedAdSegmentsByFile).length, 1000);
    assert.ok(Date.now() - started < 200);
  });

  it('keeps two episodes that share one file apart: each its own cut’s times (review round 2, Astra F13)', () => {
    const other = record({ episodeKey: OTHER_KEY, adSegments: [{ startSec: 500, endSec: 560, confidence: 0.9, source: 'ai' }] });
    const maps = withAlignedRecords(empty, [record(), other]);
    assert.deepEqual(maps.alignedAdSegmentsByFile[alignedFileKey(KEY, HASH)], record().adSegments);
    assert.deepEqual(maps.alignedAdSegmentsByFile[alignedFileKey(OTHER_KEY, HASH)], other.adSegments);
  });

  it('uses them only while the download whose content was hashed plays (review Carbon F2, Neon F1)', () => {
    const noted = { contentHash: HASH, downloadedAt: 1000 };
    assert.equal(resolveAlignedContentHash({ noted, downloadedAt: 1000, playingLocalFile: true }), HASH);
    assert.equal(resolveAlignedContentHash({ noted, downloadedAt: 1000, playingLocalFile: false }), undefined, 'a stream');
    assert.equal(resolveAlignedContentHash({ noted, downloadedAt: 2000, playingLocalFile: true }), undefined, 'downloaded again, not hashed yet');
    assert.equal(resolveAlignedContentHash({ noted: undefined, downloadedAt: 1000, playingLocalFile: true }), undefined);
  });

  it('auto-skips them at 0.1 s while the downloaded file plays; a stream does not use them', () => {
    const resolved = resolveEpisodeAdSegments({ aiSegments: record().adSegments, possibleAiSegments: record().possibleAdSegments, durationSec: 3600 });
    assert.deepEqual(resolved.autoSkip.map((s) => [s.startSec, s.endSec]), [[0, 75.3]]);
    assert.deepEqual(resolved.possible.map((s) => [s.startSec, s.endSec]), [[1200.1, 1230.4]]);
  });

  it('reads a native window with its phases; a malformed one is an error', () => {
    const phase0 = randomFrames(10, rng(9));
    const phase1 = randomFrames(9, rng(10));
    const w: DecodedWindow = decodedWindowFrom({ startSec: 12.8, phases: [encodeFrames(phase0), encodeFrames(phase1)], fileDurationSec: 3600 });
    assert.deepEqual(w.phases, [phase0, phase1]);
    assert.equal(decodedWindowFrom({ startSec: 0, phases: [''], fileDurationSec: 1 }).phases[0].length, 0);
    assert.throws(() => decodedWindowFrom({ startSec: 0, phases: ['A'], fileDurationSec: 1 }));
    assert.throws(() => decodedWindowFrom({ startSec: 0, phases: [], fileDurationSec: 1 }));
  });
});

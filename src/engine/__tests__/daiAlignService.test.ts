import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { alignedAdTimesPatch, AdTimesMaps, lookupUpdate } from '../notes/adTimesMaps';
import { upsertAdTimestampsRow } from '../notes/adTimestampRows';
import { createDaiAlignService, DAI_MAX_ATTEMPTS, DaiAlignServiceDeps, DaiLocalFile } from '../notes/daiAlignService';
import {
  DAI_ALIGNMENT_ROWS_KEPT,
  DaiAlignmentRecord,
  selectAlignedDaiRows,
  selectDaiAlignmentRow,
  upsertDaiAlignmentRow,
} from '../notes/daiAlignmentRows';
import { computeEpisodeKey, lookupAdTimestampsApi, NotesFetchLike } from '../notes/notesModel';
import { migrateNotesDatabase, NOTES_SCHEMA_VERSION, NotesBindValue, NotesDatabase, notesSchemaVersion } from '../notes/notesSchema';
import { DAI_ALIGN_VERSION, DAI_EDGE_SAFETY_SEC } from '../playback/daiAlignment';
import { decodedWindowFrom, DecodedWindow } from '../playback/daiSearch';
import { encodeFrames } from '../playback/daiFingerprint';
import { resolveEpisodeAdSegments, resolveExactAudioHash } from '../playback/smartSkip';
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
    audioHash: HASH,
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

describe('Notes database: DAI alignments (schema 10)', () => {
  it('a new database has the table; a schema-9 one gets it and keeps its rows', async () => {
    const fresh = new DatabaseSync(':memory:');
    await migrateNotesDatabase(nodeNotesDatabase(fresh));
    assert.equal(NOTES_SCHEMA_VERSION, 10);
    const tables = (fresh.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    assert.ok(tables.includes('dai_alignments'));

    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    await upsertAdTimestampsRow(db, { key: KEY, type: 'episodeKey', adSegments: [{ startSec: 1, endSec: 30 }], possibleAdSegments: [], durationSec: 3600, updatedAt: 5 });
    raw.exec('DROP TABLE dai_alignments; PRAGMA user_version = 9;');
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), 10);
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
    await upsertDaiAlignmentRow(db, record({ status: 'failed', reason: 'timeout', audioHash: HASH_2 }));
    assert.equal((await selectDaiAlignmentRow(db, KEY, HASH_2))?.reason, 'timeout');
    assert.equal(await selectDaiAlignmentRow(db, OTHER_KEY, HASH), null);
  });

  it('lists only aligned rows for launch, and keeps the newest rows only', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    await upsertDaiAlignmentRow(db, record());
    await upsertDaiAlignmentRow(db, record({ episodeKey: OTHER_KEY, status: 'divergent' }));
    assert.deepEqual((await selectAlignedDaiRows(db)).map((r) => r.episodeKey), [KEY]);
    for (let i = 0; i < DAI_ALIGNMENT_ROWS_KEPT + 5; i += 1) {
      await upsertDaiAlignmentRow(db, record({ audioHash: i.toString(16).padStart(64, '0'), updatedAt: 1_800_000_000_000 + i }));
    }
    assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM dai_alignments').get() as { n: number }).n, DAI_ALIGNMENT_ROWS_KEPT);
    assert.equal(await selectDaiAlignmentRow(db, KEY, HASH), null);
  });
});

// --- The service -----------------------------------------------------------------------------

const content = [randomFrames(9375, rng(1)), randomFrames(7000, rng(2))];
const server = buildCut(content, [{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }], rng(3));
const listenerOf = (seed: number): Cut => {
  const cut = buildCut(content, [{ adSec: 75 }, { block: 0 }, { adSec: 45 }, { block: 1 }, { adSec: 30 }], rng(seed));
  return { ...cut, frames: noisy(cut.frames, 0.1, rng(seed + 1)) };
};
const listener = listenerOf(4);
const FILE: DaiLocalFile = { episodeKey: KEY, episodeId: 'ep-1', fileUri: 'file:///downloads/ep-1.mp3', audioHash: HASH };
const edition = (anchors = anchorsFor(server)) => ({ episodeKey: KEY, anchors, serverAds: { adSegments: [], possibleAdSegments: [] } });

interface Harness {
  deps: DaiAlignServiceDeps;
  saved: DaiAlignmentRecord[];
  applied: DaiAlignmentRecord[];
  decodes: string[];
  state: { available: boolean; mayRun: boolean; local: boolean; clockStep: number; maxConcurrent: number };
}

function harness(cut: Cut = listener, stored = new Map<string, DaiAlignmentRecord>()): Harness {
  const decoder = fakeDecoder(cut);
  const h: Harness = {
    saved: [],
    applied: [],
    decodes: [],
    state: { available: true, mayRun: true, local: true, clockStep: 0, maxConcurrent: 0 },
    deps: null!,
  };
  let clock = 0;
  let running = 0;
  h.deps = {
    now: () => (clock += h.state.clockStep),
    available: () => h.state.available,
    decode: async (fileUri, startSec, durationSec) => {
      h.decodes.push(fileUri);
      running += 1;
      h.state.maxConcurrent = Math.max(h.state.maxConcurrent, running);
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      return decoder.decode(startSec, durationSec);
    },
    load: async (episodeKey, audioHash) => stored.get(`${episodeKey}|${audioHash}`) ?? null,
    save: async (r) => {
      h.saved.push(r);
      stored.set(`${r.episodeKey}|${r.audioHash}`, r);
    },
    apply: (r) => {
      h.applied.push(r);
    },
    isStillLocal: () => h.state.local,
    mayRun: () => h.state.mayRun,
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
    assert.ok(Math.abs(h.saved[0].adSegments[0].endSec - (75 - DAI_EDGE_SAFETY_SEC)) <= 0.1);
    const decodes = h.decodes.length;
    service.noteFile(FILE);
    service.noteEdition(edition());
    await service.idle();
    assert.equal(h.decodes.length, decodes, 'the same file and anchors never run twice');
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
    service.noteFile({ ...FILE, audioHash: HASH_2 });
    await service.idle();
    assert.equal(h.saved.length, 3);
    assert.deepEqual(h.saved.map((r) => r.audioHash), [HASH, HASH, HASH_2]);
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
    assert.equal(h.applied.length, 0, 'a divergent result changes nothing');
    const s3 = createDaiAlignService(h.deps);
    s3.noteFile(FILE);
    s3.noteEdition(edition());
    await s3.idle();
    assert.equal(h.saved.length, 1);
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

  it('runs one job at a time', async () => {
    const h = harness();
    const service = createDaiAlignService(h.deps);
    service.noteFile(FILE);
    service.noteFile({ ...FILE, episodeKey: OTHER_KEY, episodeId: 'ep-2', audioHash: HASH_2 });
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
  const maps = (): AdTimesMaps => ({
    exactAdSegmentsByAudioHash: {},
    exactPossibleAdSegmentsByAudioHash: {},
    adSegmentsByKey: {},
    possibleAdSegmentsByKey: {},
    adDurationSecByKey: {},
  });

  it('puts aligned times under the file hash, never over a server exact match', () => {
    const patch = alignedAdTimesPatch(maps(), record(), false);
    assert.deepEqual(patch?.exactAdSegmentsByAudioHash?.[HASH], record().adSegments);
    assert.deepEqual(patch?.exactPossibleAdSegmentsByAudioHash?.[HASH], record().possibleAdSegments);
    assert.equal(alignedAdTimesPatch(maps(), record(), true), null);
    assert.equal(alignedAdTimesPatch(maps(), record({ audioHash: 'not-a-hash' }), false), null);
  });

  it('auto-skips them at 0.1 s while the downloaded file plays; a stream does not use them', () => {
    const resolved = resolveEpisodeAdSegments({ aiSegments: record().adSegments, possibleAiSegments: record().possibleAdSegments, durationSec: 3600 });
    assert.deepEqual(resolved.autoSkip.map((s) => [s.startSec, s.endSec]), [[0, 75.3]]);
    assert.deepEqual(resolved.possible.map((s) => [s.startSec, s.endSec]), [[1200.1, 1230.4]]);
    assert.equal(resolveExactAudioHash({ hashByEpisodeId: HASH, playingLocalFile: true }), HASH);
    assert.equal(resolveExactAudioHash({ hashByEpisodeId: HASH, playingLocalFile: false }), undefined);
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

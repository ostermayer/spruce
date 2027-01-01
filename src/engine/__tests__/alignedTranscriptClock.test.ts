import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  DAI_TRACK_ALIGN_VERSION,
  DaiShowRunSpan,
  DaiTrackAlignmentRecord,
  selectDaiTrackAlignmentRow,
  upsertDaiTrackAlignmentRow,
  withAlignedRecords,
} from '../notes/daiAlignmentRows';
import { extractShowRuns } from '../notes/daiTrackService';
import { normalizeAdSegments } from '../notes/notesModel';
import { migrateNotesDatabase, NotesBindValue, NotesDatabase } from '../notes/notesSchema';
import { alignedTranscriptClock, RunReference, TranscriptCut } from '../playback/alignedTranscriptClock';
import { alignDaiTrack } from '../playback/daiTrack';
import { alignedFileKey, resolveAlignedAdSegments } from '../playback/smartSkip';
import {
  activeRow,
  IDENTITY_CLOCK,
  noteTranscriptClock,
  publisherTranscriptClock,
  toPlayingSec,
  TranscriptClock,
  transcriptLines,
} from '../playback/transcriptFollow';
import { buildCut, Cut, CutPart, framesFor, randomFrames, rng, trackFixture } from './daiFixtures';

const TRACK_SEC = 1000;
/** A stored run: its place in the transcript, and how much later this file has it. */
const run = (startSec: number, endSec: number, offsetSec: number, over: Partial<RunReference> = {}): DaiShowRunSpan => ({
  startSec: startSec + offsetSec,
  endSec: endSec + offsetSec,
  reference: { startSec, endSec, offsetSec, driftSec: 0, trackSec: TRACK_SEC, ...over },
});
/** A note of the same cut: its ads are what the runs leave out. */
const noteOf = (runs: readonly DaiShowRunSpan[]) => {
  const edges = [0, ...runs.flatMap(({ reference }) => (reference ? [reference.startSec, reference.endSec] : [])), TRACK_SEC];
  const adSegments = [];
  for (let i = 0; i < edges.length; i += 2) adSegments.push({ startSec: edges[i], endSec: edges[i + 1] });
  return { measuredDurationSec: TRACK_SEC, adSegments };
};
const clockOf = (...runs: DaiShowRunSpan[]) => alignedTranscriptClock(runs, noteOf(runs));
const mapped = (clock: TranscriptClock | null, lines: number[]) => lines.map((sec) => toPlayingSec(clock!, sec));

describe('a transcript clock from the alignment', () => {
  // Ads of 60 s before, 30 s between and 40 s after; the server's copy has 20 s in the middle.
  const two = [run(0, 400, 60), run(420, 1000, 70)];
  const lines = transcriptLines([0, 390, 420, 990]);

  it('moves each line by its own run, and keeps the last line through every ad', () => {
    const clock = clockOf(...two)!;
    assert.deepEqual(mapped(clock, [0, 390, 420, 990]), [60, 450, 490, 1060]);
    const row = (sec: number) => activeRow(lines, clock, sec);
    assert.equal(row(30), -1, 'the ad before the show');
    assert.deepEqual([60, 455, 475, 489, 490, 1061, 1100].map(row), [0, 1, 1, 1, 2, 3, 3]);
  });

  it('finds the line again after seeks across a gap in both directions', () => {
    const clock = clockOf(...two)!;
    assert.deepEqual([1065, 100, 475, 1065, 475, 451].map((sec) => activeRow(lines, clock, sec)), [3, 0, 1, 3, 1, 1]);
  });

  it('takes three runs, one after an unsold slot', () => {
    const clock = clockOf(run(0, 300, 0), run(330, 600, -30), run(600, 1000, 15))!;
    assert.deepEqual(mapped(clock, [299, 330, 599, 600, 999]), [299, 300, 569, 615, 1014]);
    assert.equal(toPlayingSec(clock, 315), null, 'the server’s own ad is in no run');
  });

  it('never shows the next run’s line before the ad', () => {
    const clock = clockOf(run(0, 500, 0), run(500, 1000, 30))!;
    for (const sec of [499.85, 499.95, 500, 529.8]) assert.equal(activeRow(transcriptLines([0, 500]), clock, sec), 0);
    assert.equal(activeRow(transcriptLines([0, 500]), clock, 530), 1);
  });

  it('refuses runs that are reversed or overlap in either clock', () => {
    assert.equal(clockOf(two[1], two[0]), null);
    assert.equal(clockOf(run(500, 900, 0), run(0, 400, 1000)), null, 'reversed in the transcript only');
    assert.equal(clockOf(run(0, 400, 0), run(395, 900, 60)), null, 'overlap in the transcript');
    assert.equal(clockOf(run(0, 400, 0), run(440, 900, -50)), null, 'overlap in the file');
  });

  it('ends a run where the next starts when a whole-second cue makes them touch', () => {
    const clock = clockOf(run(0, 400, 0), run(430, 1000, -30.6))!;
    assert.ok(Math.abs(clock.spans[0].lengthSec - 399.4) < 1e-9);
    assert.ok(Math.abs(toPlayingSec(clock, 430)! - 399.4) < 1e-9);
  });

  it('drops a run whose start and end disagree, and has no clock when none is left', () => {
    const clock = clockOf(run(0, 400, 60), run(420, 700, 70, { driftSec: 0.6 }), run(700, 1000, 80))!;
    assert.deepEqual(mapped(clock, [100, 500, 800]), [160, null, 880]);
    assert.equal(clockOf(run(0, 400, 60, { driftSec: 0.6 })), null);
  });

  it('ignores a replayed stretch, and refuses an old row and another cut’s reference', () => {
    const replay = { startSec: 462, endSec: 485 };
    assert.deepEqual(clockOf(two[0], replay, two[1]), clockOf(...two));
    assert.equal(alignedTranscriptClock(two.map(({ startSec, endSec }) => ({ startSec, endSec })), noteOf(two)), null);
    assert.ok(alignedTranscriptClock(two, { ...noteOf(two), measuredDurationSec: TRACK_SEC + 2 }));
    for (const measuredDurationSec of [TRACK_SEC + 2.1, 900, undefined]) {
      assert.equal(alignedTranscriptClock(two, { ...noteOf(two), measuredDurationSec }), null);
    }
  });

  it('refuses a reference of the note’s length whose ads are not where the note has them', () => {
    const clock = (ads: Partial<TranscriptCut>, runs = two) =>
      alignedTranscriptClock(runs, { measuredDurationSec: TRACK_SEC, ...ads });
    const at = (startSec: number, endSec: number) => [{ startSec, endSec }];
    assert.ok(clock({ adSegments: at(400, 420) }));
    assert.ok(clock({ adSegments: [], possibleAdSegments: at(400, 420) }), 'a possible ad counts');
    assert.ok(clock({ adSegments: at(400, 410), possibleAdSegments: at(405, 412) }), 'mostly, each second once');
    assert.equal(clock({ adSegments: at(400, 409), possibleAdSegments: at(400, 409) }), null);
    for (const ads of [{}, { adSegments: [] }, { adSegments: at(0, 20) }, { adSegments: at(415, 435) }]) {
      assert.equal(clock(ads), null);
    }
    // Before the first run and after the last one.
    const inner = [run(90, 900, 60)];
    assert.ok(clock({ adSegments: [...at(0, 90), ...at(900, 1000)] }, inner));
    assert.equal(clock({ adSegments: at(0, 90) }, inner), null);
    assert.equal(clock({ adSegments: at(900, 1000) }, inner), null);
    // Rounded cues leave a few seconds, and a run without one offset is show all the same.
    assert.ok(clock({}, [run(4, 400, 60), run(404.9, 996, 70)]));
    assert.ok(clock({}, [run(0, 400, 60), run(400, 700, 70, { driftSec: 0.6 }), run(700, 1000, 80)]));
  });
});

describe('which clock a note gets', () => {
  const runs = [run(0, 400, 60), run(420, 1000, 70)];
  const clock = (over: Partial<Parameters<typeof noteTranscriptClock>[0]> = {}) =>
    noteTranscriptClock({ playingSec: 1100, otherCut: false, ...noteOf(runs), alignedRuns: runs, ...over });

  it('is the alignment’s for a file of another length, but never for a vetoed or unmeasured one', () => {
    assert.equal(clock()?.spans.length, 2);
    assert.equal(clock({ otherCut: true }), null);
    assert.equal(clock({ playingSec: undefined }), null);
    assert.equal(clock({ alignedRuns: undefined }), null);
  });

  it('is the alignment’s also at the same length when an ad moved, and else the identity', () => {
    const moved = [run(0, 400, 0), run(420, 1000, 20)];
    assert.equal(clock({ playingSec: TRACK_SEC, alignedRuns: moved })?.spans.length, 2);
    assert.equal(clock({ playingSec: TRACK_SEC, alignedRuns: [run(0, 400, 0.03), run(420, 1000, 0)] }), IDENTITY_CLOCK);
    assert.equal(clock({ playingSec: TRACK_SEC, alignedRuns: [{ startSec: 0, endSec: 400 }] }), IDENTITY_CLOCK);
  });

  it('is never the alignment’s for a publisher transcript', () => {
    const cues = [{ startMs: 0, endMs: 1000 }, { startMs: 2000, endMs: 1_000_000 }];
    assert.equal(publisherTranscriptClock({ cues, playingSec: 1100, otherCut: false, alignedRuns: runs }), null);
  });
});

// From the aligner itself, through the table and the maps, to the marked line.

const KEY = 'episode';
const HASH = 'a'.repeat(64);
const show = [180, 180, 100].map((sec, i) => randomFrames(framesFor(sec), rng(20 + i)));
const cut = (...parts: CutPart[]) => buildCut(show, parts, rng(52));

function database(): NotesDatabase {
  const db = new DatabaseSync(':memory:');
  return {
    execAsync: async (source) => void db.exec(source),
    runAsync: async (source, params) => ({ changes: Number(db.prepare(source).run(...params).changes) }),
    getFirstAsync: async <T>(source: string, params: NotesBindValue[]) => (db.prepare(source).get(...params) as T | undefined) ?? null,
    getAllAsync: async <T>(source: string, params: NotesBindValue[]) => db.prepare(source).all(...params) as T[],
  };
}

async function storedRecord(reference: Cut, local: Cut): Promise<DaiTrackAlignmentRecord> {
  const result = await alignDaiTrack(trackFixture(reference, local));
  assert.equal(result.status, 'aligned');
  const spans = (action: string) =>
    result.gaps.filter((g) => g.action === action).map(({ startSec, endSec }) => ({ startSec, endSec, source: 'ai' as const, confidence: 0.92 }));
  const db = database();
  await migrateNotesDatabase(db);
  const record: DaiTrackAlignmentRecord = {
    episodeKey: KEY, contentHash: HASH, trackSha256: '1', timelineDigest: '2', adLibrarySha256: '',
    version: DAI_TRACK_ALIGN_VERSION, tier: 'A', status: 'aligned', coverage: result.coverage,
    adSegments: spans('auto'), possibleAdSegments: spans('button'),
    showRuns: extractShowRuns(result, reference.durationSec), attempts: 1, updatedAt: 1,
  };
  await upsertDaiTrackAlignmentRow(db, record);
  const stored = await selectDaiTrackAlignmentRow(db, KEY, HASH);
  assert.deepEqual(stored, record);
  return stored!;
}

const withoutReference = (record: DaiTrackAlignmentRecord): DaiTrackAlignmentRecord => ({
  ...record,
  showRuns: record.showRuns.map(({ startSec, endSec }) => ({ startSec, endSec })),
});
const mapsOf = (record: DaiTrackAlignmentRecord) =>
  withAlignedRecords({ alignedAdSegmentsByFile: {}, alignedPossibleAdSegmentsByFile: {}, divergentFiles: {} }, [record]);

const ad = (adSec: number, seed: number) => ({ adSec, seed });
const [a, b, c] = [{ block: 0 }, { block: 1 }, { block: 2 }];
const CASES: { name: string; reference: Cut; local: Cut; blocks: number[] }[] = [
  { name: 'ads before, between and after', blocks: [0, 1],
    reference: cut(a, ad(30, 1), b), local: cut(ad(45, 2), a, ad(60, 3), b, ad(32, 4)) },
  { name: 'three runs', blocks: [0, 2, 1],
    reference: cut(a, ad(30, 1), c, ad(25, 2), b), local: cut(a, ad(45, 3), c, ad(70, 4), b) },
  { name: 'an unsold slot', blocks: [0, 2, 1],
    reference: cut(a, ad(30, 1), c, b), local: cut(a, c, ad(32, 2), b) },
];

describe('from a real alignment to the marked line', () => {
  for (const { name, reference, local, blocks } of CASES) {
    it(name, async () => {
      const record = await storedRecord(reference, local);
      const clock = noteTranscriptClock({
        playingSec: local.durationSec, otherCut: false, measuredDurationSec: reference.durationSec,
        adSegments: normalizeAdSegments(reference.ads, reference.durationSec),
        alignedRuns: mapsOf(record).alignedShowRunsByFile![alignedFileKey(KEY, HASH)],
      });
      assert.ok(clock);
      // A line at each block's start and every 10 s after it, as the server's copy has them.
      const starts: number[] = [];
      const plays: number[] = [];
      for (const block of blocks) {
        const [from, to] = [reference.blocks[block], local.blocks[block]];
        for (let sec = 0; sec < from.endSec - from.startSec - 2; sec += 10) {
          starts.push(from.startSec + sec);
          plays.push(to.startSec + sec);
        }
      }
      const lines = transcriptLines(starts);
      starts.forEach((start, i) => {
        const tapped = toPlayingSec(clock, start);
        assert.ok(tapped !== null && Math.abs(tapped - plays[i]) < 0.15, `line ${i}: ${tapped} for ${plays[i]}`);
        assert.equal(activeRow(lines, clock, tapped), i, `tapped line ${i}`);
        assert.equal(activeRow(lines, clock, plays[i] + 1), i, `line ${i} playing`);
      });
      for (const gap of local.ads) {
        const before = plays.filter((sec) => sec < gap.startSec).length - 1;
        assert.equal(activeRow(lines, clock, (gap.startSec + gap.endSec) / 2), before, 'during an ad');
      }
    });

    it(`${name}: Smart Skip reads the same as without the reference`, async () => {
      const record = await storedRecord(reference, local);
      assert.ok(record.showRuns.some((r) => r.reference));
      const skips = (from: DaiTrackAlignmentRecord) => {
        const { alignedShowRunsByFile, ...maps } = mapsOf(from);
        const key = alignedFileKey(KEY, HASH);
        const chapters = [0, 100, 200, 300].map((sec, i) => ({ id: `${i}`, startMs: sec * 1000, title: i % 2 ? 'Sponsor: Acme' : 'Talk' }));
        const resolved = resolveAlignedAdSegments({
          adSegments: maps.alignedAdSegmentsByFile[key], possibleAdSegments: maps.alignedPossibleAdSegmentsByFile[key],
          verifiedShowRuns: alignedShowRunsByFile![key], chapters: chapters as never, durationSec: local.durationSec,
        });
        return JSON.stringify({
          maps, resolved, runs: alignedShowRunsByFile![key].map(({ startSec, endSec }) => ({ startSec, endSec })),
        });
      };
      assert.equal(skips(record), skips(withoutReference(record)));
    });
  }

  it('refuses a real alignment to a later copy of the note’s length with its ad elsewhere', async () => {
    const [noteCut, laterCopy] = [cut(ad(60, 1), a, b), cut(a, ad(60, 2), b)];
    const local = cut(a, ad(90, 3), b);
    const record = await storedRecord(laterCopy, local);
    const clockFor = (made: Cut) => noteTranscriptClock({
      playingSec: local.durationSec, otherCut: false, measuredDurationSec: made.durationSec,
      adSegments: normalizeAdSegments(made.ads, made.durationSec), alignedRuns: record.showRuns,
    });
    assert.equal(noteCut.durationSec, laterCopy.durationSec);
    assert.ok(clockFor(laterCopy));
    assert.equal(clockFor(noteCut), null);
  });

  it('reads a malformed reference as none and keeps the run for Smart Skip', async () => {
    const db = database();
    await migrateNotesDatabase(db);
    const record = await storedRecord(CASES[0].reference, CASES[0].local);
    for (const bad of [null, 'x', {}, { ...record.showRuns[0].reference, offsetSec: null }, { ...record.showRuns[0].reference, endSec: -1 }]) {
      const showRuns = record.showRuns.map((r) => ({ ...r, reference: bad })) as never;
      await upsertDaiTrackAlignmentRow(db, { ...record, showRuns });
      assert.deepEqual((await selectDaiTrackAlignmentRow(db, KEY, HASH))?.showRuns, withoutReference(record).showRuns);
    }
  });
});

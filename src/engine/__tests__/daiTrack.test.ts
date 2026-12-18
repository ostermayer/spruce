import assert from 'node:assert/strict';
import { it } from 'node:test';
import { alignDaiTrack, TrackInput } from '../playback/daiTrack';
import { DAI_FP_HOP_SEC as H } from '../playback/daiFingerprint';
import { resolveAlignedAdSegments } from '../playback/smartSkip';
import { buildCut, Cut, CutPart, framesFor, noisy, randomFrames, rng } from './daiFixtures';

const show = [180, 180, 100, 8, 22, 45].map((sec, i) => randomFrames(framesFor(sec), rng(20 + i)));
const a = { block: 0 }, b = { block: 1 }, c = { block: 2 };
const ad = (adSec: number, seed = 234) => ({ adSec, seed });
const cut = (...parts: CutPart[]) => buildCut(show, parts, rng(52));

function fixture(ref: Cut, local: Cut, phase = 0): TrackInput {
  const words = ref.frames;
  const quiet = ref.quiet ?? new Uint8Array(words.length);
  const good = noisy(local.frames, 0.08, rng(567));
  const other = randomFrames(good.length, rng(89));
  return {
    reference: { words, quiet, active: quiet.map(q => 1 - q), durationSec: ref.durationSec, ads: ref.ads, possibleAds: [] },
    maxDecodedSec: 4000, maxWallMs: 30000, shouldStop: () => false, now: () => 0,
    decode: async (startSec, durationSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durationSec + 1e-8) / H) - 2;
      const phases = [0, 1].map(p => (phase === p ? good : other).slice(k, k + n));
      const mask = local.quiet?.slice(k, k + n) ?? new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: local.durationSec, phases, quiet: [mask, mask] };
    },
  };
}

async function aligned(input: TrackInput) {
  const result = await alignDaiTrack(input);
  assert.equal(result.status, 'aligned', JSON.stringify(result));
  return result;
}

const actions = (result: Awaited<ReturnType<typeof aligned>>) => result.gaps.filter(g => g.action !== 'none');

// Tier A separates evidence for timing from permission to skip

it('an added 90 s interview and an ad with the same flanks both stay manual', async () => {
  for (const insert of [ad(90), { block: 2, toSec: 90 }]) {
    const local = cut(a, insert, b);
    const result = await aligned(fixture(cut(a, b), local));
    assert.equal(result.runs.length, 2);
    assert.ok(result.coverage > 0.98);
    const [gap] = actions(result);
    assert.equal(gap.kind, 'listenerOnlyInsertion');
    assert.equal(gap.action, 'button');
    assert.ok(gap.startSec > 180 && gap.endSec < 270.1);
  }
});

it('inspects a known slot even with identical ads, equal swaps or a half-hop phase', async () => {
  for (const seed of [234, 598]) {
    const result = await aligned(fixture(cut(a, ad(30), b), cut(a, ad(30, seed), b), 1));
    const [gap] = actions(result);
    assert.equal(gap.kind, 'knownSlotAd');
    assert.equal(gap.action, 'auto');
    assert.ok(gap.startSec > 180 && gap.endSec < 210.1);
    assert.ok(result.runs.every(r => r.start.reliable && r.end.reliable));
  }
});

it('checks both ends and keeps an added cold open and extra credits manual', async () => {
  const local = cut(ad(45), a, b, ad(32));
  const result = await aligned(fixture(cut(a, b), local));
  assert.deepEqual(actions(result).map(g => g.action), ['button', 'button']);
  assert.equal(actions(result)[0].startSec, 0);
});

it('keeps the outer +15 ceiling and the 360/900 limits on raw spans', async () => {
  const ref = cut(ad(20), a, ad(40), b, ad(20));
  const result = await aligned(fixture(ref, cut(ad(30, 5), a, ad(361, 7), b, ad(38, 9))));
  assert.deepEqual(actions(result).map(g => g.action), ['auto', 'button', 'button']);
  const long = await aligned(fixture(cut(a, b), cut(a, ad(901), b)));
  assert.equal(actions(long).length, 0);
});

it('no promotion from possible ads or short gaps', async () => {
  const input = fixture(cut(a, ad(22), b), cut(a, ad(35, 6), b));
  input.reference.possibleAds = input.reference.ads;
  input.reference.ads = [];
  assert.equal(actions(await aligned(input)).length, 0);
  assert.equal(actions(await aligned(fixture(cut(a, b), cut(a, ad(9), b)))).length, 0);
});

it('handles more than one splice and keeps the player inside each ad', async () => {
  const local = cut(a, ad(62, 55), c, ad(45, 77), b);
  const result = await aligned(fixture(cut(a, ad(30), c, ad(25), b), local));
  const adSegments = actions(result).filter(g => g.action === 'auto').map(g => ({ ...g, confidence: 0.9 }));
  const player = resolveAlignedAdSegments({ adSegments, durationSec: local.durationSec });
  assert.equal(player.autoSkip.length, 2);
  player.autoSkip.forEach((s, i) => {
    assert.ok(s.startSec >= local.ads[i].startSec && s.endSec <= local.ads[i].endSec);
  });
});

// Tier A rejects false continuity

it('never bridges an 8 s or 22 s island even when the listener lacks it', async () => {
  for (const block of [3, 4]) {
    const ref = cut(a, ad(27), { block }, ad(25), b);
    const result = await aligned(fixture(ref, cut(a, ad(58, 15), b)));
    assert.deepEqual(actions(result), []);
  }
});

it('keeps islands between close breaks out of both skips', async () => {
  const local = cut(a, ad(18, 5), { block: 4 }, ad(19, 7), b);
  const result = await aligned(fixture(cut(a, b), local));
  // The reference lacks the middle, so fingerprints alone cannot distinguish this from one insertion.
  assert.ok(actions(result).every(g => g.action === 'button'));
  const present = cut(a, { block: 4 }, b);
  const actual = await aligned(fixture(present, local));
  assert.ok(actions(actual).every(g => g.endSec <= local.ads[0].endSec || g.startSec >= local.ads[1].startSec));
});

it('rejects a replay of earlier show audio inside a proposed ad', async () => {
  const local = cut(a, ad(14), { block: 0, fromSec: 48, toSec: 76 }, ad(23), b);
  assert.deepEqual(actions(await aligned(fixture(cut(a, ad(60), b), local))), []);
});

it('an equal-length rewrite, a deletion and a reordered episode never turn into skips', async () => {
  for (const local of [cut(a, ad(45), b), cut(a, b), cut(b, a)]) {
    const result = await alignDaiTrack(fixture(cut(a, { block: 5 }, b), local));
    assert.ok(result.status !== 'failed');
    assert.deepEqual(actions(result), []);
  }
});

it('a narrow hit at a slot edge fails when an equally good copy appears much later', async () => {
  const repeat = cut(a, ad(30), b);
  repeat.frames.copyWithin(framesFor(260), framesFor(165), framesFor(180));
  const result = await alignDaiTrack(fixture(repeat, repeat));
  assert.equal(result.status, 'divergent');
});

it('rejects repeated themes, unrelated speech and low-information beds', async () => {
  const same = cut(a, b);
  for (const local of [cut(c, c, c), cut(a, b)]) {
    const input = fixture(same, local);
    if (local.frames.length === same.frames.length) input.reference.active.fill(0);
    assert.equal((await alignDaiTrack(input)).status, 'divergent');
  }
  const repeat = cut(a, a);
  assert.equal((await alignDaiTrack(fixture(repeat, repeat))).status, 'divergent');
  const bed = cut(a, b);
  bed.frames.fill(0x5555);
  assert.equal((await alignDaiTrack(fixture(bed, bed))).status, 'divergent');
});

it('never makes a boundary out of a quiet plateau', async () => {
  const pause = { quietSec: 6 };
  const result = await aligned(fixture(cut(a, pause, b), cut(a, pause, ad(40), b)));
  assert.deepEqual(actions(result), []);
});

// Tier A decision boundaries

it('ad evidence is opt-in and receives only the raw reliable insertion', async () => {
  const input = fixture(cut(a, b), cut(a, ad(80), b));
  const seen: number[] = [];
  input.adEvidence = s => { seen.push(s.endSec - s.startSec); return true; };
  const [gap] = actions(await aligned(input));
  assert.equal(gap.action, 'auto');
  assert.deepEqual(seen, [gap.raw.endSec - gap.raw.startSec]);
  assert.ok(seen[0] > gap.endSec - gap.startSec);
});

it('keeps the last manual seconds and the last automatic seconds inside their respective ceilings', async () => {
  const local = cut(a, ad(899), b);
  assert.equal(actions(await aligned(fixture(cut(a, b), local)))[0].action, 'button');
  const ref = cut(a, ad(28), b);
  const shared = await aligned(fixture(ref, cut(a, ad(359, 10), b)));
  assert.equal(actions(shared)[0].action, 'auto');
});

it('orders the refined runs on both clocks, including an unsold slot', async () => {
  const result = await aligned(fixture(cut(a, ad(30), c, b), cut(a, c, ad(32), b)));
  for (const [i, run] of result.runs.entries()) {
    if (i === 0) continue;
    const prev = result.runs[i - 1];
    assert.ok(prev.end.listenerSec <= run.start.listenerSec);
    assert.ok(prev.end.referenceSec <= run.start.referenceSec);
  }
  assert.equal(actions(result).length, 1);
  assert.equal(actions(result)[0].action, 'button');
});

it('never treats a short slot missed by the minute grid as uninterrupted show', async () => {
  const intro = { block: 0, toSec: 100 };
  const local = cut(intro, ad(15), b);
  const result = await aligned(fixture(local, local));
  const [gap] = actions(result);
  assert.equal(gap.action, 'auto');
  assert.ok(gap.startSec > 100 && gap.endSec < 115);
});

it('rejects a different episode with just the same intro and outro', async () => {
  const intro = { block: 4 }, credits = { block: 5 };
  const result = await alignDaiTrack(fixture(cut(intro, a, credits), cut(intro, b, credits)));
  assert.equal(result.status, 'divergent');
  assert.deepEqual(result.gaps, []);
});

it('refuses a broken reference and late cancellation during refinement', async () => {
  const input = fixture(cut(a, b), cut(a, ad(28), b));
  const broken = { ...input.reference, quiet: new Uint8Array() };
  assert.equal((await alignDaiTrack({ ...input, reference: broken })).reason, 'decode');
  let stopped = false;
  const decode = input.decode;
  input.decode = async (...args) => {
    if (args[1] > 10) stopped = true;
    return decode(...args);
  };
  const result = await alignDaiTrack({ ...input, shouldStop: () => stopped });
  assert.equal(result.reason, 'cancelled');
  assert.deepEqual(result.gaps, []);
});

// Tier A limits and input validation

it('stops immediately on cancellation even after a successful decode', async () => {
  const input = fixture(cut(a, b), cut(a, b));
  let reads = 0;
  const decode = input.decode;
  input.decode = async (...args) => { reads++; return decode(...args); };
  input.shouldStop = () => reads > 0;
  assert.equal((await alignDaiTrack(input)).reason, 'cancelled');
  assert.equal(reads, 1);
});

it('reserves decode work and checks wall time on return', async () => {
  const input = fixture(cut(a), cut(a));
  assert.equal((await alignDaiTrack({ ...input, maxDecodedSec: 8 })).reason, 'budget');
  let time = 0;
  const decode = input.decode;
  input.now = () => time;
  input.decode = async (...args) => { time += input.maxWallMs; return decode(...args); };
  assert.equal((await alignDaiTrack(input)).reason, 'timeout');
});

it('a truncated read or missing mask cannot leave a partial decision', async () => {
  const input = fixture(cut(a, b), cut(a, ad(38), b));
  for (const short of [true, false]) {
    const decode: TrackInput['decode'] = async (...args) => {
      const w = await input.decode(...args);
      if (short) w.phases[0] = w.phases[0].slice(0, 12);
      else w.quiet = undefined;
      return w;
    };
    const result = await alignDaiTrack({ ...input, decode });
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.gaps, []);
  }
});

// Adjacent confirmed labels may split one break. Even a tiny positive island separates two breaks.

it('joins touching confirmed labels without rewriting the reference or absorbing an island', async () => {
  const ref = cut(a, ad(60), b);
  const [slot] = ref.ads;
  for (const island of [0, 0.3]) {
    const input = fixture(ref, cut(a, ad(78, 80), b));
    const split = slot.startSec + 20;
    input.reference.ads = [{ ...slot, endSec: split }, { ...slot, startSec: split + island }];
    const result = await aligned(input);
    assert.deepEqual(actions(result).map(g => g.action), island ? [] : ['auto']);
    assert.equal(input.reference.ads[0].endSec, split);
  }
});

it('a shifted decoder window carries its actual playback time into the splice', async () => {
  const local = cut(a, ad(40), b);
  const input = fixture(cut(a, b), local);
  const baseline = await aligned(input);
  const decode = input.decode;
  input.decode = async (...args) => {
    const window = await decode(...args);
    if (window.startSec > 0) window.startSec += 0.012;
    return window;
  };
  const result = await aligned(input);
  assert.ok(Math.abs(result.runs[0].end.listenerSec - baseline.runs[0].end.listenerSec - 0.012) < 1e-6);
});

it('a file changing duration during the pass withholds the entire result', async () => {
  const input = fixture(cut(a), cut(a));
  const decode = input.decode;
  input.decode = async (...args) => {
    const window = await decode(...args);
    if (args[0] > 0) window.fileDurationSec += 20;
    return window;
  };
  assert.equal((await alignDaiTrack(input)).reason, 'decode');
});

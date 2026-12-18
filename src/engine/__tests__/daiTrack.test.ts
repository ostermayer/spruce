import assert from 'node:assert/strict';
import { it } from 'node:test';
import { alignDaiTrack, DAI_V2_SLOT_SLACK_SEC, TrackInput } from '../playback/daiTrack';
import { DAI_FP_HOP_SEC as H, fingerprintPcm } from '../playback/daiFingerprint';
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

it('enforces the single per-slot 2 s slack (no 15 s outer ceiling) and the 360/900 limits on raw spans', async () => {
  assert.equal(DAI_V2_SLOT_SLACK_SEC, 2.0);
  const ref = cut(ad(20), a, ad(40), b, ad(20));
  // Pre-roll +1.5 s (<= 2 s slack) -> auto; mid-roll > 360 s -> button; post-roll +5 s (> 2 s slack) -> button.
  const result = await aligned(fixture(ref, cut(ad(21.5, 5), a, ad(361, 7), b, ad(25, 9))));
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
  // Swapped ads within the +2.0 s single-slot slack auto-skip cleanly inside each ad.
  const local = cut(a, ad(31.5, 55), c, ad(26.5, 77), b);
  const result = await aligned(fixture(cut(a, ad(30), c, ad(25), b), local));
  const adSegments = actions(result).filter(g => g.action === 'auto').map(g => ({ ...g, confidence: 0.9 }));
  const player = resolveAlignedAdSegments({ adSegments, durationSec: local.durationSec });
  assert.equal(player.autoSkip.length, 2);
  player.autoSkip.forEach((s, i) => {
    assert.ok(s.startSec >= local.ads[i].startSec && s.endSec <= local.ads[i].endSec);
  });
  // Swapped ads exceeding slot + 2.0 s degrade to manual buttons so extra audio cannot auto-skip (Round 2 Astra F1/F2).
  const expanded = cut(a, ad(34, 55), c, ad(29, 77), b);
  const expandedResult = await aligned(fixture(cut(a, ad(30), c, ad(25), b), expanded));
  assert.deepEqual(actions(expandedResult).map(g => g.action), ['button', 'button']);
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
  // Within 360 s auto ceiling AND within slot + 2.0 s slack -> auto; expanded past slot + 2.0 s -> button (Round 2 Astra F1).
  const refNear = cut(a, ad(358), b);
  const shared = await aligned(fixture(refNear, cut(a, ad(359.5, 10), b)));
  assert.equal(actions(shared)[0].action, 'auto');
  const refSmall = cut(a, ad(350), b);
  const expanded = await aligned(fixture(refSmall, cut(a, ad(359, 10), b)));
  assert.equal(actions(expanded)[0].action, 'button');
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
    const input = fixture(ref, cut(a, ad(61, 80), b));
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

// Hardened Tier A regressions (F1-F5, F11, F12)

function speechLikePcm(sec: number, seed: number): Float32Array {
  const next = rng(seed);
  const n = Math.round(sec * 8000);
  const out = new Float32Array(n);
  let p1 = 0, p2 = 0, f1 = 420, f2 = 1350, env = 0.2;
  for (let i = 0; i < n; i += 1) {
    if (i % 640 === 0) {
      f1 = 350 + next() * 500;
      f2 = 1100 + next() * 1400;
      env = 0.1 + next() * 0.3;
    }
    p1 += (2 * Math.PI * f1) / 8000;
    p2 += (2 * Math.PI * f2) / 8000;
    out[i] = env * (0.55 * Math.sin(p1) + 0.35 * Math.sin(p2) + 0.1 * (next() * 2 - 1));
  }
  return out;
}

function concatPcm(...parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

it('F1: sub-hop +48 ms real-PCM phase shifts do not self-veto in Ranking', async () => {
  const s1 = speechLikePcm(140, 101);
  const s2 = speechLikePcm(140, 202);
  const adRef = speechLikePcm(30, 303);
  const adLoc = speechLikePcm(30.048, 404);
  const refPcm = concatPcm(s1, adRef, s2);
  const locPcm = concatPcm(s1, adLoc, s2);
  const refFp = fingerprintPcm(refPcm);
  const result = await aligned({
    reference: {
      words: refFp,
      quiet: refFp.quiet!,
      active: refFp.quiet!.map(q => 1 - q),
      durationSec: refPcm.length / 8000,
      ads: [{ startSec: 140, endSec: 170 }],
      possibleAds: [],
    },
    maxDecodedSec: 4000,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durationSec) => {
      const k = Math.round(startSec * 8000);
      const block = locPcm.subarray(k, k + Math.round(durationSec * 8000));
      const phases = [fingerprintPcm(block), fingerprintPcm(block.subarray(256))];
      return { startSec: k / 8000, fileDurationSec: locPcm.length / 8000, phases, quiet: phases.map(p => p.quiet!) };
    },
  });
  assert.equal(result.runs.length, 2);
  assert.ok(result.coverage > 0.98);
  assert.equal(actions(result)[0].action, 'auto');
});

it('F2 & X1: short episode sharing only intro and outro stays divergent for both shifted and equal-offset cold opens', async () => {
  const blocks = [35, 50, 50, 35, 40, 30].map((sec, i) => randomFrames(framesFor(sec), rng(70 + i)));
  const ref = buildCut(blocks, [{ adSec: 30, seed: 101 }, { block: 0 }, { block: 1 }, { block: 3 }], rng(1));
  // F2: 40 s cold open shifts intro/outro (+10 s) into 2 runs
  const locShifted = buildCut(blocks, [{ block: 4 }, { block: 0 }, { block: 2 }, { block: 3 }], rng(2));
  const resShifted = await alignDaiTrack(fixture(ref, locShifted));
  assert.equal(resShifted.status, 'divergent');
  assert.deepEqual(resShifted.gaps, []);
  // X1: 30 s cold open keeps intro/outro at the exact same offset (0) across a substituted 50 s middle
  const locSameOffset = buildCut(blocks, [{ block: 5 }, { block: 0 }, { block: 2 }, { block: 3 }], rng(3));
  const resSame = await alignDaiTrack(fixture(ref, locSameOffset));
  assert.equal(resSame.status, 'divergent');
  assert.deepEqual(resSame.gaps, []);
});

it('F3: accepts whole-second post-roll rounding (up and down) and valid <= 1 s track-vs-measured clock gap', async () => {
  const ref = cut(a, b, ad(30.4, 11));
  const loc = cut(a, b, ad(32, 12));
  // Case A: whole-second ad end rounded down (390 vs 390.464)
  const down = fixture(ref, loc);
  down.reference.ads = [{ startSec: ref.ads[0].startSec, endSec: Math.floor(ref.durationSec) }];
  const resDown = await aligned(down);
  assert.equal(actions(resDown)[0].kind, 'knownSlotAd');
  assert.equal(actions(resDown)[0].action, 'auto');

  // Case B: whole-second ad end rounded up (> durationSec by <= 0.5 s) + 0.4 s clock gap
  const up = fixture(ref, loc);
  up.reference.trackDurationSec = ref.durationSec;
  up.reference.durationSec = ref.durationSec + 0.4; // e.g. 390.864 -> Math.round = 391
  up.reference.ads = [{ startSec: ref.ads[0].startSec, endSec: Math.round(up.reference.durationSec) }];
  const resUp = await aligned(up);
  assert.equal(actions(resUp)[0].kind, 'knownSlotAd');
  assert.equal(actions(resUp)[0].action, 'auto');
});

it('F4: handles 0.25 s splice silence, 0.8 s early cue into known ad, and degrades doubtful known slots to button', async () => {
  // 0.256 s stitcher silence at both sides of a known break
  const refSilent = cut(a, { quietSec: 0.256 }, ad(30, 210), { quietSec: 0.256 }, b);
  const locSilent = cut(a, { quietSec: 0.256 }, ad(31, 221), { quietSec: 0.256 }, b);
  const resSilent = await aligned(fixture(refSilent, locSilent));
  assert.equal(actions(resSilent)[0].kind, 'knownSlotAd');
  assert.equal(actions(resSilent)[0].action, 'auto');

  // 0.8 s early cue (both cuts agree 0.8 s past server cue then diverge)
  const refCue = cut(a, ad(30, 210), b);
  const locCue = cut(a, ad(31, 220), b);
  const adStartW = framesFor(180);
  locCue.frames.set(refCue.frames.subarray(adStartW, adStartW + 13), adStartW);
  const resCue = await aligned(fixture(refCue, locCue));
  assert.equal(actions(resCue)[0].kind, 'knownSlotAd');
  assert.equal(actions(resCue)[0].action, 'auto');
  assert.ok(actions(resCue)[0].startSec >= 180.8);

  // Known slot with 6 s quiet plateau at its edge degrades to button (never auto, never dropped)
  const refDoubt = cut(a, { quietSec: 6 }, ad(30, 210), b);
  const locDoubt = cut(a, { quietSec: 6 }, ad(31, 220), b);
  const resDoubt = await aligned(fixture(refDoubt, locDoubt));
  assert.equal(actions(resDoubt)[0].kind, 'knownSlotAd');
  assert.equal(actions(resDoubt)[0].action, 'button');
});

it('F5: preserves server possibleAds inside unbroken runs and propagates sponsor only on length-matched known slots', async () => {
  const ref = cut(a, ad(30, 210), b);
  const locSame = cut(ad(30, 310), a, ad(31, 220), b);
  const input = fixture(ref, locSame);
  input.reference.ads = [{ ...ref.ads[0], sponsor: 'AcmeVPN' }];
  input.reference.possibleAds = [{ startSec: 40, endSec: 70 }];
  const res = await aligned(input);
  const movedPossible = actions(res).find(g => g.kind === 'serverPossibleAd');
  assert.ok(movedPossible);
  assert.equal(movedPossible.action, 'button');
  assert.ok(movedPossible.startSec >= 70.9 && movedPossible.endSec <= 99.1);
  const known = actions(res).find(g => g.kind === 'knownSlotAd');
  assert.equal(known?.action, 'auto');
  assert.equal(known?.sponsor, 'AcmeVPN');

  // Sponsor suppressed when local replacement length differs by > 3 s
  const locDiff = cut(ad(30, 310), a, ad(60, 230), b);
  const diffInput = fixture(ref, locDiff);
  diffInput.reference.ads = [{ ...ref.ads[0], sponsor: 'AcmeVPN' }];
  const resDiff = await aligned(diffInput);
  assert.equal(actions(resDiff).find(g => g.kind === 'knownSlotAd')?.sponsor, undefined);
});

it('X2: known-slot auto-skip tolerates whole-second cue errors from -1.5 s early to +0.4 s late and degrades +0.7 s late to button', async () => {
  const ref = cut(a, ad(30, 210), b);
  const loc = cut(a, ad(30.5, 220), b);
  const truthStart = loc.ads[0].startSec;
  const truthEnd = loc.ads[0].endSec;
  // Positive offset moves server cue into the ad (server cue late at start / early at end -> missing show if > 0.6 s);
  // negative offset labels show as ad (server cue early at start / late at end -> cuts still agree past cue).
  for (const offsetSec of [-1.5, -0.8, -0.4, 0, 0.4]) {
    const input = fixture(ref, loc);
    input.reference.ads = [{ startSec: ref.ads[0].startSec + offsetSec, endSec: ref.ads[0].endSec - offsetSec }];
    const res = await aligned(input);
    const [gap] = actions(res);
    assert.equal(gap.kind, 'knownSlotAd', `offset ${offsetSec}`);
    assert.equal(gap.action, 'auto', `offset ${offsetSec}`);
    assert.ok(gap.startSec >= truthStart, `offset ${offsetSec}: start ${gap.startSec} < ${truthStart}`);
    assert.ok(gap.endSec <= truthEnd, `offset ${offsetSec}: end ${gap.endSec} > ${truthEnd}`);
  }
  const tooLate = fixture(ref, loc);
  tooLate.reference.ads = [{ startSec: ref.ads[0].startSec + 0.7, endSec: ref.ads[0].endSec - 0.7 }];
  const resLate = await aligned(tooLate);
  const [lateGap] = actions(resLate);
  assert.equal(lateGap.kind, 'knownSlotAd');
  assert.equal(lateGap.action, 'button');
  assert.ok(lateGap.startSec >= truthStart && lateGap.endSec <= truthEnd);
});

it('F11: skips exact duplicate endpoint reads and batches refined intervals into large fresh tiles', async () => {
  const input = fixture(cut(a, b), cut(a, ad(300, 410), b));
  let zeroReads = 0;
  let calls = 0;
  const orig = input.decode;
  input.decode = async (s, d, m) => {
    calls += 1;
    if (s === 0) zeroReads += 1;
    return orig(s, d, m);
  };
  const res = await aligned(input);
  assert.equal(zeroReads, 1);
  assert.ok(calls < 25, `expected <25 decode calls with large fresh tiles, got ${calls}`);
  assert.equal(actions(res)[0].action, 'button');
});

it('F12: accepts +20 ms native startSec packet offset and supports async verifyInsertionAds clamping', async () => {
  const input = fixture(cut(a, b), cut(a, ad(80, 51), b));
  const orig = input.decode;
  input.decode = async (s, d, m) => {
    const w = await orig(s, d, m);
    if (s > 0) w.startSec += 0.02;
    return w;
  };
  // Tier B returns sub-span extending slightly past trimmed -> strictly clamped inside trimmed
  input.verifyInsertionAds = async ({ trimmed }) => [{ startSec: trimmed.startSec - 5, endSec: trimmed.startSec + 40 }];
  const res = await aligned(input);
  const [gap] = actions(res);
  assert.equal(gap.kind, 'listenerOnlyInsertion');
  assert.equal(gap.action, 'auto');
  assert.ok(gap.startSec >= 180.5 && gap.endSec <= 222);
});

it('gate-fix 1: trims a repeated intro/outro jingle flank instead of discarding the entire show run', async () => {
  // 12 s theme jingle repeated at both the start and end of a 500 s episode (like The Economist)
  const jingle = randomFrames(framesFor(12), rng(701));
  const body = randomFrames(framesFor(476), rng(702));
  const full = new Uint16Array(jingle.length + body.length + jingle.length);
  full.set(jingle, 0);
  full.set(body, jingle.length);
  full.set(jingle, jingle.length + body.length);
  const quiet = new Uint8Array(full.length);
  const active = new Uint8Array(full.length).fill(1);
  const durationSec = full.length * H;
  const localGood = noisy(full, 0.04, rng(703));
  const localOther = randomFrames(full.length, rng(704));
  const res = await alignDaiTrack({
    reference: { words: full, quiet, active, durationSec, ads: [], possibleAds: [] },
    maxDecodedSec: 2000,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durSec + 1e-8) / H) - 2;
      const phases = [localGood.slice(k, k + n), localOther.slice(k, k + n)];
      const mask = new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: durationSec, phases, quiet: [mask, mask] };
    },
  });
  assert.equal(res.status, 'aligned', JSON.stringify(res));
  assert.ok(res.coverage > 0.9, `expected coverage > 0.9, got ${res.coverage}`);
});

it('gate-fix 2: bridges a 1.5 s both-quiet conversational pause without splitting into conflicting runs, while rejecting one-sided silence', async () => {
  const words = randomFrames(framesFor(480), rng(710));
  const quiet = new Uint8Array(words.length);
  const active = new Uint8Array(words.length).fill(1);
  // Place a 4.5 s quiet pause right over the 120 s coarse probe (causing refine + follows check),
  // containing a 1.5 s both-quiet silent stretch inside it (24 words > BRIDGE_WORDS/2).
  const pauseStart = framesFor(120);
  const pauseEnd = framesFor(124.5);
  for (let i = pauseStart; i < pauseEnd; i += 1) {
    quiet[i] = 1;
    active[i] = 0;
    words[i] = 0;
  }
  const durationSec = words.length * H;
  const localGood = noisy(words, 0.04, rng(711));
  for (let i = pauseStart; i < pauseEnd; i += 1) localGood[i] = 0;
  const localOther = randomFrames(words.length, rng(712));

  const res = await alignDaiTrack({
    reference: { words, quiet, active, durationSec, ads: [], possibleAds: [] },
    maxDecodedSec: 2000,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durSec + 1e-8) / H) - 2;
      const phases = [localGood.slice(k, k + n), localOther.slice(k, k + n)];
      const mask = quiet.slice(k, k + n);
      return { startSec, fileDurationSec: durationSec, phases, quiet: [mask, mask] };
    },
  });
  assert.equal(res.status, 'aligned', JSON.stringify(res));
  assert.equal(res.runs.length, 1, 'should stay one continuous show run across brief both-quiet pause');
  assert.equal(actions(res).length, 0);
});

it('gate-fix 3: unrelated long episode sharing one intro jingle returns divergent cleanly without exhausting decode budget', async () => {
  // Two 4,000 s episodes of the same show sharing only a 12 s intro jingle at t=0.
  const jingle = randomFrames(framesFor(12), rng(720));
  const refWords = randomFrames(framesFor(4000), rng(721));
  const locWords = randomFrames(framesFor(4000), rng(722));
  refWords.set(jingle, 0);
  locWords.set(noisy(jingle, 0.04, rng(723)), 0);
  const quiet = new Uint8Array(refWords.length);
  const active = new Uint8Array(refWords.length).fill(1);
  const durationSec = refWords.length * H;
  const localOther = randomFrames(locWords.length, rng(724));

  const res = await alignDaiTrack({
    reference: { words: refWords, quiet, active, durationSec, ads: [], possibleAds: [] },
    maxDecodedSec: 1500,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durSec + 1e-8) / H) - 2;
      const phases = [locWords.slice(k, k + n), localOther.slice(k, k + n)];
      const mask = new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: durationSec, phases, quiet: [mask, mask] };
    },
  });
  assert.equal(res.status, 'divergent', `expected divergent, got ${res.status} (${res.reason}) dec=${res.decodedSec}`);
  assert.equal(actions(res).length, 0);
});

it('gate-fix 4: a repeated pre-roll ad played again at mid-roll cannot hijack prediction and blind the rest of the episode', async () => {
  // Server has Ad X at 0..30 s (pre-roll) and mid-roll at 210..240 s (Ad Y);
  // Listener has Ad X at 0..30 s AND Ad X repeated at mid-roll 210..240 s, followed by 360 s of show!
  // Without monotone prediction guard, the mid-roll repeat of Ad X matches r=0..30 (offset +210 s),
  // hijacking prediction so later show (r > s + 360) falls outside locate()'s search window.
  const adX = randomFrames(framesFor(30), rng(730));
  const adY = randomFrames(framesFor(30), rng(731));
  const show1 = randomFrames(framesFor(420), rng(732));
  const show2 = randomFrames(framesFor(420), rng(733));
  const concat = (arrs: Uint16Array[]) => {
    const out = new Uint16Array(arrs.reduce((s, x) => s + x.length, 0));
    let o = 0;
    for (const x of arrs) { out.set(x, o); o += x.length; }
    return out;
  };
  const refWords = concat([adX, show1, adY, show2]);
  const locWords = concat([adX, show1, adX, show2]);
  const quiet = new Uint8Array(refWords.length);
  const active = new Uint8Array(refWords.length).fill(1);
  const durationSec = refWords.length * H;
  const localGood = noisy(locWords, 0.04, rng(734));
  const localOther = randomFrames(locWords.length, rng(735));

  const res = await alignDaiTrack({
    reference: { words: refWords, quiet, active, durationSec, ads: [], possibleAds: [] },
    maxDecodedSec: 3000,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durSec + 1e-8) / H) - 2;
      const phases = [localGood.slice(k, k + n), localOther.slice(k, k + n)];
      const mask = new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: durationSec, phases, quiet: [mask, mask] };
    },
  });
  assert.equal(res.status, 'aligned', JSON.stringify(res));
  assert.ok(res.coverage > 0.85, `expected coverage > 0.85 across both halves, got ${res.coverage}`);
});

// Round 1 cross-repo review regression tests

it('Round 1 Astra F2: expanded known slot (unchanged 30 s ad + 90 s new interview) auto-skips ONLY the ad, keeps interview manual', async () => {
  const show1 = randomFrames(framesFor(180), rng(801));
  const show2 = randomFrames(framesFor(180), rng(802));
  const adOrig = randomFrames(framesFor(30), rng(803));
  const newInterview = randomFrames(framesFor(90), rng(804));
  const concat = (arrs: Uint16Array[]) => {
    const out = new Uint16Array(arrs.reduce((s, x) => s + x.length, 0));
    let o = 0;
    for (const x of arrs) { out.set(x, o); o += x.length; }
    return out;
  };
  const refWords = concat([show1, adOrig, show2]);
  const locWords = concat([show1, adOrig, newInterview, show2]);
  const refDur = refWords.length * H;
  const locDur = locWords.length * H;
  const localGood = noisy(locWords, 0.05, rng(805));
  const localOther = randomFrames(locWords.length, rng(806));
  const res = await aligned({
    reference: {
      words: refWords,
      quiet: new Uint8Array(refWords.length),
      active: new Uint8Array(refWords.length).fill(1),
      durationSec: refDur,
      ads: [{ startSec: show1.length * H, endSec: (show1.length + adOrig.length) * H }],
      possibleAds: [],
    },
    maxDecodedSec: 3000,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durSec + 1e-8) / H) - 2;
      const phases = [localGood.slice(k, k + n), localOther.slice(k, k + n)];
      const mask = new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: locDur, phases, quiet: [mask, mask] };
    },
  });
  const acts = actions(res);
  const autos = acts.filter(g => g.action === 'auto');
  const buttons = acts.filter(g => g.action === 'button');
  assert.equal(autos.length, 1, `expected 1 auto for unchanged ad, got ${JSON.stringify(acts)}`);
  assert.equal(buttons.length, 1, `expected 1 manual button for 90 s interview, got ${JSON.stringify(acts)}`);
  const interviewStart = (show1.length + adOrig.length) * H;
  assert.ok(autos[0].endSec <= interviewStart, `auto-skip ${autos[0].endSec} must never enter interview at ${interviewStart}`);
  assert.ok(buttons[0].startSec >= interviewStart, `button ${buttons[0].startSec} covers interview after ${interviewStart}`);
});

it('Round 1 Astra F2: new 10 s cold open before unchanged 30 s pre-roll auto-skips ONLY the pre-roll', async () => {
  const coldOpen = randomFrames(framesFor(10), rng(810));
  const preRoll = randomFrames(framesFor(30), rng(811));
  const showBody = randomFrames(framesFor(240), rng(812));
  const concat = (arrs: Uint16Array[]) => {
    const out = new Uint16Array(arrs.reduce((s, x) => s + x.length, 0));
    let o = 0;
    for (const x of arrs) { out.set(x, o); o += x.length; }
    return out;
  };
  const refWords = concat([preRoll, showBody]);
  const locWords = concat([coldOpen, preRoll, showBody]);
  const refDur = refWords.length * H;
  const locDur = locWords.length * H;
  const localGood = noisy(locWords, 0.05, rng(813));
  const localOther = randomFrames(locWords.length, rng(814));
  const res = await aligned({
    reference: {
      words: refWords,
      quiet: new Uint8Array(refWords.length),
      active: new Uint8Array(refWords.length).fill(1),
      durationSec: refDur,
      ads: [{ startSec: 0, endSec: preRoll.length * H }],
      possibleAds: [],
    },
    maxDecodedSec: 3000,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durSec + 1e-8) / H) - 2;
      const phases = [localGood.slice(k, k + n), localOther.slice(k, k + n)];
      const mask = new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: locDur, phases, quiet: [mask, mask] };
    },
  });
  const acts = actions(res);
  const autos = acts.filter(g => g.action === 'auto');
  assert.equal(autos.length, 1, `expected 1 auto for pre-roll only, got ${JSON.stringify(acts)}`);
  const coldOpenEnd = coldOpen.length * H;
  assert.ok(autos[0].startSec >= coldOpenEnd, `auto-skip start ${autos[0].startSec} must not touch cold open [0..${coldOpenEnd}]`);
  assert.ok(autos[0].endSec <= (coldOpen.length + preRoll.length) * H);
});

it('Round 1 Astra F3: interiorVeto catches an 8 s show replay positioned between 62-word probe positions', async () => {
  const show1 = randomFrames(framesFor(180), rng(820));
  const show2 = randomFrames(framesFor(180), rng(821));
  const ad12 = randomFrames(framesFor(12), rng(822));
  const ad40 = randomFrames(framesFor(40), rng(823));
  // 8 s replay taken from show1[48..56 s], placed after 12 s ad (offset deliberately off the 62-word grid).
  const replay = show1.slice(framesFor(48), framesFor(56));
  const concat = (arrs: Uint16Array[]) => {
    const out = new Uint16Array(arrs.reduce((s, x) => s + x.length, 0));
    let o = 0;
    for (const x of arrs) { out.set(x, o); o += x.length; }
    return out;
  };
  const refWords = concat([show1, randomFrames(framesFor(60), rng(824)), show2]);
  const locWords = concat([show1, ad12, replay, ad40, show2]);
  const refDur = refWords.length * H;
  const locDur = locWords.length * H;
  const localGood = noisy(locWords, 0.16, rng(825));
  const localOther = randomFrames(locWords.length, rng(826));
  const res = await aligned({
    reference: {
      words: refWords,
      quiet: new Uint8Array(refWords.length),
      active: new Uint8Array(refWords.length).fill(1),
      durationSec: refDur,
      ads: [{ startSec: show1.length * H, endSec: (show1.length + framesFor(60)) * H }],
      possibleAds: [],
    },
    maxDecodedSec: 3000,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durSec + 1e-8) / H) - 2;
      const phases = [localGood.slice(k, k + n), localOther.slice(k, k + n)];
      const mask = new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: locDur, phases, quiet: [mask, mask] };
    },
  });
  assert.equal(actions(res).length, 0, `expected showMatch veto, got ${JSON.stringify(actions(res))}`);
  assert.ok(res.gaps.some(g => g.withheld === 'showMatch'));
});

it('Round 1 Astra F9: suppresses relocated possibleAd when listener replaced it with a replay of earlier show', async () => {
  const showWords = randomFrames(framesFor(460), rng(830));
  // Reference has a possibleAd at 90..110 s; listener replaces 90..110 s with a replay of show[10..30 s].
  const locWords = new Uint16Array(showWords);
  locWords.set(showWords.slice(framesFor(10), framesFor(30)), framesFor(90));
  const dur = showWords.length * H;
  const localGood = noisy(locWords, 0.05, rng(831));
  const localOther = randomFrames(locWords.length, rng(832));
  const res = await aligned({
    reference: {
      words: showWords,
      quiet: new Uint8Array(showWords.length),
      active: new Uint8Array(showWords.length).fill(1),
      durationSec: dur,
      ads: [],
      possibleAds: [{ startSec: 90, endSec: 110 }],
    },
    maxDecodedSec: 3000,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durSec + 1e-8) / H) - 2;
      const phases = [localGood.slice(k, k + n), localOther.slice(k, k + n)];
      const mask = new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: dur, phases, quiet: [mask, mask] };
    },
  });
  assert.equal(actions(res).length, 0, 'replaced possibleAd containing show replay must emit no button');
});

it('Round 1 Carbon F1 / Neon F5: positive and negative native seek start drift (up to +/-0.256 s) leaves zero unread holes', async () => {
  for (const driftSec of [0.256, -0.256]) {
    const base = fixture(cut(a, ad(30), b), cut(a, ad(31, 42), b));
    const origDecode = base.decode;
    const res = await aligned({
      ...base,
      decode: async (startSec, durationSec, deadlineMs) => {
        const shiftedStart = Math.max(0, startSec + driftSec);
        const w = await origDecode(shiftedStart, durationSec, deadlineMs);
        return { ...w, startSec: shiftedStart };
      },
    });
    const acts = actions(res);
    assert.equal(acts.length, 1, `drift ${driftSec}: expected 1 action, got ${JSON.stringify(res.gaps)}`);
    assert.equal(acts[0].action, 'auto');
  }
});

it('Round 1 Carbon F2: server-only ad pod > 360 s (400 s) still aligns instead of marking low-fill listener divergent', async () => {
  const show1 = randomFrames(framesFor(180), rng(840));
  const show2 = randomFrames(framesFor(180), rng(841));
  const bigServerPod = randomFrames(framesFor(400), rng(842));
  const concat = (arrs: Uint16Array[]) => {
    const out = new Uint16Array(arrs.reduce((s, x) => s + x.length, 0));
    let o = 0;
    for (const x of arrs) { out.set(x, o); o += x.length; }
    return out;
  };
  const refWords = concat([show1, bigServerPod, show2]);
  const locWords = concat([show1, show2]);
  const refDur = refWords.length * H;
  const locDur = locWords.length * H;
  const localGood = noisy(locWords, 0.05, rng(843));
  const localOther = randomFrames(locWords.length, rng(844));
  const res = await alignDaiTrack({
    reference: {
      words: refWords,
      quiet: new Uint8Array(refWords.length),
      active: new Uint8Array(refWords.length).fill(1),
      durationSec: refDur,
      ads: [{ startSec: show1.length * H, endSec: (show1.length + bigServerPod.length) * H }],
      possibleAds: [],
    },
    maxDecodedSec: 3000,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durSec + 1e-8) / H) - 2;
      const phases = [localGood.slice(k, k + n), localOther.slice(k, k + n)];
      const mask = new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: locDur, phases, quiet: [mask, mask] };
    },
  });
  assert.equal(res.status, 'aligned', `expected aligned for 400 s server-only pod, got ${res.status}`);
  assert.ok(res.coverage > 0.9, `expected > 0.9 coverage, got ${res.coverage}`);
});

it('Round 1 Neon F4: unreliable edge stopping early inside show shifts known-slot button past reference slack', async () => {
  // Server has show1 (180 s) + 60 s ad + show2 (180 s). Listener damages the last 5 s of show1
  // (quiet/noise so left.end stops ~5 s early inside show1 with unreliable edge) before the 60 s ad.
  const show1 = randomFrames(framesFor(180), rng(850));
  const show2 = randomFrames(framesFor(180), rng(851));
  const ad60 = randomFrames(framesFor(60), rng(852));
  const damagedTail = randomFrames(framesFor(5), rng(853));
  const concat = (arrs: Uint16Array[]) => {
    const out = new Uint16Array(arrs.reduce((s, x) => s + x.length, 0));
    let o = 0;
    for (const x of arrs) { out.set(x, o); o += x.length; }
    return out;
  };
  const refWords = concat([show1, ad60, show2]);
  const show1Trunc = show1.slice(0, show1.length - damagedTail.length);
  const locWords = concat([show1Trunc, damagedTail, ad60, show2]);
  const refDur = refWords.length * H;
  const locDur = locWords.length * H;
  const localGood = noisy(locWords, 0.05, rng(854));
  const localOther = randomFrames(locWords.length, rng(855));
  const res = await aligned({
    reference: {
      words: refWords,
      quiet: new Uint8Array(refWords.length),
      active: new Uint8Array(refWords.length).fill(1),
      durationSec: refDur,
      ads: [{ startSec: show1.length * H, endSec: (show1.length + ad60.length) * H }],
      possibleAds: [],
    },
    maxDecodedSec: 3000,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durSec + 1e-8) / H) - 2;
      const phases = [localGood.slice(k, k + n), localOther.slice(k, k + n)];
      const mask = new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: locDur, phases, quiet: [mask, mask] };
    },
  });
  const acts = actions(res);
  const showEndSec = show1.length * H;
  for (const g of acts) {
    assert.ok(g.startSec >= showEndSec, `button/skip start ${g.startSec} must not cover show before ${showEndSec}`);
  }
});

// Round 2 cross-repo review regression tests

function concatWords(...arrs: Uint16Array[]): Uint16Array {
  const out = new Uint16Array(arrs.reduce((s, x) => s + x.length, 0));
  let o = 0;
  for (const x of arrs) { out.set(x, o); o += x.length; }
  return out;
}

function directFixture(refWords: Uint16Array, locWords: Uint16Array, opts: {
  ads?: { startSec: number; endSec: number; sponsor?: string }[];
  possibleAds?: { startSec: number; endSec: number }[];
  noise?: number;
  seed?: number;
} = {}): TrackInput {
  const localGood = noisy(locWords, opts.noise ?? 0.05, rng(opts.seed ?? 901));
  const localOther = randomFrames(locWords.length, rng((opts.seed ?? 901) + 1));
  const refDur = refWords.length * H;
  const locDur = locWords.length * H;
  return {
    reference: {
      words: refWords,
      quiet: new Uint8Array(refWords.length),
      active: new Uint8Array(refWords.length).fill(1),
      durationSec: refDur,
      ads: opts.ads ?? [],
      possibleAds: opts.possibleAds ?? [],
    },
    maxDecodedSec: 3000,
    maxWallMs: 30000,
    shouldStop: () => false,
    now: () => 0,
    decode: async (startSec, durSec) => {
      const k = framesFor(startSec);
      const n = Math.floor((durSec + 1e-8) / H) - 2;
      const phases = [localGood.slice(k, k + n), localOther.slice(k, k + n)];
      const mask = new Uint8Array(phases[0].length);
      return { startSec, fileDurationSec: locDur, phases, quiet: [mask, mask] };
    },
  };
}

it('Round 2 Astra F1/F2 (C10-C13): strict 2 s single-per-slot slack protects cold opens, mid-roll inserts, split slots, and empty pre-rolls', async () => {
  const s1 = randomFrames(framesFor(180), rng(910));
  const s2 = randomFrames(framesFor(180), rng(911));

  // C10: 10 s new cold open + swapped 30 s pre-roll (server had 30 s pre-roll) -> button only, zero auto-skip.
  const c10Ref = concatWords(randomFrames(framesFor(30), rng(912)), s1, s2);
  const c10Loc = concatWords(randomFrames(framesFor(10), rng(913)), randomFrames(framesFor(30), rng(914)), s1, s2);
  const c10Res = await aligned(directFixture(c10Ref, c10Loc, { ads: [{ startSec: 0, endSec: framesFor(30) * H }] }));
  assert.deepEqual(actions(c10Res).map(g => g.action), ['button'], 'C10 cold open + swapped pre-roll stays manual');

  // C11: mid-roll server 60 s ad; listener 8 s new show + swapped 60 s ad -> button only, zero auto-skip.
  const c11Ref = concatWords(s1, randomFrames(framesFor(60), rng(915)), s2);
  const c11Loc = concatWords(s1, randomFrames(framesFor(8), rng(916)), randomFrames(framesFor(60), rng(917)), s2);
  const c11Res = await aligned(directFixture(c11Ref, c11Loc, {
    ads: [{ startSec: s1.length * H, endSec: (s1.length + framesFor(60)) * H }],
  }));
  assert.deepEqual(actions(c11Res).map(g => g.action), ['button'], 'C11 8 s new show + swapped 60 s ad stays manual');

  // C12: server slot has 20 s adA + 20 s verbatim adM + 20 s adB; listener has 21.5 s swapA + 20 s adM + 21.5 s swapB.
  // Each unmatched piece is +1.5 s (<= 2 s), but total unmatched excess is +3.0 s (> 2 s single slot slack) -> ONLY adM auto-skips!
  const adM = randomFrames(framesFor(20), rng(918));
  const c12Ref = concatWords(s1, randomFrames(framesFor(20), rng(919)), adM, randomFrames(framesFor(20), rng(920)), s2);
  const c12Loc = concatWords(s1, randomFrames(framesFor(21.5), rng(921)), adM, randomFrames(framesFor(21.5), rng(922)), s2);
  const c12Res = await aligned(directFixture(c12Ref, c12Loc, {
    ads: [{ startSec: s1.length * H, endSec: (s1.length + framesFor(20) * 3) * H }],
  }));
  const c12Acts = actions(c12Res);
  assert.deepEqual(c12Acts.map(g => g.action), ['button', 'auto', 'button'], `C12 slack must not multiply across sub-gaps: ${JSON.stringify(c12Acts)}`);

  // C13: server pre-roll empty; listener 30 s pre-roll -> button only.
  const c13Ref = concatWords(s1, s2);
  const c13Loc = concatWords(randomFrames(framesFor(30), rng(923)), s1, s2);
  const c13Res = await aligned(directFixture(c13Ref, c13Loc));
  assert.deepEqual(actions(c13Res).map(g => g.action), ['button'], 'C13 empty server pre-roll stays manual');
});

it('Round 2 Astra F3/F4/F5: trims/splits verbatim slot matches on editorial inserts and never snaps across > 1 hop raw gaps', async () => {
  const s1 = randomFrames(framesFor(180), rng(930));
  const s2 = randomFrames(framesFor(180), rng(931));
  const adA = randomFrames(framesFor(25), rng(932));
  const adB = randomFrames(framesFor(25), rng(933));
  const editorialMid = randomFrames(framesFor(4), rng(934));

  // Astra F3 & F4: 4 s editorial speech inserted inside a 50 s verbatim ad (server had 25 s + 25 s = 50 s;
  // listener has 25 s adA + 4 s editorialMid + 25 s adB). Total unmatched = 4 s > 2 s slack -> split into TWO
  // auto-skips separated by the 4 s gap, never bridged by authorizeKnownSlot or resolveAlignedAdSegments!
  const refWords = concatWords(s1, adA, adB, s2);
  const locWords = concatWords(s1, adA, editorialMid, adB, s2);
  const res = await aligned(directFixture(refWords, locWords, {
    ads: [{ startSec: s1.length * H, endSec: (s1.length + adA.length + adB.length) * H }],
  }));
  const autos = actions(res).filter(g => g.action === 'auto');
  assert.equal(autos.length, 2, `expected 2 split auto-skips around 4 s editorial insert, got ${JSON.stringify(autos)}`);
  const edStart = (s1.length + adA.length) * H;
  const edEnd = (s1.length + adA.length + editorialMid.length) * H;
  assert.ok(autos[0].endSec <= edStart + 0.15, `first auto ${autos[0].endSec} must stop before editorial ${edStart}`);
  assert.ok(autos[1].startSec >= edEnd - 0.15, `second auto ${autos[1].startSec} must start after editorial ${edEnd}`);

  // Player-side resolveAlignedAdSegments keeps mergeGapSec: 0 so a short gap between auto pieces is never bridged.
  const player = resolveAlignedAdSegments({
    adSegments: autos.map(g => ({ ...g, confidence: 0.9 })),
    durationSec: locWords.length * H,
  });
  assert.equal(player.autoSkip.length, 2);

  // Astra F5: 0.5 s new audio right before an unchanged 30 s pre-roll must NOT snap back to 0.
  const lead05 = randomFrames(framesFor(0.5), rng(935));
  const pre30 = randomFrames(framesFor(30), rng(936));
  const preRes = await aligned(directFixture(concatWords(pre30, s1, s2), concatWords(lead05, pre30, s1, s2), {
    ads: [{ startSec: 0, endSec: pre30.length * H }],
  }));
  const preAutos = actions(preRes).filter(g => g.action === 'auto');
  assert.equal(preAutos.length, 1);
  assert.ok(preAutos[0].startSec >= lead05.length * H, `auto-skip start ${preAutos[0].startSec} must not snap over 0.5 s lead`);
});

it('Round 2 Astra F13: adjacent authorized slot auto pieces never merge past DAI_MAX_AUTO_AD_SEC (360 s)', async () => {
  const s1 = randomFrames(framesFor(180), rng(940));
  const s2 = randomFrames(framesFor(180), rng(941));
  const adVerb = randomFrames(framesFor(200), rng(942));
  const adRef2 = randomFrames(framesFor(180), rng(943));
  const adLoc2 = randomFrames(framesFor(180), rng(944));
  // Server slot is 380 s (200 s verbatim + 180 s swapped); each piece is <= 360 s, combined 380 s > 360 s.
  const refWords = concatWords(s1, adVerb, adRef2, s2);
  const locWords = concatWords(s1, adVerb, adLoc2, s2);
  const res = await aligned(directFixture(refWords, locWords, {
    ads: [{ startSec: s1.length * H, endSec: (s1.length + adVerb.length + adRef2.length) * H }],
  }));
  const autos = actions(res).filter(g => g.action === 'auto');
  assert.ok(autos.length >= 1);
  for (const g of autos) {
    assert.ok(g.endSec - g.startSec <= 360, `auto-skip span ${g.endSec - g.startSec} s must stay <= 360 s`);
  }
});

it('Round 2 Astra F10/F11 / Neon F4 / Carbon F3: movedPossibleAds trims short <8 s edits and tolerates minor run shift lag', async () => {
  const s1 = randomFrames(framesFor(420), rng(950));
  // Reference has a 30 s possibleAd at 150..180 s.
  // Case 1 (Astra F10): listener replaces a 4 s chunk in the middle (163..167 s) with different speech.
  // Local 32-word continuity windows must keep the 4 s edited speech out of the relocated possibleAd button!
  const editedLoc = new Uint16Array(s1);
  const editStartW = framesFor(163);
  const editWords = randomFrames(framesFor(4), rng(951));
  editedLoc.set(editWords, editStartW);
  const editedRes = await aligned(directFixture(s1, editedLoc, {
    possibleAds: [{ startSec: 150, endSec: 180 }],
  }));
  const editButtons = actions(editedRes).filter(g => g.kind === 'serverPossibleAd');
  const editMidSec = 165;
  for (const b of editButtons) {
    assert.ok(
      b.endSec <= 163.2 || b.startSec >= 166.8,
      `relocated possibleAd [${b.startSec}..${b.endSec}] must not cover 4 s edited audio around ${editMidSec} s`
    );
  }

  // Case 2 (Astra F11 / Neon F4 / Carbon F3): 1-word (64 ms) local codec lag inside an intact possibleAd still relocates cleanly.
  const preAd = randomFrames(framesFor(20), rng(952));
  const shiftedLoc = concatWords(preAd, s1);
  const shiftedRes = await aligned(directFixture(s1, shiftedLoc, {
    possibleAds: [{ startSec: 150, endSec: 180 }],
  }));
  const moved = actions(shiftedRes).filter(g => g.kind === 'serverPossibleAd');
  assert.equal(moved.length, 1, 'intact shifted possibleAd still relocates cleanly');
  assert.ok(moved[0].startSec >= 170.5 && moved[0].endSec <= 199.5);
});

it('Round 2 Neon F1: unreliable outer edge with unanchored reference slack withholds outer button', async () => {
  // Server has 30 s pre-roll + 200 s show. Listener damages the first 6 s of show (replacing with noise)
  // right after the 30 s pre-roll -> run[0].start stops ~6 s late into server show (leftSlack > 0, unreliable).
  const pre = randomFrames(framesFor(30), rng(960));
  const s1 = randomFrames(framesFor(200), rng(961));
  const s2 = randomFrames(framesFor(180), rng(962));
  const damaged = randomFrames(framesFor(6), rng(963));
  const refWords = concatWords(pre, s1, s2);
  const locWords = concatWords(pre, damaged, s1.slice(damaged.length), s2);
  const res = await aligned(directFixture(refWords, locWords, {
    ads: [{ startSec: 0, endSec: pre.length * H }],
  }));
  const acts = actions(res);
  // Every emitted action must stop strictly before the server show start (30 s); outer unreliable gap with slack is withheld.
  const showStart = pre.length * H;
  for (const g of acts) {
    assert.ok(g.endSec <= showStart + 0.1, `action [${g.startSec}..${g.endSec}] must not cover unanchored show past ${showStart}`);
  }
});

it('Round 2 Astra F12 / Neon F5 / Carbon F2: handles t=0 priming drift, late fixed-end window start, and trailing EOF drift', async () => {
  const pre = randomFrames(framesFor(25), rng(970));
  const s1 = randomFrames(framesFor(180), rng(971));
  const s2 = randomFrames(framesFor(180), rng(972));
  const post = randomFrames(framesFor(25), rng(973));
  const refWords = concatWords(s1, s2);
  const locWords = concatWords(pre, s1, s2, post);
  const base = directFixture(refWords, locWords);
  const origDecode = base.decode;

  // Simulate +0.128 s (2-word) decoder priming drift on every decode including t=0 and EOF!
  const res = await aligned({
    ...base,
    decode: async (startSec, durSec, deadlineMs) => {
      const actualStart = startSec + 0.128;
      const w = await origDecode(actualStart, durSec, deadlineMs);
      return { ...w, startSec: actualStart };
    },
  });
  const acts = actions(res);
  assert.equal(acts.length, 2, `both pre-roll and post-roll buttons survive t=0 and EOF drift: ${JSON.stringify(res.gaps)}`);
  assert.deepEqual(acts.map(g => g.action), ['button', 'button']);
});

it('Final check Carbon F1 / Neon F3: t=0 priming drift (1..8 words) matches verbatim pre-roll without skipping 1.5 s cold open or snapping to 0', async () => {
  const coldOpen = randomFrames(framesFor(1.5), rng(980));
  const pre30 = randomFrames(framesFor(30), rng(981));
  const s1 = randomFrames(framesFor(180), rng(982));
  const s2 = randomFrames(framesFor(180), rng(983));
  const refWords = concatWords(pre30, s1, s2);
  const locWithCold = concatWords(coldOpen, pre30, s1, s2);
  const coldEndSec = coldOpen.length * H;

  // Test every priming drift from 1 word (64 ms) up to DRIFT_LEAD_WORDS (8 words at the 0.5 s cap).
  for (let driftWords = 1; driftWords <= 8; driftWords += 1) {
    const driftSec = Math.min(0.5, driftWords * H);
    // Case A: 1.5 s cold open + verbatim 30 s server pre-roll -> auto-skips ONLY after cold open, 0.000 s cold open skipped!
    const baseCold = directFixture(refWords, locWithCold, {
      ads: [{ startSec: 0, endSec: pre30.length * H }],
    });
    const origCold = baseCold.decode;
    const resCold = await aligned({
      ...baseCold,
      decode: async (startSec, durSec, deadlineMs) => {
        const actualStart = startSec === 0 ? driftSec : startSec;
        const w = await origCold(actualStart, durSec, deadlineMs);
        return { ...w, startSec: actualStart };
      },
    });
    const coldAutos = actions(resCold).filter(g => g.action === 'auto');
    assert.equal(coldAutos.length, 1, `drift=${driftWords}: expected 1 verbatim pre-roll auto-skip, got ${JSON.stringify(resCold.gaps)}`);
    assert.ok(
      coldAutos[0].startSec >= coldEndSec,
      `drift=${driftWords}: auto-skip start ${coldAutos[0].startSec} must never enter cold open [0..${coldEndSec}]`
    );

    // Case B: verbatim 30 s pre-roll starting at t=0 with priming drift -> never snaps back over unread leading priming hops!
    const baseNoCold = directFixture(refWords, refWords, {
      ads: [{ startSec: 0, endSec: pre30.length * H }],
    });
    const origNoCold = baseNoCold.decode;
    const resNoCold = await aligned({
      ...baseNoCold,
      decode: async (startSec, durSec, deadlineMs) => {
        const actualStart = startSec === 0 ? driftSec : startSec;
        const w = await origNoCold(actualStart, durSec, deadlineMs);
        return { ...w, startSec: actualStart };
      },
    });
    const noColdAutos = actions(resNoCold).filter(g => g.action === 'auto');
    assert.equal(noColdAutos.length, 1, `drift=${driftWords} (no cold open): expected 1 auto-skip`);
    if (driftWords > 1) {
      assert.ok(
        noColdAutos[0].startSec >= driftSec,
        `drift=${driftWords}: must not snap unread priming hops [0..${driftSec}] back to 0 (got ${noColdAutos[0].startSec})`
      );
    }
  }
});

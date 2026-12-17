import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { parseDaiAnchors } from '../playback/daiAnchors';
import { alignDai, consistentChain, DAI_COVERAGE_MIN, DAI_EDGE_SAFETY_SEC, DaiAlignResult, DaiServerAds, Found } from '../playback/daiAlignment';
import { DAI_SPLICE_MARGIN_SEC } from '../playback/daiEdges';
import {
  anchorCandidates,
  DAI_FP_BAND_EDGES,
  DAI_FP_HOP_SEC,
  decideAnchorMatch,
  decodeBase64,
  decodeFrames,
  encodeFrames,
  encodeQuietMask,
  fingerprintPcm,
} from '../playback/daiFingerprint';
import { createWindowSearch, DAI_MAX_DECODED_SEC } from '../playback/daiSearch';
import {
  ANCHOR_FRAMES,
  anchorPlan,
  anchorsFor,
  buildCut,
  Cut,
  CutPart,
  fakeDecoder,
  inward,
  noisy,
  randomFrames,
  rng,
  wireAnchors,
} from './daiFixtures';

const NO_ADS: DaiServerAds = { adSegments: [], possibleAdSegments: [] };

/** Bits that differ between two descriptor runs, as a share. */
function ber(a: Uint16Array, b: Uint16Array): number {
  let bits = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    let x = a[i] ^ b[i];
    for (; x; x &= x - 1) bits += 1;
  }
  return bits / (16 * Math.min(a.length, b.length));
}

/** Speech-like 8 kHz PCM: voiced segments with moving formants, as the server's tests use. */
function speechPcm(sec: number, seed: number): Float32Array {
  const next = rng(seed);
  const out = new Float32Array(Math.round(sec * 8000));
  const seg = Math.round(0.22 * 8000);
  let phase = 0;
  for (let start = 0; start < out.length; start += seg) {
    const f0 = 110 + next() * 110;
    const formants = [450 + next() * 650, 1200 + next() * 900, 2200 + next() * 900];
    const weights = new Float64Array(18);
    for (let h = 1; h <= 17; h += 1) {
      const g = formants.reduce((sum, f, k) => sum + [0.9, 0.7, 0.5][k] * Math.exp(-(((f0 * h - f) / 300) ** 2)), 0.12);
      weights[h] = g / Math.sqrt(h);
    }
    const end = Math.min(out.length, start + seg);
    for (let i = start; i < end; i += 1) {
      phase += (2 * Math.PI * f0) / 8000;
      let v = (next() * 2 - 1) * 0.08;
      for (let h = 1; h <= 17; h += 1) v += Math.sin(phase * h) * weights[h];
      out[i] = v * (0.25 + 0.75 * Math.sin((Math.PI * (i - start)) / (end - start))) * 0.14;
    }
  }
  return out;
}

describe('dai-fp-v1 fingerprint', () => {
  it('uses the 17 frozen bands, bins 38 to 409 (297 to 3,203 Hz)', () => {
    assert.deepEqual([...DAI_FP_BAND_EDGES], [38, 44, 51, 58, 67, 77, 89, 102, 118, 135, 156, 179, 206, 237, 273, 314, 361, 410]);
  });

  it('gives D / 0.064 - 2 descriptors for D seconds, and the same bits at any loudness', () => {
    const pcm = speechPcm(10, 1);
    const frames = fingerprintPcm(pcm);
    assert.equal(frames.length, Math.floor((pcm.length - 1024) / 512));
    const louder = fingerprintPcm(pcm.map((v) => v * 2));
    assert.ok(ber(frames, louder) < 0.005, `BER ${ber(frames, louder)}`);
  });

  it('reads a place one hop off as unrelated, so the search tries every hop', () => {
    const frames = fingerprintPcm(speechPcm(20, 2));
    assert.ok(ber(frames.subarray(0, 200), frames.subarray(1, 201)) > 0.4);
  });

  it('round-trips the wire form and rejects malformed base64', () => {
    const frames = randomFrames(125, rng(3));
    assert.deepEqual(decodeFrames(encodeFrames(frames)), frames);
    assert.deepEqual(decodeFrames(encodeFrames(frames.subarray(0, 124))), frames.subarray(0, 124));
    assert.equal(decodeBase64('abc'), null);
    assert.equal(decodeBase64('ab=c'), null);
    assert.equal(decodeBase64('a$cd'), null);
    assert.equal(decodeFrames('AA=='), null); // one byte is no descriptor
  });

  it("reproduces the server's golden words bit for bit (notes-server daiFixtures.mjs goldenPcm)", () => {
    // 4 s of 8 kHz s16le from 32-bit integer arithmetic only, as the server builds it.
    const pcm = new Int16Array(4 * 8000);
    let seed = 2026;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    let period = 40;
    let amplitude = 0;
    for (let i = 0; i < pcm.length; i += 1) {
      if (i % 1760 === 0) {
        period = 40 + ((next() >>> 24) % 40);
        amplitude = Math.trunc((2000 + ((next() >>> 16) % 6000)) / ((i / 1760) % 5 === 4 ? 50 : 1));
      }
      pcm[i] = Math.trunc(((i % period) * 2 * amplitude) / period) - amplitude + ((next() >>> 20) & 1023) - 512;
    }
    const sha = (bytes: ArrayBufferView) => crypto.createHash('sha256').update(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)).digest('hex');
    assert.equal(sha(pcm), '4d40d02c40b388a156df113c4e1496b7821d9101d0cf1a0715405fd5c72e6b0f');
    const words = fingerprintPcm(Float32Array.from(pcm, (v) => v / 32768));
    assert.equal(words.length, 60);
    assert.deepEqual([...words.subarray(0, 4)].map((w) => w.toString(16).padStart(4, '0')), ['ca94', '536d', 'a52d', '5955']);
    assert.equal(sha(words), '7a5fccf516cf74869c55fd49387144d7a4c1f8b4f5720087a97fd2a723ced879');
  });
});

describe('dai-fp-v1: half a hop off the server grid', () => {
  // The listener's copy starts 32 ms later: every server word sits between two of its words.
  const pcm = speechPcm(30, 61);
  const next = rng(62);
  const copy = pcm.map((v) => v * 0.7 + (next() - 0.5) * 0.004);
  const anchor = fingerprintPcm(pcm).slice(150, 150 + ANCHOR_FRAMES);
  const at = 150 * DAI_FP_HOP_SEC;
  const phase = (skip: number) => fingerprintPcm(copy.subarray(skip));

  it('one phase reads the anchor near the 0.32 limit; a second, 32 ms later, finds it clean', () => {
    const onePhase = decideAnchorMatch(anchorCandidates(anchor, phase(256), 0.032, 0, 30), ANCHOR_FRAMES);
    assert.ok(!onePhase || onePhase.ber > 0.28, `one phase: ${JSON.stringify(onePhase)}`);
    const twoPhases = [...anchorCandidates(anchor, phase(256), 0.032, 0, 30), ...anchorCandidates(anchor, phase(512), 0.064, 0, 30)];
    const match = decideAnchorMatch(twoPhases, ANCHOR_FRAMES);
    assert.ok(match && match.ber < 0.1, JSON.stringify(match));
    assert.ok(Math.abs(match!.sec - at) < 1e-9);
  });

  it('the search places each phase 32 ms after the last', async () => {
    const search = createWindowSearch({
      decode: async (startSec, durationSec) => {
        const from = Math.round(startSec * 8000) + 256;
        const slice = copy.subarray(from, from + Math.round(durationSec * 8000));
        return { startSec: startSec + 0.032, phases: [fingerprintPcm(slice), fingerprintPcm(slice.subarray(256))], fileDurationSec: 29.9 };
      },
      now: () => 0,
    });
    const match = await search.find(anchor, 0, 25);
    assert.ok(match && match.ber < 0.1 && Math.abs(match.sec - at) < 1e-9, JSON.stringify(match));
  });
});

describe('dai-fp-v1 anchor match', () => {
  const next = rng(4);
  const track = randomFrames(2000, next);
  const anchor = track.slice(700, 700 + ANCHOR_FRAMES);
  const bits = ANCHOR_FRAMES * 16;

  /** The anchor with exactly `n` bits flipped. */
  const withErrors = (n: number) => {
    const out = new Uint16Array(anchor);
    for (let i = 0; i < n; i += 1) out[i % ANCHOR_FRAMES] ^= 1 << Math.floor(i / ANCHOR_FRAMES);
    return out;
  };
  const match = (a: Uint16Array, frames = track) => decideAnchorMatch(anchorCandidates(a, frames, 0, 0, 2000 * DAI_FP_HOP_SEC), a.length);

  it('finds an anchor at its place, at BER up to 0.32', () => {
    assert.equal(match(anchor)?.sec, 700 * DAI_FP_HOP_SEC);
    const atLimit = Math.floor(0.32 * bits);
    assert.equal(match(withErrors(atLimit))?.sec, 700 * DAI_FP_HOP_SEC);
    assert.equal(match(withErrors(atLimit + 1)), null);
  });

  it('rejects an anchor found twice unless the other place is 0.06 worse', () => {
    const twice = new Uint16Array(track);
    twice.set(anchor, 1500);
    assert.equal(match(anchor, twice), null);
    const marginBits = Math.ceil(0.06 * bits);
    const worse = new Uint16Array(track);
    const copy = withErrors(marginBits);
    worse.set(copy, 1500);
    assert.equal(match(anchor, worse)?.sec, 700 * DAI_FP_HOP_SEC);
    const tooClose = new Uint16Array(track);
    tooClose.set(withErrors(marginBits - 1), 1500);
    assert.equal(match(anchor, tooClose), null);
  });

  it('never matches unrelated audio', () => {
    for (let seed = 10; seed < 20; seed += 1) assert.equal(match(randomFrames(ANCHOR_FRAMES, rng(seed))), null);
  });
});

describe('daiAnchors (the lookup contract)', () => {
  const server = buildCut([randomFrames(9375, rng(5))], [{ adSec: 30 }, { block: 0 }], rng(6));
  const wire = wireAnchors(server);

  it('reads the server payload, anchors in server order', () => {
    const parsed = parseDaiAnchors(wire);
    assert.ok(parsed);
    assert.equal(parsed.blocks.length, 1);
    assert.deepEqual(parsed.anchors.map((a) => a.role), ['start', 'mid', 'end']);
    assert.equal(parsed.anchors[0].frames.length, ANCHOR_FRAMES);
  });

  it('ignores another version, sample rate, hop, more than 24 anchors or more than 13 blocks', () => {
    assert.equal(parseDaiAnchors({ ...wire, v: 2 }), null);
    assert.equal(parseDaiAnchors({ ...wire, sampleRate: 16000 }), null);
    assert.equal(parseDaiAnchors({ ...wire, frameHopSec: 0.032 }), null);
    const many = Array.from({ length: 25 }, () => (wire.anchors as unknown[])[0]);
    assert.equal(parseDaiAnchors({ ...wire, anchors: many }), null);
    // One valid anchor in the first block: 13 blocks are a final's most (12 ads), 14 are not.
    const first = (wire.anchors as Record<string, unknown>[])[0];
    const blocksOf = (n: number) => Array.from({ length: n }, (_, i) => ({ startSec: i === 0 ? 30 : 600 + i * 100, endSec: i === 0 ? 600 : 650 + i * 100 }));
    assert.ok(parseDaiAnchors({ ...wire, blocks: blocksOf(13), anchors: [first] }));
    assert.equal(parseDaiAnchors({ ...wire, blocks: blocksOf(14), anchors: [first] }), null);
    assert.equal(parseDaiAnchors(null), null);
  });

  it('serves nothing when any part is damaged, as the server checks it', () => {
    assert.equal(parseDaiAnchors({ ...wire, blocks: [{ startSec: 50, endSec: 40 }] }), null);
    const anchors = wire.anchors as Record<string, unknown>[];
    const damaged = [
      [{ ...anchors[0], refSec: 1000 }, ...anchors.slice(1)], // outside its block
      [{ ...anchors[0], refSec: (wire.blocks as { startSec: number }[])[0].startSec - 0.064 }, ...anchors.slice(1)],
      [anchors[0], { ...anchors[1], fp: 'AAAA' }, anchors[2]], // not 124 words
      [anchors[0], { ...anchors[1], fp: encodeFrames(randomFrames(125, rng(8))) }, anchors[2]],
      [anchors[0], { ...anchors[1], fp: encodeFrames(randomFrames(123, rng(8))) }, anchors[2]],
      [anchors[0], anchors[1], { ...anchors[2], role: 'side' }],
      [anchors[1], anchors[0], anchors[2]], // out of time order
      [anchors[0], anchors[0], anchors[2]],
    ];
    for (const list of damaged) assert.equal(parseDaiAnchors({ ...wire, anchors: list }), null);
  });

  it('reads each edge’s quiet mask with its words, one bit a word, and nowhere else (final check, Carbon F1)', () => {
    const anchors = wire.anchors as Record<string, unknown>[];
    const parsed = parseDaiAnchors(wire)!;
    const [start, , end] = parsed.anchors;
    assert.equal(start.beforeQuiet?.length, start.before?.length);
    assert.equal(end.afterQuiet?.length, end.after?.length);
    const quiet = Uint8Array.from({ length: start.before!.length }, (_, j) => (j >= 10 && j < 20 ? 1 : 0));
    const marked = parseDaiAnchors({ ...wire, anchors: [{ ...anchors[0], beforeQuiet: encodeQuietMask(quiet) }, ...anchors.slice(1)] })!;
    assert.deepEqual([...marked.anchors[0].beforeQuiet!], [...quiet]);
    assert.notEqual(marked.id, parsed.id, 'the mask is part of the payload');
    // A payload without masks (a record stored before them): no word of the server's counts as quiet.
    const { beforeQuiet: _b, ...bare } = anchors[0];
    assert.equal(parseDaiAnchors({ ...wire, anchors: [bare, ...anchors.slice(1)] })!.anchors[0].beforeQuiet, undefined);
    // A bit past the last word: the mask of one more word, read for its own count.
    assert.notEqual(start.before!.length % 8, 0);
    const stray = encodeQuietMask(Uint8Array.from({ length: start.before!.length + 1 }, (_, j) => (j === start.before!.length ? 1 : 0)));
    const damaged = [
      { ...anchors[0], beforeQuiet: encodeQuietMask(new Uint8Array(start.before!.length + 8)) },
      { ...anchors[0], beforeQuiet: encodeQuietMask(new Uint8Array(start.before!.length - 8)) },
      { ...anchors[0], beforeQuiet: stray },
      { ...anchors[0], beforeQuiet: 7 },
      { ...anchors[0], afterQuiet: anchors[2].afterQuiet },
      { ...anchors[0], before: undefined },
    ];
    for (const anchor of damaged) assert.equal(parseDaiAnchors({ ...wire, anchors: [anchor, ...anchors.slice(1)] }), null, JSON.stringify(anchor).slice(0, 60));
  });

  it('names the payload: other anchors, another id', () => {
    const a = parseDaiAnchors(wire)!;
    assert.equal(parseDaiAnchors(wire)!.id, a.id);
    const anchors = wire.anchors as Record<string, unknown>[];
    const moved = { ...wire, anchors: [{ ...anchors[0], refSec: (anchors[0].refSec as number) + 0.064 }, ...anchors.slice(1)] };
    assert.notEqual(parseDaiAnchors(moved)!.id, a.id);
  });
});

/** An hour-long episode in three blocks; the server's cut and listeners' cuts share its content. */
const CONTENT_SEC = [1200, 900, 1100];
const content = CONTENT_SEC.map((sec, i) => randomFrames(Math.round(sec / DAI_FP_HOP_SEC), rng(100 + i)));
const serverCut = (parts: CutPart[] = [{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 30 }]) =>
  buildCut(content, parts, rng(200));
/** A listener's cut: its own ads, and its content re-encoded (12% of bits flipped). */
function listenerCut(parts: CutPart[], seed = 300): Cut {
  const cut = buildCut(content, parts, rng(seed));
  return { ...cut, frames: noisy(cut.frames, 0.12, rng(seed + 1)) };
}

async function align(server: Cut, listener: Cut, serverAds = NO_ADS, extra: Partial<Parameters<typeof alignDai>[0]> = {}) {
  const decoder = fakeDecoder(listener);
  const result = await alignDai({ anchors: anchorsFor(server), serverAds, serverDurationSec: server.durationSec, decode: decoder.decode, now: () => 0, ...extra });
  return { result, decoder };
}

function adsOf(result: DaiAlignResult) {
  assert.equal(result.status, 'aligned', JSON.stringify(result));
  return result.status === 'aligned' ? result : null!;
}

/**
 * A synthetic word is one hop of audio, a real one three (two frames of 1024 samples): an end edge
 * found by edge words reads two hops after the synthetic content's end (inward, never into show).
 */
const SYNTHETIC_TAIL_SEC = 2 * DAI_FP_HOP_SEC;

/**
 * Derived ads equal the listener's own moved inward where they touch show content: by the splice
 * margin where edge words found the splice (to a word, and the 0.1 s the app keeps), by the safety
 * margin where they could not. Never past the true edge into show content.
 */
function assertAds(
  actual: { startSec: number; endSec: number }[],
  truth: { startSec: number; endSec: number }[],
  durationSec: number,
  marginSec = DAI_SPLICE_MARGIN_SEC
) {
  const tail = marginSec === DAI_SPLICE_MARGIN_SEC ? SYNTHETIC_TAIL_SEC : 0;
  const expected = inward(truth, durationSec, marginSec).map((e) => ({ ...e, startSec: e.startSec > 0.05 ? e.startSec + tail : e.startSec }));
  assert.equal(actual.length, expected.length, `${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`);
  actual.forEach((a, i) => {
    assert.ok(Math.abs(a.startSec - expected[i].startSec) <= 0.15, `start ${a.startSec} vs ${expected[i].startSec}`);
    assert.ok(Math.abs(a.endSec - expected[i].endSec) <= 0.15, `end ${a.endSec} vs ${expected[i].endSec}`);
    assert.ok(a.startSec >= truth[i].startSec - 1e-9 && a.endSec <= truth[i].endSec + 1e-9, 'never past the ad into show content');
  });
}

describe('DAI alignment: synthetic cuts', () => {
  const server = serverCut();

  it('pre-roll swap: 30 s on the server, 40 s here, auto-skipped; 75 s here, the Skip Ad button (review round 2, Astra F3)', async () => {
    const listener = listenerCut([{ adSec: 40 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 30 }]);
    const { result, decoder } = await align(server, listener);
    const r = adsOf(result);
    assertAds(r.adSegments, listener.ads, listener.durationSec);
    assert.equal(r.coverage, 1);
    assert.ok(decoder.decodedSec() <= DAI_MAX_DECODED_SEC);
    // More than one ad spot (15 s) longer than the server's: it may hold added show.
    const longer = listenerCut([{ adSec: 75 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 30 }]);
    const l = adsOf((await align(server, longer)).result);
    assertAds(l.adSegments, longer.ads.slice(1), longer.durationSec);
    assertAds(l.possibleAdSegments, longer.ads.slice(0, 1), longer.durationSec);
  });

  it('server cut without a pre-roll or a post-roll: those of the listener are the Skip Ad button only', async () => {
    // Its server had no ad there: the region may be an editorial intro or outro (review Astra F7).
    const noPreNoPost = serverCut([{ block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }]);
    const listener = listenerCut([{ adSec: 45 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 40 }]);
    const r = adsOf((await align(noPreNoPost, listener)).result);
    assertAds(r.adSegments, listener.ads.slice(1, 3), listener.durationSec);
    // The server's track starts and ends with show: its edge words agree to their far end there
    // (the track's own ends), so those edges sit the splice margin inside it.
    assertAds(r.possibleAdSegments, [listener.ads[0], listener.ads[3]], listener.durationSec, DAI_SPLICE_MARGIN_SEC);
  });

  it('mid-rolls longer, shorter and unsold: exact, and nothing where no ad was sold', async () => {
    const listener = listenerCut([{ adSec: 30 }, { block: 0 }, { adSec: 110 }, { block: 1 }, { block: 2 }, { adSec: 30 }]);
    const r = adsOf((await align(server, listener)).result);
    assertAds(r.adSegments, listener.ads, listener.durationSec);
    assert.equal(r.adSegments.length, 3);
    const shorter = listenerCut([{ adSec: 30 }, { block: 0 }, { adSec: 20 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 30 }], 301);
    assertAds(adsOf((await align(server, shorter)).result).adSegments, shorter.ads, shorter.durationSec);
  });

  it('post-roll swap: 30 s on the server, 45 s here, auto-skipped to the end; 90 s here, the Skip Ad button', async () => {
    const listener = listenerCut([{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 45 }]);
    const r = adsOf((await align(server, listener)).result);
    assertAds(r.adSegments, listener.ads, listener.durationSec);
    assert.ok(Math.abs(r.adSegments[3].endSec - listener.durationSec) <= 0.1);
    const longer = listenerCut([{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 90 }]);
    const l = adsOf((await align(server, longer)).result);
    assertAds(l.possibleAdSegments, longer.ads.slice(3), longer.durationSec);
  });

  it('an ad inserted inside a block (no server ad there) is never skipped; the rest line up', async () => {
    const listener = listenerCut([
      { adSec: 30 }, { block: 0, toSec: 700 }, { adSec: 90 }, { block: 0, fromSec: 700 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 30 },
    ]);
    const r = adsOf((await align(server, listener)).result);
    const [inserted] = listener.ads.filter((ad) => ad.startSec > 700 && ad.endSec < 900);
    assert.ok(inserted);
    assert.ok(r.adSegments.every((ad) => ad.endSec <= inserted.startSec || ad.startSec >= inserted.endSec));
    assertAds(r.adSegments, listener.ads.filter((ad) => ad !== inserted), listener.durationSec);
  });

  it('a different episode with the same 20 s intro jingle is not this cut: nothing changes', async () => {
    const jingle = content[0].subarray(0, Math.round(20 / DAI_FP_HOP_SEC));
    const other = [0, 1, 2].map((i) => randomFrames(content[i].length, rng(900 + i)));
    other[0].set(jingle, 0);
    const otherEpisode = buildCut(other, [{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }], rng(901));
    const { result, decoder } = await align(server, otherEpisode);
    assert.equal(result.status, 'divergent');
    // Two misses before two matches end it: about one window and a half (without that rule, 505 s).
    assert.ok(decoder.decodedSec() <= 400, `quick reject decoded ${decoder.decodedSec()} s`);
  });

  it('a cut missing too much of the server content is divergent; enough of it is aligned', async () => {
    // Block 2 is 34% of the content: without it 66% remains (aligned); without 1 and 2, 38% (divergent).
    const without2 = listenerCut([{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 30 }]);
    const r = adsOf((await align(server, without2)).result);
    assert.ok(r.coverage >= DAI_COVERAGE_MIN && r.coverage < 0.7);
    assertAds(r.adSegments, without2.ads.slice(0, 2), without2.durationSec);
    const onlyFirst = listenerCut([{ adSec: 30 }, { block: 0 }, { adSec: 30 }]);
    const { result } = await align(server, onlyFirst);
    assert.equal(result.status, 'divergent');
    assert.ok(result.status === 'divergent' && result.coverage > 0.3 && result.coverage < DAI_COVERAGE_MIN);
  });

  it('an edge whose anchor is not found gives no ad next to it', async () => {
    const listener = listenerCut([{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 30 }]);
    const plan = anchorPlan(server.blocks);
    const anchors = anchorsFor(server, plan);
    const endOf1 = anchors.anchors.findIndex((a) => a.blockIndex === 1 && a.role === 'end');
    anchors.anchors[endOf1] = { ...anchors.anchors[endOf1], frames: randomFrames(ANCHOR_FRAMES, rng(77)) };
    const result = await alignDai({ anchors, serverAds: NO_ADS, serverDurationSec: server.durationSec, decode: fakeDecoder(listener).decode, now: () => 0 });
    const r = adsOf(result);
    assertAds(r.adSegments, [listener.ads[0], listener.ads[1], listener.ads[3]], listener.durationSec);
  });

  it('never skips show content: every edge next to it is at least its margin inside the ad', async () => {
    const listener = listenerCut([{ adSec: 40 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 30 }]);
    const r = adsOf((await align(server, listener)).result);
    assert.equal(r.adSegments.length, listener.ads.length);
    for (const ad of r.adSegments) {
      const truth = listener.ads.find((t) => t.startSec < ad.endSec && t.endSec > ad.startSec)!;
      if (truth.startSec > 0) assert.ok(ad.startSec >= truth.startSec + DAI_SPLICE_MARGIN_SEC - 1e-6, `start ${ad.startSec} of ${truth.startSec}`);
      else assert.equal(ad.startSec, 0);
      if (truth.endSec < listener.durationSec - 0.05) assert.ok(ad.endSec <= truth.endSec - DAI_SPLICE_MARGIN_SEC + 1e-6, `end ${ad.endSec} of ${truth.endSec}`);
    }
    // Without edge words (an older server) no edge is checked: the Skip Ad button only, 1 s inside.
    const unchecked = adsOf((await align(server, listener, NO_ADS, { anchors: anchorsFor(server, undefined, false) })).result);
    assert.equal(unchecked.adSegments.length, 0);
    assertAds(unchecked.possibleAdSegments, listener.ads, listener.durationSec, DAI_EDGE_SAFETY_SEC);
  });

  it('a block whose middle changed (most checkpoints missed) does not count, though its edges still give ads', async () => {
    const edited = content.map((c, i) => {
      if (i !== 0) return c;
      const e = new Uint16Array(c);
      e.set(randomFrames(Math.round(600 / DAI_FP_HOP_SEC), rng(5)), Math.round(400 / DAI_FP_HOP_SEC));
      return e;
    });
    const cut = buildCut(edited, [{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 30 }], rng(9));
    const listener = { ...cut, frames: noisy(cut.frames, 0.12, rng(10)) };
    const { result, decoder } = await align(server, listener);
    const r = adsOf(result);
    const length = (b: { startSec: number; endSec: number }) => b.endSec - b.startSec;
    const expected = (length(server.blocks[1]) + length(server.blocks[2])) / server.blocks.reduce((sum, b) => sum + length(b), 0);
    assert.ok(Math.abs(r.coverage - expected) < 1e-9, `coverage ${r.coverage} vs ${expected}`);
    assertAds(r.adSegments, listener.ads, listener.durationSec);
    assert.ok(decoder.decodedSec() <= DAI_MAX_DECODED_SEC);
  });

  it('stops as divergent once missed blocks leave less than 55% of the content possible', async () => {
    // Block 0 of this episode, then an hour of something else: the search stops at block 2's start.
    const other = randomFrames(Math.round(2000 / DAI_FP_HOP_SEC), rng(31));
    const cut = buildCut([content[0], other], [{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }], rng(32));
    const listener = { ...cut, frames: noisy(cut.frames, 0.12, rng(33)) };
    // A budget this run cannot reach: the stop is the bound's.
    const { result } = await align(server, listener, NO_ADS, { maxDecodedSec: 100_000 });
    assert.equal(result.status, 'divergent', JSON.stringify(result));
    assert.ok(result.status === 'divergent' && result.coverage > 0.3 && result.coverage < DAI_COVERAGE_MIN);
    // Block 2's start missed: the search ends there, before its checkpoints and end (344 s; to the
    // end of the file without the bound, 820 s).
    assert.ok(result.decodedSec < 500, `decoded ${result.decodedSec}`);
  });

  it('a gap under 10 s is no ad; over 360 s only the Skip Ad button', async () => {
    const listener = listenerCut([{ adSec: 8 }, { block: 0 }, { adSec: 300 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 400 }]);
    const r = adsOf((await align(server, listener)).result);
    assertAds(r.adSegments, [listener.ads[1], listener.ads[2]], listener.durationSec);
    assertAds(r.possibleAdSegments, [listener.ads[3]], listener.durationSec);
    assert.ok(r.adSegments.every((ad) => (ad.confidence ?? 0) >= 0.75));
  });

  it("keeps a server ad's sponsor only where the local ad is as long", async () => {
    const serverAds: DaiServerAds = {
      adSegments: [
        { startSec: 1230, endSec: 1290, sponsor: 'Same Length', confidence: 0.9, source: 'ai' },
        { startSec: 2190, endSec: 2280, sponsor: 'Swapped', confidence: 0.9, source: 'ai' },
      ],
      possibleAdSegments: [],
    };
    const listener = listenerCut([{ adSec: 30 }, { block: 0 }, { adSec: 61 }, { block: 1 }, { adSec: 45 }, { block: 2 }, { adSec: 30 }]);
    const r = adsOf((await align(server, listener, serverAds)).result);
    assert.equal(r.adSegments[1].sponsor, 'Same Length');
    assert.equal(r.adSegments[2].sponsor, undefined);
  });

  it("moves the server's possible ads inside a block by its shift, only where anchors agree", async () => {
    const serverAds: DaiServerAds = {
      adSegments: [],
      possibleAdSegments: [
        { startSec: 1500, endSec: 1530, confidence: 0.6, source: 'ai' },
        { startSec: 400, endSec: 430, confidence: 0.6, source: 'ai' },
      ],
    };
    // Block 0 has an ad inserted 500 s in: its anchors after it disagree with the ones before.
    const listener = listenerCut([
      { adSec: 30 }, { block: 0, toSec: 500 }, { adSec: 90 }, { block: 0, fromSec: 500 }, { adSec: 80 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 30 },
    ]);
    const r = adsOf((await align(server, listener, serverAds)).result);
    // Block 1 is shifted by +90 (inserted) + 20 (longer mid-roll) = 110 s.
    // Moved inward by the margin too (review DeepSeek F3): the server's edges are whole seconds.
    assertAds(r.possibleAdSegments, [{ startSec: 1610, endSec: 1640 }], listener.durationSec, DAI_EDGE_SAFETY_SEC);
  });
});

describe('DAI alignment: budgets and failures change nothing', () => {
  const server = serverCut();
  const listener = listenerCut([{ adSec: 75 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 30 }]);

  it('stops at the decode budget', async () => {
    const { result } = await align(server, listener, NO_ADS, { maxDecodedSec: 200 });
    assert.deepEqual([result.status, result.status === 'failed' && result.reason], ['failed', 'budget']);
    assert.ok(result.decodedSec <= 200);
  });

  it('stops at the wall-clock budget', async () => {
    let clock = 0;
    const decoder = fakeDecoder(listener, () => {
      clock += 400;
    });
    const result = await alignDai({ anchors: anchorsFor(server), serverAds: NO_ADS, serverDurationSec: server.durationSec, decode: decoder.decode, now: () => clock });
    assert.deepEqual([result.status, result.status === 'failed' && result.reason], ['failed', 'timeout']);
    assert.ok(decoder.calls.length <= 9);
  });

  it('a decode error, an empty window or a window elsewhere fails the run', async () => {
    const throwing = await alignDai({ anchors: anchorsFor(server), serverAds: NO_ADS, serverDurationSec: server.durationSec, decode: async () => { throw new Error('codec'); }, now: () => 0 });
    assert.equal(throwing.status === 'failed' && throwing.reason, 'decode');
    const misplaced = await alignDai({
      anchors: anchorsFor(server),
      serverAds: NO_ADS,
      decode: async (startSec) => ({ startSec: startSec + 30, phases: [listener.frames.slice(0, 900)], fileDurationSec: listener.durationSec }),
      now: () => 0,
    });
    assert.equal(misplaced.status === 'failed' && misplaced.reason, 'decode');
    // A decoder that lands 30 s early (a bad seek) and reads the length asked: its window ends
    // before the search needs, which must not pass for the file's end.
    const decoder = fakeDecoder(listener);
    const early = await alignDai({
      anchors: anchorsFor(server),
      serverAds: NO_ADS,
      decode: (startSec, durationSec, deadlineMs) => decoder.decode(startSec >= 30 ? startSec - 30 : startSec, durationSec, deadlineMs),
      now: () => 0,
    });
    assert.equal(early.status === 'failed' && early.reason, 'decode', 'a window from elsewhere than asked is a decode error');
    const noLength = await alignDai({
      anchors: anchorsFor(server),
      serverAds: NO_ADS,
      decode: async (startSec) => ({ startSec, phases: [new Uint16Array(900)], fileDurationSec: 0 }),
      now: () => 0,
    });
    assert.equal(noLength.status === 'failed' && noLength.reason, 'decode');
  });

  it('stops when told to (the file deleted, the app suspended)', async () => {
    let calls = 0;
    const decoder = fakeDecoder(listener, () => {
      calls += 1;
    });
    const result = await alignDai({ anchors: anchorsFor(server), serverAds: NO_ADS, serverDurationSec: server.durationSec, decode: decoder.decode, now: () => 0, shouldStop: () => calls >= 3 });
    assert.deepEqual([result.status, result.status === 'failed' && result.reason], ['failed', 'cancelled']);
    assert.equal(calls, 3);
  });

  it('a search that reaches the real end of a file whose length was an estimate just ends there', async () => {
    const without2 = listenerCut([{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 30 }]);
    const estimated = { ...without2, durationSec: without2.durationSec + 40 };
    const r = adsOf(await alignDai({ anchors: anchorsFor(server), serverAds: NO_ADS, serverDurationSec: server.durationSec, decode: fakeDecoder(estimated).decode, now: () => 0 }));
    assertAds(r.adSegments, without2.ads.slice(0, 2), without2.durationSec);
  });
});

describe('DAI alignment: from PCM, as the native decoder sees it', () => {
  it('finds the splices of a cut shifted by non-hop amounts, quieter, to a few words, never into show content', async () => {
    const blocks = [speechPcm(90, 41), speechPcm(70, 42), speechPcm(80, 43)];
    const tone = (sec: number, hz: number) => Float32Array.from({ length: Math.round(sec * 8000) }, (_, i) => 0.2 * Math.sin((2 * Math.PI * hz * i) / 8000) * (i % 4000 < 2000 ? 1 : 0.3));
    const concat = (parts: Float32Array[]) => {
      const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      return out;
    };
    const serverPcm = concat([tone(20, 700), blocks[0], tone(30, 900), blocks[1], tone(25, 1100), blocks[2]]);
    const serverFrames = fingerprintPcm(serverPcm);
    const serverBlocks = [{ startSec: 20, endSec: 110 }, { startSec: 140, endSec: 210 }, { startSec: 235, endSec: 315 }];
    const anchors = anchorsFor({ frames: serverFrames, blocks: serverBlocks });
    const pre = 37.37;
    const mid1 = 52.21;
    const mid2 = 13.05;
    const next = rng(44);
    const listenerPcm = concat([speechPcm(pre, 45), blocks[0], tone(mid1, 1300), blocks[1], speechPcm(mid2, 46), blocks[2], tone(15, 500)]).map(
      (v) => v * 0.5 + (next() - 0.5) * 0.002
    );
    const fileDurationSec = listenerPcm.length / 8000;
    const decode = async (startSec: number, durationSec: number) => {
      const from = Math.round(startSec * 8000);
      const slice = listenerPcm.subarray(from, Math.min(listenerPcm.length, from + Math.round(durationSec * 8000)));
      return { startSec: from / 8000, phases: [fingerprintPcm(slice), fingerprintPcm(slice.subarray(256))], fileDurationSec };
    };
    const serverDurationSec = serverPcm.length / 8000;
    const r = adsOf(await alignDai({ anchors, serverAds: NO_ADS, serverDurationSec, decode, now: () => 0 }));
    // The pre-roll (37 s here, 20 s on the server) is more than one ad spot longer: the button.
    const truth = [
      { startSec: pre + 90, endSec: pre + 90 + mid1 },
      { startSec: pre + 90 + mid1 + 70, endSec: pre + 90 + mid1 + 70 + mid2 },
    ];
    assert.equal(r.adSegments.length, truth.length, JSON.stringify(r.adSegments));
    // The server's cut ends with show content: the listener's tail is the Skip Ad button only.
    const tailStart = pre + 90 + mid1 + 70 + mid2 + 80;
    assert.equal(r.possibleAdSegments.length, 2);
    assert.ok(r.possibleAdSegments[0].startSec === 0 && pre - r.possibleAdSegments[0].endSec >= 0.35);
    assert.ok(r.possibleAdSegments[1].startSec - tailStart >= 0.35 && r.possibleAdSegments[1].startSec - tailStart <= 0.85);
    // Edge words find each splice to a few words: every edge next to show is inside the ad by the
    // splice margin give or take that (0.35 to 0.85 s; never into show).
    const inside = (sec: number) => assert.ok(sec >= 0.35 && sec <= 0.85, `${sec.toFixed(3)} s inside the ad`);
    r.adSegments.forEach((ad, i) => {
      if (truth[i].startSec > 0) inside(ad.startSec - truth[i].startSec);
      else assert.equal(ad.startSec, 0);
      inside(truth[i].endSec - ad.endSec);
    });
  });
});

describe('DAI alignment: the consistent chain', () => {
  const found = (blockIndex: number, refSec: number, localSec: number, ber = 0.1): Found => ({
    anchor: { blockIndex, role: 'mid', refSec, frames: new Uint16Array(124) },
    localSec,
    ber,
  });

  it('drops a match where the content between would have shrunk; an ad slot may shrink', () => {
    const oneBlock = [{ startSec: 0, endSec: 1000 }];
    // 300 s of content between the last two, but only 250 s of file: one of them is wrong.
    const chain = consistentChain([found(0, 10, 110), found(0, 500, 600), found(0, 800, 850)], oneBlock);
    assert.deepEqual(chain.map((f) => f.anchor.refSec), [10, 500]);
    const twoBlocks = [{ startSec: 0, endSec: 100 }, { startSec: 200, endSec: 300 }];
    // 100 s of content between, 200 s on the server's clock: the listener's ad was shorter.
    assert.equal(consistentChain([found(0, 50, 60), found(1, 250, 180)], twoBlocks).length, 2);
    assert.equal(consistentChain([found(0, 50, 60), found(1, 250, 150)], twoBlocks).length, 1);
  });

  it('between equal chains keeps the one with fewer bit errors', () => {
    const blocks = [{ startSec: 0, endSec: 1000 }];
    // [A, B] and [A, C] are both consistent, B and C not with each other: C has fewer errors.
    const chain = consistentChain([found(0, 10, 110, 0.1), found(0, 500, 700, 0.3), found(0, 510, 650, 0.05)], blocks);
    assert.deepEqual(chain.map((f) => f.localSec), [110, 650]);
    // Never two matches at one server time.
    assert.equal(consistentChain([found(0, 500, 600), found(0, 500, 700)], blocks).length, 1);
  });
});

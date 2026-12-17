/**
 * DAI alignment's search and budgets (ADR-047, review round 1): a rival anywhere in an end,
 * `both` or checkpoint anchor's window counts; a start anchor may settle at its first place, which
 * can only shorten the ad before it; the margin sees every place within reach; each decode is
 * charged whole, gets the time left as its deadline and is abandoned past it; nothing is kept from
 * a run stopped or out of time on its last decode. Also the player's side: an aligned file keeps
 * sponsor chapters, and a long Skip Ad button survives.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { alignDai, DaiAlignResult, DaiServerAds } from '../playback/daiAlignment';
import { anchorCandidates, DAI_FP_HOP_SEC, decideAnchorMatch } from '../playback/daiFingerprint';
import { DAI_DECODER_WARMUP_SEC } from '../playback/daiSearch';
import { resolveAlignedAdSegments } from '../playback/smartSkip';
import type { Chapter } from '../../models/types';
import { anchorPlan, anchorsFor, buildCut, Cut, CutPart, fakeDecoder, framesFor, noisy, randomFrames, rng } from './daiFixtures';

const NO_ADS: DaiServerAds = { adSegments: [], possibleAdSegments: [] };
type Span = { startSec: number; endSec: number };

const SHOW = [240, 300, 280, 16].map((sec, i) => randomFrames(framesFor(sec), rng(800 + i)));
const [A, B, C, J] = [0, 1, 2, 3];

function serverOf(parts: CutPart[], content: readonly Uint16Array[] = SHOW): Cut {
  const c = buildCut(content, parts, rng(12));
  const order = parts.filter((p): p is { block: number } => 'block' in p).map((p) => p.block);
  return { ...c, blocks: order.map((b) => c.blocks[b]) };
}

function listenerOf(parts: CutPart[], seed: number, content: readonly Uint16Array[] = SHOW): Cut {
  const c = buildCut(content, parts, rng(seed));
  return { ...c, frames: noisy(c.frames, 0.1, rng(seed + 1)) };
}

async function run(server: Cut, listener: Cut, extra: Partial<Parameters<typeof alignDai>[0]> = {}) {
  const decoder = fakeDecoder(listener);
  const result = await alignDai({ anchors: anchorsFor(server), serverAds: NO_ADS, serverDurationSec: server.durationSec, decode: decoder.decode, now: () => 0, ...extra });
  return { result, decoder };
}

const overlaps = (a: Span, b: Span) => a.startSec < b.endSec && b.startSec < a.endSec;
const ads = (r: DaiAlignResult) => (r.status === 'aligned' ? [...r.adSegments, ...r.possibleAdSegments] : []);

/** `content` with block `into`'s frames from `atSec` replaced by block `from`'s frames from `fromSec` (a repeat). */
function withRepeat(content: readonly Uint16Array[], into: number, atSec: number, from: number, fromSec: number, sec: number): Uint16Array[] {
  const out = content.map((c) => Uint16Array.from(c));
  out[into].set(content[from].subarray(framesFor(fromSec), framesFor(fromSec + sec)), framesFor(atSec));
  return out;
}

describe('DAI search: every place within reach', () => {
  const parts: CutPart[] = [{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 20 }];

  it("an end anchor's equally good place later in its window: no match, and nothing skipped over the show (review Astra F3)", async () => {
    // Block A repeats its closing 12 s at 116 s; the listener has 128 s inserted at 60 s, so A's
    // end anchor is searched one slot wide and its first place in that window is the repeat.
    const repeating = withRepeat(SHOW, A, 116, A, 226, 12);
    const server = serverOf(parts, repeating);
    const listener = listenerOf([{ adSec: 30 }, { block: A, toSec: 60 }, { adSec: 128 }, { block: A, fromSec: 60 }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 20 }], 51, repeating);
    const { result } = await run(server, listener);
    const showA = { startSec: 30 + 60 + 128, endSec: 30 + 240 + 128 };
    for (const ad of ads(result)) assert.ok(!overlaps(ad, showA), `${JSON.stringify(ad)} over block A`);
  });

  it("a short block's jingle repeated in the ad before it: rejected, never skipped (review GLM F1)", async () => {
    const server = serverOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: J }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }]);
    // The listener's ad before J holds J's audio (a house promo) 166 s before J itself: a tile
    // earlier, so only reading the whole window sees both.
    const promo: CutPart[] = [{ adSec: 10 }, { block: J }, { adSec: 150 }];
    const listener = listenerOf([{ adSec: 30 }, { block: A }, ...promo, { block: J }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }], 52);
    const { result } = await run(server, listener);
    const showJ = listener.blocks[J];
    for (const ad of ads(result)) assert.ok(!overlaps(ad, showJ), `${JSON.stringify(ad)} over the jingle block`);
  });

  it('a start anchor settles at its first place: a copy of it in the ad before only shortens that ad', async () => {
    const server = serverOf(parts);
    // 40 s before B, the listener's ad plays B's opening 12 s (B's start anchor among them).
    const listener = listenerOf([{ adSec: 30 }, { block: A }, { adSec: 20 }, { block: B, toSec: 12 }, { adSec: 28 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 20 }], 53);
    const { result } = await run(server, listener);
    const showB = listener.blocks[B];
    const showA = listener.blocks[A];
    for (const ad of ads(result)) assert.ok(!overlaps(ad, showB) && !overlaps(ad, showA), `${JSON.stringify(ad)} over the show`);
  });

  it('a rival whose first second is damaged still spoils the margin (review Astra F4)', () => {
    const next = rng(9);
    const anchor = randomFrames(124, next);
    const frames = randomFrames(600, next);
    const place = (at: number, ber: number, damagedWords: number) => {
      const copy = noisy(anchor, ber, next);
      for (let i = 0; i < damagedWords; i += 1) copy[i] = Math.floor(next() * 65536);
      frames.set(copy, at);
    };
    place(50, 0.13, 0);
    // Later and better overall, but its first 16 words are unrelated: the old prefix stage dropped it.
    place(400, 0.06, 16);
    const candidates = anchorCandidates(anchor, frames, 0, 0, 600 * DAI_FP_HOP_SEC);
    assert.ok(candidates.some((c) => Math.abs(c.sec - 400 * DAI_FP_HOP_SEC) < 1e-9), 'the damaged rival is a candidate');
    assert.equal(decideAnchorMatch(candidates, 124), null);
  });

  it('a block without an edge anchor is out before any decode: under 55% possible decodes nothing (review Neon F9)', async () => {
    const server = serverOf(parts);
    // Only C keeps its anchors: 280 of 820 s of show can count.
    const plan = anchorPlan(server.blocks).filter((a) => a.blockIndex === 2);
    const decoder = fakeDecoder(listenerOf(parts, 54));
    const result = await alignDai({ anchors: anchorsFor(server, plan), serverAds: NO_ADS, decode: decoder.decode, now: () => 0 });
    assert.equal(result.status, 'divergent');
    assert.equal(decoder.calls.length, 0);
  });

  it('a window never reaches past the ad time the file can still hold', async () => {
    const server = serverOf(parts);
    // 20 s of ads in all, one of them inside A: A's end anchor is searched wide, but only so far.
    const listener = listenerOf([{ adSec: 5 }, { block: A, toSec: 100 }, { adSec: 10 }, { block: A, fromSec: 100 }, { adSec: 5 }, { block: B }, { block: C }], 55);
    const { result, decoder } = await run(server, listener);
    assert.equal(result.status, 'aligned');
    const lastEnd = Math.max(...decoder.calls.map((c) => c.startSec + c.durationSec));
    assert.ok(lastEnd <= listener.durationSec + 1);
    // The wide search of A's end reads its 20 s of room, not a 360 s slot (the first decode, a
    // whole tile, is where the file's length is learnt).
    const wide = decoder.calls.slice(1).filter((c) => c.durationSec > 15);
    assert.ok(wide.every((c) => c.durationSec <= 40), JSON.stringify(wide));
  });
});

describe('DAI budgets: decodes charged whole, deadlines, stops', () => {
  const server = serverOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 20 }]);
  const listener = listenerOf([{ adSec: 45 }, { block: A }, { adSec: 60 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 25 }], 61);

  it('charges every decode its window and the warm-up before it starts (review Astra F12)', async () => {
    const { result, decoder } = await run(server, listener);
    const charged = decoder.calls.reduce((sum, c) => sum + c.durationSec + DAI_DECODER_WARMUP_SEC, 0);
    assert.ok(Math.abs(result.decodedSec - charged) < 1e-6, `${result.decodedSec} vs ${charged}`);
  });

  it('gives each decode the time left as its deadline', async () => {
    let clock = 0;
    const decoder = fakeDecoder(listener, () => {
      clock += 100;
    });
    await alignDai({ anchors: anchorsFor(server), serverAds: NO_ADS, decode: decoder.decode, now: () => clock, maxWallMs: 3000 });
    decoder.calls.forEach((c, i) => assert.equal(c.deadlineMs, 3000 - 100 * i));
  });

  it('abandons a decode that does not answer by its deadline: the run stops, the queue goes on (review DeepSeek F2)', { timeout: 5000 }, async () => {
    const decoder = fakeDecoder(listener, () => new Promise<never>(() => undefined));
    const started = Date.now();
    const result = await alignDai({ anchors: anchorsFor(server), serverAds: NO_ADS, decode: decoder.decode, now: () => Date.now(), maxWallMs: 40 });
    assert.deepEqual([result.status, result.status === 'failed' && result.reason], ['failed', 'timeout']);
    assert.ok(Date.now() - started < 1000);
  });

  it('keeps nothing when the run is stopped or runs out of time during its last decode (review Astra F11)', async () => {
    const { decoder: counter } = await run(server, listener);
    const last = counter.calls.length;
    let calls = 0;
    let stop = false;
    const stopping = fakeDecoder(listener, () => {
      calls += 1;
      if (calls === last) stop = true;
    });
    const stopped = await alignDai({ anchors: anchorsFor(server), serverAds: NO_ADS, decode: stopping.decode, now: () => 0, shouldStop: () => stop });
    assert.deepEqual([stopped.status, stopped.status === 'failed' && stopped.reason], ['failed', 'cancelled']);
    let clock = 0;
    calls = 0;
    const late = fakeDecoder(listener, () => {
      calls += 1;
      if (calls === last) clock = 4000;
    });
    const timedOut = await alignDai({ anchors: anchorsFor(server), serverAds: NO_ADS, decode: late.decode, now: () => clock });
    assert.deepEqual([timedOut.status, timedOut.status === 'failed' && timedOut.reason], ['failed', 'timeout']);
  });
});

describe("Smart Skip on an aligned file (the player's side)", () => {
  const chapters: Chapter[] = [
    { id: 'c1', startMs: 0, title: 'Intro' },
    { id: 'c2', startMs: 80_000, title: 'Ad Break' },
    { id: 'c3', startMs: 112_000, title: 'Interview' },
  ];

  it("keeps the episode's sponsor chapters: alignment finding no ad never proves the file ad-free (review Astra F16)", () => {
    const resolved = resolveAlignedAdSegments({ adSegments: [], chapters, durationSec: 600 });
    assert.ok(resolved.autoSkip.some((s) => s.startSec === 80 && s.endSec === 112), JSON.stringify(resolved));
  });

  it('offers the Skip Ad button for a gap longer than 360 s; never an auto-skip that long (review Astra F17)', () => {
    const resolved = resolveAlignedAdSegments({
      adSegments: [{ startSec: 10, endSec: 40, confidence: 0.9, source: 'ai' }],
      possibleAdSegments: [{ startSec: 1200, endSec: 1599, confidence: 0.6, source: 'ai' }],
      durationSec: 1600,
    });
    assert.ok(resolved.possible.some((s) => s.startSec === 1200 && s.endSec === 1599), JSON.stringify(resolved));
    assert.ok(!resolved.autoSkip.some((s) => s.endSec - s.startSec > 360));
  });
});

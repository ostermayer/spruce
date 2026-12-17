/**
 * DAI alignment's search and budgets (ADR-049, review round 1): a rival anywhere in an end,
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
import { resolveAlignedAdSegments, resolveFallbackEpisodeAdSegments } from '../playback/smartSkip';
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
    // Block A repeats its closing 12 s at 116 s; the listener has 300 s inserted at 60 s, so A's
    // end anchor is searched one slot wide, and the repeat is in its first 240 s tile, the anchor
    // itself only in the second: only reading the whole window sees both.
    const repeating = withRepeat(SHOW, A, 116, A, 226, 12);
    const server = serverOf(parts, repeating);
    const listener = listenerOf([{ adSec: 30 }, { block: A, toSec: 60 }, { adSec: 300 }, { block: A, fromSec: 60 }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 20 }], 51, repeating);
    const { result } = await run(server, listener);
    const showA = { startSec: 30 + 60 + 300, endSec: 30 + 240 + 300 };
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

  it('charges every decode its window and the warm-up, 0.3 s and one MP3 frame, before it starts (review Astra F12)', async () => {
    assert.ok(DAI_DECODER_WARMUP_SEC >= 0.3 + 1152 / 32000 - 1e-9);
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

  it("keeps the episode's sponsor chapters as the Skip Ad button only: alignment never proves a file ad-free (review Astra F16), and chapters are on the publisher's clock (review round 2, Carbon F1)", () => {
    const resolved = resolveAlignedAdSegments({ adSegments: [], chapters, durationSec: 600 });
    assert.deepEqual(resolved.autoSkip, []);
    assert.ok(resolved.possible.some((s) => s.startSec === 80 && s.endSec === 112), JSON.stringify(resolved));
  });

  it("never lets a chapter auto-skip over the alignment's button (review round 2, Astra F7)", () => {
    const wide: Chapter[] = [
      { id: 'c1', startMs: 0, title: 'Intro' },
      { id: 'c2', startMs: 128_000, title: 'Ad Break' },
      { id: 'c3', startMs: 216_000, title: 'Interview' },
    ];
    const resolved = resolveAlignedAdSegments({
      adSegments: [],
      possibleAdSegments: [{ startSec: 128.4, endSec: 215.7, confidence: 0.6, source: 'ai' }],
      chapters: wide,
      durationSec: 600,
    });
    assert.deepEqual(resolved.autoSkip, []);
  });

  // Final check, Carbon F4: the chapter is on the publisher's clock (pre-roll 60 s), the listener's
  // pre-roll is 30 s, so the chapter sits 30 s late over the first 30 s of the next block.
  const shifted: Chapter[] = [
    { id: 'c1', startMs: 60_000, title: 'Show' },
    { id: 'c2', startMs: 660_000, title: 'Ad Break' },
    { id: 'c3', startMs: 720_000, title: 'Show' },
  ];

  it("never widens the alignment's button with a chapter on the publisher's clock (final check, Carbon F4)", () => {
    const resolved = resolveAlignedAdSegments({
      adSegments: [],
      possibleAdSegments: [{ startSec: 631, endSec: 689, confidence: 0.6, source: 'ai' }],
      chapters: shifted,
      durationSec: 1290,
    });
    assert.deepEqual(resolved.possible.map((s) => [s.startSec, s.endSec]), [[631, 689]], JSON.stringify(resolved));
  });

  it('drops a chapter button over a region the alignment skips: no button where the skip lands (final check, Carbon F4)', () => {
    const resolved = resolveAlignedAdSegments({
      adSegments: [{ startSec: 630.5, endSec: 689.5, confidence: 0.95, source: 'ai' }],
      chapters: shifted,
      durationSec: 1290,
    });
    assert.deepEqual(resolved.autoSkip.map((s) => [s.startSec, s.endSec]), [[630.5, 689.5]]);
    assert.deepEqual(resolved.possible, [], JSON.stringify(resolved));
  });

  it("keeps a chapter button the alignment's spans do not touch, and never joins it to them (final check, Carbon F4)", () => {
    const resolved = resolveAlignedAdSegments({
      adSegments: [{ startSec: 10, endSec: 40, confidence: 0.95, source: 'ai' }],
      possibleAdSegments: [{ startSec: 640.3, endSec: 659.8, confidence: 0.6, source: 'ai' }],
      chapters: [...chapters, ...shifted],
      durationSec: 1290,
    });
    // 80–112 touches nothing: kept. 660–720 starts 0.2 s after the button: it would join it, so it goes.
    assert.deepEqual(resolved.possible.map((s) => [s.startSec, s.endSec]), [[80, 112], [640.3, 659.8]], JSON.stringify(resolved));
  });

  it('a download known to be another cut (its length is not the server\'s): sponsor chapters are buttons there too (review round 2, Carbon F1)', () => {
    const resolved = resolveFallbackEpisodeAdSegments({
      playingDurationSec: 1800,
      clampDurationSec: 1800,
      chapterEndSec: 1800,
      cachedAdSegments: [{ startSec: 600, endSec: 660, confidence: 0.9 }],
      cachedDurationSec: 1700,
      chapters,
    } as Parameters<typeof resolveFallbackEpisodeAdSegments>[0]);
    assert.ok(!resolved.autoSkip.some((s) => s.startSec === 80), JSON.stringify(resolved));
    assert.ok(resolved.possible.some((s) => s.startSec === 80));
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

describe('DAI search: review round 2', () => {
  const server = serverOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 20 }]);
  it('long pods fit the budget: a start anchor’s first tile reaches where the server’s cut puts it (gate: Omny/Triton)', async () => {
    // Four 150 s pods, in both cuts: fixed 120 s tiles read two tiles a pod and ran out of budget.
    const long = [600, 600, 600, 600].map((sec, i) => randomFrames(framesFor(sec), rng(820 + i)));
    const parts: CutPart[] = [{ adSec: 150 }, { block: 0 }, { adSec: 150 }, { block: 1 }, { adSec: 150 }, { block: 2 }, { adSec: 150 }, { block: 3 }];
    const pods = serverOf(parts, long);
    const mine = listenerOf([{ adSec: 155 }, { block: 0 }, { adSec: 145 }, { block: 1 }, { adSec: 160 }, { block: 2 }, { adSec: 150 }, { block: 3 }], 72, long);
    const { result, decoder } = await run(pods, mine);
    // Fixed 120 s tiles: two a pod, over the budget (failed). Now one tile a pod.
    assert.equal(result.status, 'aligned', JSON.stringify(result));
    assert.ok(decoder.decodedSec() < 840, `decoded ${decoder.decodedSec()} s`);
  });

  it('a native stop stays a stop: a cancel is never kept as a decode failure, a timeout is tried again (review round 2, Astra F10)', async () => {
    for (const [code, reason] of [
      ['ERR_AUDIO_WINDOW_CANCELLED', 'cancelled'],
      ['ERR_AUDIO_WINDOW_TIMEOUT', 'timeout'],
      ['ERR_AUDIO_WINDOW', 'decode'],
    ] as const) {
      const decode = async () => {
        throw Object.assign(new Error('native'), { code });
      };
      const result = await alignDai({ anchors: anchorsFor(server), serverAds: NO_ADS, decode, now: () => 0 });
      assert.equal(result.status === 'failed' && result.reason, reason);
    }
  });

  it('an abandoned decode is cancelled natively, and its late failure goes unseen (review round 2, Neon F5, GLM F4)', { timeout: 5000 }, async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    let abandoned = 0;
    try {
      const decode = () => new Promise<never>((_, reject) => setTimeout(() => reject(new Error('late')), 400));
      const result = await alignDai({ anchors: anchorsFor(server), serverAds: NO_ADS, decode, now: () => Date.now(), maxWallMs: 40, abandon: () => (abandoned += 1) });
      assert.equal(result.status === 'failed' && result.reason, 'timeout');
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.equal(abandoned, 1);
    assert.deepEqual(unhandled, []);
  });

  it('a break much longer than the server’s costs no more than 120 s tiles did (the matrix: four 3-minute breaks)', async () => {
    const content = [1200, 900, 1100].map((sec, i) => randomFrames(framesFor(sec), rng(100 + i)));
    const srv = serverOf([{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }, { adSec: 90 }, { block: 2 }, { adSec: 30 }], content);
    const mine = listenerOf([{ adSec: 180 }, { block: 0 }, { adSec: 180 }, { block: 1 }, { adSec: 180 }, { block: 2 }, { adSec: 180 }], 74, content);
    const { result } = await run(srv, mine);
    assert.equal(result.status, 'aligned', JSON.stringify(result));
  });
});

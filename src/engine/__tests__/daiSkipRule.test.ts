/**
 * DAI alignment's skip rule, splices and evidence (ADR-049, review round 1): an auto-skip only
 * where the server's cut had an ad slot and both edges are sure; the Skip Ad button where the
 * server had none, an edge is in doubt or short show sits between; nothing across show that cannot
 * be placed. Each case is a synthetic cut (`daiFixtures.ts`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { alignDai, DaiAlignResult, DaiServerAds } from '../playback/daiAlignment';
import { parseDaiAnchors } from '../playback/daiAnchors';
import { agreedWords, blockEdges, DAI_SPLICE_MARGIN_SEC, EdgeReader } from '../playback/daiEdges';
import { DAI_FP_HOP_SEC, encodeFrames } from '../playback/daiFingerprint';
import { anchorPlan, anchorsFor, AnchorSpec, buildCut, Cut, CutPart, fakeDecoder, noisy, randomFrames, rng, wireAnchors } from './daiFixtures';

const NO_ADS: DaiServerAds = { adSegments: [], possibleAdSegments: [] };
type Span = { startSec: number; endSec: number };

/** Blocks A, B, C of show, a short stretch S (8 s: no room for an anchor), a 16 s jingle J. */
const SHOW = [300, 240, 280, 8, 16].map((sec, i) => randomFrames(Math.round(sec / DAI_FP_HOP_SEC), rng(700 + i)));
const [A, B, C, S, J] = [0, 1, 2, 3, 4];

function cut(parts: CutPart[], seed: number, content: readonly Uint16Array[] = SHOW): Cut {
  return buildCut(content, parts, rng(seed));
}

/** The listener's copy: its own ads, its show re-encoded (10% of bits flipped). */
function listenerOf(parts: CutPart[], seed: number, content: readonly Uint16Array[] = SHOW): Cut {
  const c = cut(parts, seed, content);
  return { ...c, frames: noisy(c.frames, 0.1, rng(seed + 1)) };
}

/** The server's cut with its blocks renumbered in time order (as the server lists them). */
function serverOf(parts: CutPart[], content: readonly Uint16Array[] = SHOW): Cut & { order: number[] } {
  const c = cut(parts, 11, content);
  const order = parts.filter((p): p is { block: number } => 'block' in p).map((p) => p.block);
  return { ...c, blocks: order.map((b) => c.blocks[b]), order };
}

async function run(server: Cut, listener: Cut, plan?: AnchorSpec[], extra: Partial<Parameters<typeof alignDai>[0]> = {}) {
  const decoder = fakeDecoder(listener);
  const anchors = anchorsFor(server, plan);
  const result = await alignDai({ anchors, serverAds: NO_ADS, serverDurationSec: server.durationSec, decode: decoder.decode, now: () => 0, ...extra });
  return { result, decoder };
}

function aligned(result: DaiAlignResult) {
  assert.equal(result.status, 'aligned', JSON.stringify(result));
  return result.status === 'aligned' ? result : null!;
}

const overlaps = (a: Span, b: Span) => a.startSec < b.endSec && b.startSec < a.endSec;

/** Where the listener's copy of server block `block` sits (its whole content). */
const localBlock = (listener: Cut, block: number): Span => listener.blocks[block];

function assertNoneOver(ads: readonly Span[], show: Span, what: string) {
  for (const ad of ads) assert.ok(!overlaps(ad, show), `${what}: ${JSON.stringify(ad)} over show ${JSON.stringify(show)}`);
}

describe('DAI skip rule: an auto-skip only where the server cut had an ad', () => {
  it('a short show stretch between two ads: the whole break is the Skip Ad button, never an auto-skip', async () => {
    // The server lists every stretch of show, however short; one under 12.064 s has no anchor.
    const server = serverOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: S }, { adSec: 30 }, { block: B }, { adSec: 30 }, { block: C }]);
    const plan = anchorPlan(server.blocks).filter((a) => a.blockIndex !== 1);
    const listener = listenerOf([{ adSec: 30 }, { block: A }, { adSec: 70 }, { block: S }, { adSec: 45 }, { block: B }, { adSec: 30 }, { block: C }], 21);
    const r = aligned((await run(server, listener, plan)).result);
    assertNoneOver(r.adSegments, localBlock(listener, S), 'auto-skip');
    const button = r.possibleAdSegments.find((ad) => overlaps(ad, localBlock(listener, S)));
    assert.ok(button, 'the break around the short stretch is offered as the Skip Ad button');
    assert.ok(button.startSec >= localBlock(listener, A).endSec && button.endSec <= localBlock(listener, B).startSec);
    // The other breaks are auto-skips as before: the pre-roll and the one between B and C.
    assert.equal(r.adSegments.length, 2, JSON.stringify(r.adSegments));
  });

  it('a block that lost its anchors (silence, the 24-anchor budget): nothing across it', async () => {
    const server = serverOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 20 }]);
    const plan = anchorPlan(server.blocks).filter((a) => a.blockIndex !== 1);
    const listener = listenerOf([{ adSec: 30 }, { block: A }, { adSec: 70 }, { block: B }, { adSec: 45 }, { block: C }, { adSec: 20 }], 22);
    const r = aligned((await run(server, listener, plan)).result);
    for (const ads of [r.adSegments, r.possibleAdSegments]) assertNoneOver(ads, localBlock(listener, B), 'no ad');
    assert.equal(r.adSegments.length, 2, 'the pre-roll and the post-roll still skip');
  });

  it("a post-roll is an auto-skip only when the server's cut ended with one (and its length is known)", async () => {
    const parts: CutPart[] = [{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }];
    const listener = listenerOf([...parts.slice(0, 1), { block: A }, { adSec: 50 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 45 }], 23);
    const tail = { startSec: localBlock(listener, C).endSec, endSec: listener.durationSec };
    const withPost = serverOf([...parts, { adSec: 30 }]);
    const auto = aligned((await run(withPost, listener)).result);
    assert.ok(auto.adSegments.some((ad) => overlaps(ad, tail)), 'server post-roll: auto-skip');
    const noPost = serverOf(parts);
    const button = aligned((await run(noPost, listener)).result);
    assert.ok(!button.adSegments.some((ad) => overlaps(ad, tail)) && button.possibleAdSegments.some((ad) => overlaps(ad, tail)));
    const unknown = aligned((await run(withPost, listener, undefined, { serverDurationSec: undefined })).result);
    assert.ok(!unknown.adSegments.some((ad) => overlaps(ad, tail)), 'without the server length: the button only');
  });
});

describe('DAI edges: the true splice from edge words', () => {
  const parts: CutPart[] = [{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 20 }];
  const listener = listenerOf([{ adSec: 40 }, { block: A }, { adSec: 75 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 25 }], 31);

  /** The server's blocks as its transcript cues put them: `offsetSec` late at every edge (negative: early). */
  function serverWithCueError(offsetSec: number) {
    const server = serverOf(parts);
    const blocks = server.blocks.map((b) => ({ startSec: b.startSec + offsetSec, endSec: b.endSec - offsetSec }));
    return { ...server, blocks };
  }

  it('finds the splice where the server cue is within its rounding early or up to a second late; earlier still, the button', async () => {
    // 0.7 s early: the server's block holds 0.7 s the listener's copy lacks there (more than the
    // edge's rounding): in doubt (review round 2, Astra F5).
    const early = aligned((await run(serverWithCueError(-0.7), listener)).result);
    assert.ok(early.possibleAdSegments.length >= 3, JSON.stringify(early));
    early.adSegments.forEach((ad) => {
      const truth = listener.ads.find((t) => overlaps(t, ad))!;
      assert.ok(ad.startSec >= truth.startSec && ad.endSec <= truth.endSec, 'never into show');
    });
    for (const offsetSec of [-0.4, 0, 0.7]) {
      const r = aligned((await run(serverWithCueError(offsetSec), listener)).result);
      assert.equal(r.adSegments.length, listener.ads.length);
      r.adSegments.forEach((ad, i) => {
        const truth = listener.ads[i];
        if (truth.startSec > 0) assert.ok(ad.startSec - truth.startSec >= DAI_SPLICE_MARGIN_SEC - 1e-9 && ad.startSec - truth.startSec <= DAI_SPLICE_MARGIN_SEC + 0.35);
        if (truth.endSec < listener.durationSec - 0.05) assert.ok(truth.endSec - ad.endSec >= DAI_SPLICE_MARGIN_SEC - 0.1 && truth.endSec - ad.endSec <= DAI_SPLICE_MARGIN_SEC + 0.35);
      });
    }
  });

  it('a found splice: the ad stops half a second short of it (a synthetic start edge is exact)', async () => {
    const r = aligned((await run(serverOf(parts), listener)).result);
    r.adSegments.forEach((ad, i) => {
      const inside = listener.ads[i].endSec - ad.endSec;
      if (listener.ads[i].endSec < listener.durationSec - 0.05) assert.ok(inside >= 0.5 - 1e-9 && inside <= 0.6 + 1e-9, `${inside} s inside`);
    });
  });

  it('a cue more than a second late: the copy agrees to the far end, and the ad stops before it, never into show', async () => {
    // 1.5 s late at every edge: the old rule (server edge, 1 s inside) took half a second of show.
    const r = aligned((await run(serverWithCueError(1.5), listener)).result);
    r.adSegments.forEach((ad, i) => {
      const truth = listener.ads[i];
      assert.ok(ad.startSec >= truth.startSec && ad.endSec <= truth.endSec, `${JSON.stringify(ad)} inside ${JSON.stringify(truth)}`);
    });
  });

  it('a second insertion inside the 2 s inset: the break is the Skip Ad button, not an auto-skip (review Astra F5)', async () => {
    const insertion: CutPart[] = [{ block: B, toSec: 1.6 }, { adSec: 32 }, { block: B, fromSec: 1.6 }];
    const spliced = listenerOf([{ adSec: 45 }, { block: A }, { adSec: 75 }, ...insertion, { adSec: 30 }, { block: C }, { adSec: 25 }], 32);
    const r = aligned((await run(serverOf(parts), spliced)).result);
    const opening = { startSec: localBlock(spliced, A).endSec + 75, endSec: localBlock(spliced, A).endSec + 76.6 };
    assertNoneOver(r.adSegments, opening, 'the show before the insertion');
    assert.ok(r.possibleAdSegments.some((ad) => overlaps(ad, { startSec: localBlock(spliced, A).endSec, endSec: opening.startSec })));
  });

  it('no server pre-roll, an opening and then an insertion: the Skip Ad button only (review Astra F5)', async () => {
    const server = serverOf([{ block: A }, { adSec: 30 }, { block: B }]);
    const spliced = listenerOf([{ block: A, toSec: 1.6 }, { adSec: 32 }, { block: A, fromSec: 1.6 }, { adSec: 30 }, { block: B }], 33);
    const r = aligned((await run(server, spliced)).result);
    assertNoneOver(r.adSegments, { startSec: 0, endSec: 1.6 }, 'the opening');
    assert.ok(r.possibleAdSegments.some((ad) => ad.startSec === 0 && ad.endSec < 33.6));
  });

  it('without edge words (an older server) no edge is checked: the Skip Ad button, 1 s inside the server edge', async () => {
    const server = serverOf(parts);
    const r = aligned(await alignDai({ anchors: anchorsFor(server, undefined, false), serverAds: NO_ADS, serverDurationSec: server.durationSec, decode: fakeDecoder(listener).decode, now: () => 0 }));
    assert.equal(r.adSegments.length, 0);
    r.possibleAdSegments.forEach((ad, i) => {
      const truth = listener.ads[i];
      if (truth.startSec > 0) assert.ok(Math.abs(ad.startSec - truth.startSec - 1) <= 0.1, 'a whole second inside');
    });
  });

  it('the decode budget spent before the edge words: unsure, never an auto-skip (review round 2, Astra F6)', async () => {
    const server = serverOf(parts);
    const full = aligned((await run(server, listener)).result);
    // Just enough budget for the search, none for edge words read apart from it.
    for (const maxDecodedSec of [full.decodedSec - 1, full.decodedSec - 12]) {
      const { result } = await run(server, listener, undefined, { maxDecodedSec });
      if (result.status !== 'aligned') continue;
      const auto = result.adSegments.length;
      assert.ok(auto <= full.adSegments.length, 'never more auto-skips with less evidence');
      for (const ad of result.adSegments) assert.ok(full.adSegments.some((f) => Math.abs(f.startSec - ad.startSec) < 0.01 && Math.abs(f.endSec - ad.endSec) < 0.01));
    }
  });

  it('a stitcher’s fade at the splice (the show’s last half second changed in one cut) stays out of the skip', async () => {
    // The listener's copy of A's last 0.4 s differs (faded): the copy stops agreeing that early.
    const faded = SHOW.map((c) => Uint16Array.from(c));
    const fadedCut = listenerOf([{ adSec: 45 }, { block: A }, { adSec: 75 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 25 }], 31, faded);
    const aEnd = Math.round(fadedCut.blocks[A].endSec / DAI_FP_HOP_SEC);
    for (let k = aEnd - 7; k < aEnd; k += 1) fadedCut.frames[k] = randomFrames(1, rng(k))[0];
    const r = aligned((await run(serverOf(parts), fadedCut)).result);
    const mid = r.adSegments.find((ad) => overlaps(ad, { startSec: fadedCut.blocks[A].endSec, endSec: fadedCut.blocks[B].startSec }))!;
    assert.ok(mid.startSec >= fadedCut.blocks[A].endSec, `${mid.startSec} after A's end ${fadedCut.blocks[A].endSec}`);
  });

  it('agreedWords: the change point from agreeing words to unrelated ones; ties keep the longer agreement', () => {
    const next = rng(5);
    const server = randomFrames(40, next);
    const agreeing = noisy(server, 0.1, next);
    const local = Uint16Array.from({ length: 40 }, (_, i) => (i < 25 ? agreeing[i] : Math.floor(next() * 65536)));
    const at = agreedWords(server, local, 0.1);
    assert.ok(Math.abs(at - 25) <= 2, `change point ${at}`);
    assert.equal(agreedWords(server, server, 0.1), 40);
    assert.equal(agreedWords(server, Uint16Array.from(server, (w) => w ^ 0xffff), 0.1), 0);
    assert.equal(agreedWords(server, server.subarray(0, 10), 0.1), 10, 'a local run cut short by the file');
    // At a bit error rate of 0 the threshold is 4 bits: 0, 8, 0 errors give scores 4, 0, 4, a tie.
    const tie = Uint16Array.from([server[0], server[1] ^ 0x00ff, server[2]]);
    assert.equal(agreedWords(server.subarray(0, 3), tie, 0), 3);
  });
});

describe('DAI evidence: one match is never enough (review Astra F6)', () => {
  it('a cut of one short block (one `both` anchor) never aligns, though its jingle matches', async () => {
    const server = serverOf([{ block: J }, { adSec: 30 }]);
    const otherEpisode = listenerOf([{ block: J }, { adSec: 90, seed: 1 }], 41);
    const { result } = await run(server, otherEpisode);
    assert.equal(result.status, 'divergent');
  });

  it('a cut of one long block aligns on its start and its end, not on its start alone', async () => {
    const server = serverOf([{ adSec: 20 }, { block: A }, { adSec: 20 }]);
    const same = listenerOf([{ adSec: 30 }, { block: A }, { adSec: 25 }], 42);
    assert.equal(aligned((await run(server, same)).result).adSegments.length, 2);
    const startOnly = listenerOf([{ adSec: 40 }, { block: A, toSec: 100 }, { adSec: 200, seed: 2 }], 43);
    assert.equal((await run(server, startOnly)).result.status, 'divergent');
  });

  it('two blocks with anchors and only one found is divergent, even with coverage enough', async () => {
    const server = serverOf([{ adSec: 20 }, { block: A }, { adSec: 30 }, { block: J }, { adSec: 20 }]);
    const listener = listenerOf([{ adSec: 40 }, { block: A }, { adSec: 30 }, { adSec: 16, seed: 3 }, { adSec: 20 }], 44);
    const { result } = await run(server, listener);
    assert.ok(result.status === 'divergent' && result.coverage > 0.9, JSON.stringify(result));
  });
});

describe('DAI anchors: edge words on the wire', () => {
  const server = serverOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }]);

  it('reads before and after where the role has them, and names the payload by them', () => {
    const wire = wireAnchors(server);
    const parsed = parseDaiAnchors(wire)!;
    const start = parsed.anchors.find((a) => a.role === 'start')!;
    const end = parsed.anchors.find((a) => a.role === 'end')!;
    // From the anchor to 1 s past its block's edge.
    const block = parsed.blocks[start.blockIndex];
    assert.ok(Math.abs(start.refSec - start.before!.length * DAI_FP_HOP_SEC - (block.startSec - 1)) <= DAI_FP_HOP_SEC);
    assert.equal(start.after, undefined);
    assert.ok(end.after!.length >= 47);
    assert.notEqual(parsed.id, parseDaiAnchors(wireAnchors(server, undefined, false))!.id);
  });

  it('serves nothing when edge words are on the wrong role, empty, too long or not canonical', () => {
    const tamper = (fn: (anchors: Record<string, unknown>[]) => void) => {
      const wire = wireAnchors(server) as { anchors: Record<string, unknown>[] };
      const copy = { ...wire, anchors: wire.anchors.map((a) => ({ ...a })) };
      fn(copy.anchors);
      return parseDaiAnchors(copy);
    };
    const role = (a: Record<string, unknown>[], name: string) => a.findIndex((x) => x.role === name);
    assert.equal(tamper((a) => (a[role(a, 'start')].after = a[role(a, 'end')].after)), null, 'after on a start anchor');
    assert.equal(tamper((a) => (a[0].before = '')), null);
    assert.equal(tamper((a) => (a[0].before = encodeFrames(new Uint16Array(236)))), null, '236 words');
    assert.equal(tamper((a) => (a[role(a, 'end')].before = a[0].before)), null, 'before on an end anchor');
    assert.equal(tamper((a) => (a[role(a, 'mid')].after = a[role(a, 'end')].after)), null, 'after on a checkpoint');
    assert.ok(tamper((a) => delete a[0].before && delete a[0].beforeQuiet), 'edge words are optional (an older server)');
    // Base64 whose unused bits are set decodes to the same words but is not what the server writes.
    assert.equal(tamper((a) => (a[0].before = 'AAB=')), null);
  });

  it('blocks that touch are no payload: an ad slot lies between each two', () => {
    const wire = wireAnchors(server) as { blocks: Span[] };
    const touching = { ...wire, blocks: [wire.blocks[0], { ...wire.blocks[1], startSec: wire.blocks[0].endSec }] };
    assert.equal(parseDaiAnchors(touching), null);
  });
});

describe('DAI review round 2: never skip show at edges', () => {
  /** Content: A (show), J (an intro jingle), O (an outro), S1 and S2 (two different stories). */
  const J = randomFrames(Math.round(12 / DAI_FP_HOP_SEC), rng(901));
  const O = randomFrames(Math.round(12 / DAI_FP_HOP_SEC), rng(902));
  const story = (seed: number) => randomFrames(Math.round(128 / DAI_FP_HOP_SEC), rng(seed));
  const joined = (...parts: Uint16Array[]) => {
    const out = new Uint16Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  };

  it('intro and outro music alone never align another episode: a match away from the ends is needed (Astra F2)', async () => {
    const episode = [joined(J, story(903), O)];
    const server = serverOf([{ adSec: 32 }, { block: 0 }, { adSec: 32 }], episode);
    const replacement = listenerOf([{ adSec: 24, seed: 4 }, { block: 0 }, { adSec: 25, seed: 5 }], 61, [joined(J, story(904), O)]);
    const { result } = await run(server, replacement);
    assert.equal(result.status, 'divergent', JSON.stringify(result));
    // The same episode, its own ads: aligned (the checkpoint in its story matches).
    const same = listenerOf([{ adSec: 40 }, { block: 0 }, { adSec: 30 }], 62, episode);
    assert.equal((await run(server, same)).result.status, 'aligned');
  });

  it('an end anchor moved off a repeated outro, its edge words reaching the block’s end: no skip over the show (Astra F1)', async () => {
    // A 128 s block whose 12 s jingle at 86 s plays again at 116 s; the server's end anchor moves
    // inward to its own audio (106-114 s), and its edge words reach 1 s past the block's end.
    const block = story(905);
    block.set(block.subarray(Math.round(86 / DAI_FP_HOP_SEC), Math.round(98 / DAI_FP_HOP_SEC)), Math.round(116 / DAI_FP_HOP_SEC));
    const episode = [block, story(906), story(907)];
    const server = serverOf([{ adSec: 32 }, { block: 0 }, { adSec: 32 }, { block: 1 }, { adSec: 30 }, { block: 2 }], episode);
    const plan = anchorPlan(server.blocks).map((a) => (a.blockIndex === 0 && a.role === 'end' ? { ...a, refSec: server.blocks[0].startSec + 105.92 } : a));
    // The listener has 30 s inserted inside the block at 50 s and a 48 s mid-roll.
    const listener = listenerOf([{ adSec: 32 }, { block: 0, toSec: 50 }, { adSec: 30 }, { block: 0, fromSec: 50 }, { adSec: 48 }, { block: 1 }, { adSec: 30 }, { block: 2 }], 63, episode);
    const r = aligned((await run(server, listener, plan)).result);
    const show = { startSec: 32 + 30 + 50, endSec: 32 + 30 + 128 };
    for (const ad of [...r.adSegments, ...r.possibleAdSegments]) assert.ok(!overlaps(ad, show), `${JSON.stringify(ad)} over the show`);
  });

  it('a start anchor nudged 11 s in, a second ad after 3 s of show: the Skip Ad button, never an auto-skip (Astra F4)', async () => {
    const server = serverOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }]);
    const plan = anchorPlan(server.blocks).map((a) => (a.blockIndex === 1 && a.role === 'start' ? { ...a, refSec: server.blocks[1].startSec + 11 } : a));
    const listener = listenerOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B, toSec: 3 }, { adSec: 20 }, { block: B, fromSec: 3 }, { adSec: 30 }, { block: C }], 64);
    const r = aligned((await run(server, listener, plan)).result);
    const opening = { startSec: listener.blocks[A].endSec + 40, endSec: listener.blocks[A].endSec + 43 };
    assertNoneOver(r.adSegments, opening, 'auto-skip');
  });

  it('0.8 s of the show’s opening before an insertion: the pre-roll is the Skip Ad button (Astra F5)', async () => {
    const server = serverOf([{ adSec: 32 }, { block: A }, { adSec: 40 }, { block: B }]);
    const listener = listenerOf([{ block: A, toSec: 0.8 }, { adSec: 32 }, { block: A, fromSec: 0.8 }, { adSec: 40 }, { block: B }], 65);
    const r = aligned((await run(server, listener)).result);
    assertNoneOver(r.adSegments, { startSec: 0, endSec: 0.8 }, 'auto-skip');
    assert.ok(r.possibleAdSegments.some((ad) => ad.startSec === 0));
  });

  it('a post-roll slot only past the length’s rounding: half a second is none (GLM F1)', async () => {
    const server = serverOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }]);
    const listener = listenerOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }, { adSec: 12 }], 66);
    const tail = { startSec: localBlock(listener, B).endSec, endSec: listener.durationSec };
    const r = aligned((await run(server, listener, undefined, { serverDurationSec: server.durationSec + 0.4 })).result);
    assert.ok(!r.adSegments.some((ad) => overlaps(ad, tail)) && r.possibleAdSegments.some((ad) => overlaps(ad, tail)));
  });

  it('master silence next to a splice neither agrees nor disagrees: the edge stays sure, the silence stays unskipped (gate: Omny/Triton)', async () => {
    // 1.3 s of dither ends block A in both cuts (the server's block holds it); the listener's
    // decoder marks it quiet.
    const parts: CutPart[] = [{ adSec: 30 }, { block: A }, { quietSec: 1.3 }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }];
    const cutA = cut(parts, 11);
    const server = { ...cutA, blocks: [{ ...cutA.blocks[A], endSec: cutA.blocks[A].endSec + 1.3 }, cutA.blocks[B], cutA.blocks[C]] };
    const listener = listenerOf([{ adSec: 30 }, { block: A }, { quietSec: 1.3 }, { adSec: 50 }, { block: B }, { adSec: 30 }, { block: C }], 67);
    // The two words before the silence straddle it: part sound, part noise (they read as unrelated).
    const aEndWord = Math.round(localBlock(listener, A).endSec / DAI_FP_HOP_SEC);
    listener.frames.set(randomFrames(2, rng(68)), aEndWord - 2);
    const r = aligned((await run(server, listener)).result);
    const silenceEnd = localBlock(listener, A).endSec + 1.3;
    const mid = r.adSegments.find((ad) => overlaps(ad, { startSec: silenceEnd, endSec: localBlock(listener, B).startSec }));
    assert.ok(mid, `the break is still an auto-skip: ${JSON.stringify(r)}`);
    assert.ok(mid.startSec >= silenceEnd, `${mid.startSec} after the silence ${silenceEnd}`);
  });

  it('silence on the listener’s side only never stands in for the server’s show: the edge is in doubt (final check, Carbon F1)', async () => {
    // The server's block A opens with speech. The listener's cut plays its first 0.8 s, then a
    // 32 s ad that ends in 1.35 s of master silence, then the rest of A: the silence lies where the
    // server has show, so it must not join the agreement and make the pre-roll's edge sure.
    const server = serverOf([{ adSec: 32 }, { block: A }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }]);
    const listener = listenerOf([{ block: A, toSec: 0.832 }, { adSec: 30.656 }, { quietSec: 1.344 }, { block: A, fromSec: 0.832 }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }], 69);
    const r = aligned((await run(server, listener)).result);
    const openingShow = { startSec: 0, endSec: 0.832 };
    assertNoneOver(r.adSegments, openingShow, 'auto-skip');
    assert.ok(r.possibleAdSegments.some((ad) => ad.startSec < 1 && ad.endSec > 30), `the pre-roll is the Skip Ad button: ${JSON.stringify(r)}`);
  });

  it('the same at an end edge: an ad that opens in silence 0.8 s before the server’s edge never takes the show after it (final check, Carbon F1)', async () => {
    const server = serverOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }]);
    const aSec = SHOW[A].length * DAI_FP_HOP_SEC;
    const listener = listenerOf([{ adSec: 30 }, { block: A, toSec: aSec - 0.832 }, { quietSec: 1.344 }, { adSec: 38.656 }, { block: A, fromSec: aSec - 0.832 }, { adSec: 40 }, { block: B }, { adSec: 30 }, { block: C }], 70);
    const r = aligned((await run(server, listener)).result);
    const tail = localBlock(listener, A);
    assert.ok(tail.endSec - tail.startSec < 1, 'the listener’s last 0.8 s of A, between two ads');
    assertNoneOver(r.adSegments, tail, 'auto-skip');
  });

  it('agreedWords: a listener-quiet word counts as it reads unless the server’s word is quiet too (final check, Carbon F1)', () => {
    const next = rng(6);
    const server = randomFrames(40, next);
    // 10 agreeing words, then 20 of the listener's silence (noise) over the server's show.
    const local = Uint16Array.from({ length: 40 }, (_, i) => (i < 10 ? server[i] : Math.floor(next() * 65536)));
    const listenerQuiet = Uint8Array.from({ length: 40 }, (_, i) => (i >= 10 && i < 30 ? 1 : 0));
    assert.ok(agreedWords(server, local, 0.1, listenerQuiet, new Uint8Array(40)) <= 10 + 1, 'the server has show there: no agreement');
    assert.ok(agreedWords(server, local, 0.1, listenerQuiet) <= 10 + 1, 'no server mask: no word is neutral');
    // Quiet in both cuts: neutral, and the two words past a quiet stretch with it (they straddle it).
    const both = agreedWords(server, local, 0.1, listenerQuiet, listenerQuiet);
    assert.ok(both >= 30 && both <= 32, `quiet in both cuts: neutral (${both})`);
    assert.ok(agreedWords(server, local, 0.1, new Uint8Array(40), listenerQuiet) <= 10 + 1, 'the server quiet, the listener not: no agreement');
  });

  it('the same ad as the server’s next to the show: the far end of the edge words with half a second, not 2 s (gate)', async () => {
    // The listener's mid-roll opens with the server's own 40 s ad: its words agree to their far end.
    const server = cut([{ adSec: 30 }, { block: A }, { adSec: 40, seed: 7 }, { block: B }, { adSec: 30 }, { block: C }], 11);
    const srv = { ...server, blocks: [server.blocks[A], server.blocks[B], server.blocks[C]] };
    const listener = listenerOf([{ adSec: 30 }, { block: A }, { adSec: 40, seed: 7 }, { adSec: 20, seed: 8 }, { block: B }, { adSec: 30 }, { block: C }], 68);
    const r = aligned((await run(srv, listener)).result);
    const aEnd = localBlock(listener, A).endSec;
    const mid = r.adSegments.find((ad) => ad.startSec > aEnd && ad.startSec < aEnd + 5)!;
    // 1 s of words past the server's edge, then half a second (a synthetic end edge reads two hops
    // later, and the app keeps 0.1 s): 1.5 to 1.85 s inside, never the 2 s of a second margin.
    assert.ok(mid.startSec - aEnd >= 1.5 && mid.startSec - aEnd <= 1.85, `${mid.startSec - aEnd} s inside`);
  });
});

describe('DAI edges: words that cannot be read never make an edge sure (review round 2, Neon F2)', () => {
  it('fewer listener words after an end anchor than asked, away from the file’s end: unsure', async () => {
    const server = serverOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }]);
    const anchors = anchorsFor(server);
    const end = anchors.anchors.find((a) => a.role === 'end' && a.blockIndex === 0)!;
    const localSec = end.refSec + 5;
    const found = { anchor: end, localSec, ber: 0.05 };
    const picks = anchors.blocks.map((_, i) => ({ end: i === 0 ? found : undefined, matched: i === 0 }));
    const words = end.after!;
    const reader: EdgeReader = {
      // Half the words: a short window, not the file's end.
      edgeRuns: async () => ({ before: { words: new Uint16Array(0), quiet: new Uint8Array(0) }, after: { words: words.subarray(0, 20), quiet: new Uint8Array(20) } }),
      fileDurationSec: () => 3000,
    };
    const [edges] = await blockEdges(anchors, picks, reader);
    assert.equal(edges.end?.sure, false);
    const none: EdgeReader = { edgeRuns: async () => null, fileDurationSec: () => 3000 };
    assert.equal((await blockEdges(anchors, picks, none))[0].end?.sure, false, 'none read (the decode budget): unsure');
    const all: EdgeReader = { edgeRuns: async () => ({ before: { words: new Uint16Array(0), quiet: new Uint8Array(0) }, after: { words, quiet: new Uint8Array(words.length) } }), fileDurationSec: () => 3000 };
    assert.equal((await blockEdges(anchors, picks, all))[0].end?.sure, true, 'all read and agreeing: sure');
  });

  it('words that agree to their far end but stop short of the server’s edge: unsure; an unsure edge never past it', async () => {
    const server = serverOf([{ adSec: 30 }, { block: A }, { adSec: 40 }, { block: B }]);
    const anchors = anchorsFor(server);
    const end = anchors.anchors.find((a) => a.role === 'end' && a.blockIndex === 0)!;
    // As an older server sent them: 20 words, stopping 0.7 s inside the block.
    const short = { ...end, after: end.after!.subarray(0, 20) };
    const found = { anchor: short, localSec: end.refSec + 5, ber: 0.05 };
    const picks = anchors.blocks.map((_, i) => ({ end: i === 0 ? found : undefined, matched: i === 0 }));
    const agreeing: EdgeReader = { edgeRuns: async () => ({ before: { words: new Uint16Array(0), quiet: new Uint8Array(0) }, after: { words: short.after, quiet: new Uint8Array(20) } }), fileDurationSec: () => 3000 };
    const [edges] = await blockEdges(anchors, picks, agreeing);
    assert.equal(edges.end?.sure, false);
    const serverEdge = server.blocks[0].endSec + 5;
    assert.ok(edges.end!.sec >= serverEdge - 1e-9, `${edges.end!.sec} not before the server's edge ${serverEdge}`);
    // Words that stop agreeing 1 s into the inset: in doubt, never placed before the server's edge.
    const stopped = Uint16Array.from(end.after!, (w, j) => (j < 16 ? w : w ^ 0xffff));
    const early: EdgeReader = { edgeRuns: async () => ({ before: { words: new Uint16Array(0), quiet: new Uint8Array(0) }, after: { words: stopped, quiet: new Uint8Array(stopped.length) } }), fileDurationSec: () => 3000 };
    const [doubt] = await blockEdges(anchors, anchors.blocks.map((_, i) => ({ end: i === 0 ? { ...found, anchor: end } : undefined, matched: i === 0 })), early);
    assert.equal(doubt.end?.sure, false);
    assert.ok(doubt.end!.sec >= serverEdge - 1e-9, `${doubt.end!.sec} not before the server's edge ${serverEdge}`);
  });
});

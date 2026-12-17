/**
 * DAI alignment's skip rule, splices and evidence (ADR-047, review round 1): an auto-skip only
 * where the server's cut had an ad slot and both edges are sure; the Skip Ad button where the
 * server had none, an edge is in doubt or short show sits between; nothing across show that cannot
 * be placed. Each case is a synthetic cut (`daiFixtures.ts`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { alignDai, DAI_EDGE_SAFETY_SEC, DaiAlignResult, DaiServerAds } from '../playback/daiAlignment';
import { parseDaiAnchors } from '../playback/daiAnchors';
import { agreedWords, DAI_SPLICE_MARGIN_SEC } from '../playback/daiEdges';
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
  const listener = listenerOf([{ adSec: 45 }, { block: A }, { adSec: 75 }, { block: B }, { adSec: 30 }, { block: C }, { adSec: 25 }], 31);

  /** The server's blocks as its transcript cues put them: `offsetSec` late at every edge (negative: early). */
  function serverWithCueError(offsetSec: number) {
    const server = serverOf(parts);
    const blocks = server.blocks.map((b) => ({ startSec: b.startSec + offsetSec, endSec: b.endSec - offsetSec }));
    return { ...server, blocks };
  }

  it('finds the splice where the server cue is up to a second off either way', async () => {
    for (const offsetSec of [-0.7, 0, 0.7]) {
      const r = aligned((await run(serverWithCueError(offsetSec), listener)).result);
      assert.equal(r.adSegments.length, listener.ads.length);
      r.adSegments.forEach((ad, i) => {
        const truth = listener.ads[i];
        if (truth.startSec > 0) assert.ok(ad.startSec - truth.startSec >= DAI_SPLICE_MARGIN_SEC - 1e-9 && ad.startSec - truth.startSec <= 0.6);
        if (truth.endSec < listener.durationSec - 0.05) assert.ok(truth.endSec - ad.endSec >= DAI_SPLICE_MARGIN_SEC - 0.1 && truth.endSec - ad.endSec <= 0.6);
      });
    }
  });

  it('a found splice: the ad stops a quarter second short of it (a synthetic start edge is exact)', async () => {
    const r = aligned((await run(serverOf(parts), listener)).result);
    r.adSegments.forEach((ad, i) => {
      const inside = listener.ads[i].endSec - ad.endSec;
      if (listener.ads[i].endSec < listener.durationSec - 0.05) assert.ok(inside >= 0.25 - 1e-9 && inside <= 0.35 + 1e-9, `${inside} s inside`);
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

  it('without edge words (an older server) the server edge keeps its 1 s margin', async () => {
    const server = serverOf(parts);
    const r = aligned(await alignDai({ anchors: anchorsFor(server, undefined, false), serverAds: NO_ADS, serverDurationSec: server.durationSec, decode: fakeDecoder(listener).decode, now: () => 0 }));
    r.adSegments.forEach((ad, i) => {
      const truth = listener.ads[i];
      if (truth.startSec > 0) assert.ok(Math.abs(ad.startSec - truth.startSec - DAI_EDGE_SAFETY_SEC) <= 0.1);
    });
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
    const same = listenerOf([{ adSec: 40 }, { block: A }, { adSec: 25 }], 42);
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
    assert.equal(start.before?.length, 47);
    assert.equal(start.after, undefined);
    assert.equal(end.after?.length, 47);
    assert.notEqual(parsed.id, parseDaiAnchors(wireAnchors(server, undefined, false))!.id);
  });

  it('serves nothing when edge words are on the wrong role, empty, too long or not canonical', () => {
    const tamper = (fn: (anchors: Record<string, unknown>[]) => void) => {
      const wire = wireAnchors(server) as { anchors: Record<string, unknown>[] };
      const copy = { ...wire, anchors: wire.anchors.map((a) => ({ ...a })) };
      fn(copy.anchors);
      return parseDaiAnchors(copy);
    };
    assert.equal(tamper((a) => (a[0].after = a[1].after)), null, 'after on a start anchor');
    assert.equal(tamper((a) => (a[0].before = '')), null);
    assert.equal(tamper((a) => (a[0].before = encodeFrames(new Uint16Array(48)))), null, '48 words');
    assert.equal(tamper((a) => (a[1].before = a[0].before)), null, 'before on an end anchor');
    assert.ok(tamper((a) => delete a[0].before), 'edge words are optional (an older server)');
    // Base64 whose unused bits are set decodes to the same words but is not what the server writes.
    assert.equal(tamper((a) => (a[0].before = 'AAB=')), null);
  });

  it('blocks that touch are no payload: an ad slot lies between each two', () => {
    const wire = wireAnchors(server) as { blocks: Span[] };
    const touching = { ...wire, blocks: [wire.blocks[0], { ...wire.blocks[1], startSec: wire.blocks[0].endSec }] };
    assert.equal(parseDaiAnchors(touching), null);
  });
});

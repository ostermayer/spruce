import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { alignDaiTrack, TrackInput } from '../playback/daiTrack';
import { DAI_FP_HOP_SEC } from '../playback/daiFingerprint';
import { Hit, sameThroughout } from '../playback/daiTrackProbes';
import type { TrackReader } from '../playback/daiTrackReader';
import { decodeLimitSec } from '../notes/daiTrackService';
import { buildCut, Cut, CutPart, framesFor, randomFrames, rng, trackFixture } from './daiFixtures';

/**
 * Real shows and ads pause, fade and fall silent near a cue. Words there are under speech level
 * (`active` 0) or silent (`quiet` 1), which the other full-track fixtures never have.
 */
const show = [180, 180, 60, 11, 60].map((sec, i) => randomFrames(framesFor(sec), rng(40 + i)));
const a = { block: 0 }, b = { block: 1 };
const AD = 40;
const SLOT = { startSec: 180, endSec: 180 + AD };
const ad = (adSec = AD, seed = 71): CutPart => ({ adSec, seed });
const cut = (...parts: CutPart[]) => buildCut(show, parts, rng(9));

type Range = [fromSec: number, toSec: number];
const span = ([from, to]: Range): [number, number] => [framesFor(from), framesFor(to)];

/** Reference words in these ranges are under speech level. */
function soften(input: TrackInput, ...ranges: Range[]): TrackInput {
  for (const range of ranges) input.reference.active.fill(0, ...span(range));
  return input;
}

/** True silence in a cut: its words are noise, and marked quiet. */
function silence(target: Cut, ...ranges: Range[]): Cut {
  target.quiet ??= new Uint8Array(target.frames.length);
  for (const range of ranges) target.quiet.fill(1, ...span(range));
  return target;
}

/** The same words from here to there in both cuts: a tone or a hum. */
function drone(target: Cut, [from, to]: Range): Cut {
  target.frames.fill(0x5a5a, ...span([from, to]));
  return target;
}

/** Other audio over part of a cut. */
function replace(target: Cut, [from, to]: Range, seed = 900): Cut {
  const [first, last] = span([from, to]);
  target.frames.set(randomFrames(last - first, rng(seed)), first);
  return target;
}

async function gapsOf(input: TrackInput) {
  const result = await alignDaiTrack(input);
  assert.equal(result.status, 'aligned', JSON.stringify(result));
  return result.gaps.filter(g => g.action !== 'none');
}
const autosOf = async (input: TrackInput) => (await gapsOf(input)).filter(g => g.action === 'auto');

/** One automatic skip, wholly inside the ad and all but `lostSec` of it. */
async function assertSkipsAd(input: TrackInput, at = SLOT, lostSec = 5) {
  const autos = await autosOf(input);
  assert.equal(autos.length, 1, JSON.stringify(autos));
  assert.ok(autos[0].startSec > at.startSec && autos[0].endSec < at.endSec, JSON.stringify(autos));
  assert.ok(autos[0].endSec - autos[0].startSec > at.endSec - at.startSec - lostSec, JSON.stringify(autos));
}

describe('an ad both cuts share', () => {
  const same = () => trackFixture(cut(a, ad(), b), cut(a, ad(), b));

  it('is skipped when the scan past either cue ends in a pause of the ad', async () => {
    await assertSkipsAd(soften(same(), [183.6, 185]));
    await assertSkipsAd(soften(same(), [215, 216.4]));
    await assertSkipsAd(soften(same(), [183.6, 185], [215, 216.4]));
  });

  it('is skipped between its silences when that pause is silent', async () => {
    const paused = () => silence(cut(a, ad(), b), [183.9, 184.3], [215.6, 216]);
    await assertSkipsAd(trackFixture(paused(), paused()), SLOT, 12);
  });

  it('is not skipped when only silence, a drone or music under speech level surrounds a cue', async () => {
    const silent = () => silence(cut(a, ad(), b), [178, 186]);
    assert.deepEqual(await autosOf(trackFixture(silent(), silent())), []);
    const droning = () => drone(cut(a, ad(), b), [178, 186]);
    assert.deepEqual(await autosOf(trackFixture(droning(), droning())), []);
    assert.deepEqual(await autosOf(soften(same(), [178, 186])), []);
  });

  it('is skipped only from where it is the same, when a second at the cue differs', async () => {
    const local = replace(cut(a, ad(), b), [180.4, 181.6]);
    const autos = await autosOf(soften(trackFixture(cut(a, ad(), b), local), [183.6, 185]));
    assert.ok(autos.every(gap => gap.startSec >= 181.6), JSON.stringify(autos));
  });

  it('never carries an interview added beside it', async () => {
    const guest = { block: 2 };
    for (const parts of [[a, ad(), guest, b], [a, guest, ad(), b]]) {
      const local = cut(...parts);
      const [spot] = local.ads;
      const input = soften(trackFixture(cut(a, ad(), b), local), [183.6, 185], [215, 216.4]);
      for (const gap of await autosOf(input)) {
        assert.ok(gap.startSec >= spot.startSec && gap.endSec <= spot.endSec, JSON.stringify(gap));
      }
    }
  });
});

describe('a shared ad beside a new one', () => {
  const orders = (sharedSec: number): ((seed: number) => CutPart[])[] => [
    seed => [a, ad(sharedSec, 75), ad(AD, seed), b],
    seed => [a, ad(AD, seed), ad(sharedSec, 75), b],
  ];
  const actionsFor = async (parts: (seed: number) => CutPart[]) =>
    (await gapsOf(trackFixture(cut(...parts(71)), cut(...parts(72))))).map(g => g.action);

  it('is skipped with it from 30 s of shared audio, and is a button under that', async () => {
    for (const parts of orders(31)) assert.deepEqual(await actionsFor(parts), ['auto']);
    for (const parts of orders(29)) assert.deepEqual(await actionsFor(parts), ['button']);
  });

  it('is skipped alone when the new one is longer than the server\'s', async () => {
    const [server, local] = [ad(AD, 71), ad(70, 72)].map(other => cut(a, ad(35, 75), other, b));
    const gaps = await gapsOf(trackFixture(server, local));
    assert.deepEqual(gaps.map(g => g.action), ['auto', 'button']);
    assert.ok(gaps[0].endSec <= 215, JSON.stringify(gaps));
  });
});

describe('a shared ad at the edge of the file', () => {
  it('is skipped without new audio before it (review 2: Neon F3)', async () => {
    const server = cut(ad(30), a, b);
    assert.equal((await autosOf(trackFixture(server, cut(ad(30), a, b))))[0].startSec, 0);
    for (const leadSec of [0.192, 0.448]) {
      const [gap] = await autosOf(trackFixture(server, cut(ad(leadSec, 77), ad(30), a, b)));
      assert.ok(gap.startSec >= leadSec && gap.endSec > 28, `${leadSec}: ${JSON.stringify(gap)}`);
    }
  });

  it('is skipped without new audio after it (review 2: Neon F3)', async () => {
    const server = cut(a, b, ad(30));
    const adEnd = server.durationSec;
    for (const [offSec, extraSec] of [[0, 0], [0, 0.192], [0, 0.448], [0.9, 0.448], [0.9, 1.344], [1, 1.472], [0.9, 0], [-0.9, 0]]) {
      const local = cut(a, b, ad(30), ...(extraSec ? [ad(extraSec, 77)] : []));
      const input = trackFixture(server, local);
      input.reference.trackDurationSec = adEnd;
      input.reference.durationSec = adEnd + offSec;
      input.reference.ads = [{ startSec: server.ads[0].startSec, endSec: adEnd + offSec }];
      const autos = await autosOf(input);
      const name = `${offSec} ${extraSec}: ${JSON.stringify(autos)}`;
      assert.equal(autos.length, 1, name);
      assert.ok(autos[0].endSec <= adEnd + 0.001 && autos[0].endSec > adEnd - 1, name);
      if (!extraSec) assert.equal(autos[0].endSec, local.durationSec, name);
    }
  });
});

describe('a show that fades before another ad', () => {
  const swapped = (local = cut(a, ad(AD, 72), b)) => trackFixture(cut(a, ad(), b), local);

  it('is a known edge on both sides of the slot', async () => {
    await assertSkipsAd(soften(swapped(), [178.8, 180.3], [219.7, 221.2]));
  });

  it('is a known edge with short silences in the fade', async () => {
    const faded = (seed: number) => silence(cut(a, ad(AD, seed), b), [220.2, 220.3], [220.6, 220.7]);
    await assertSkipsAd(soften(trackFixture(faded(71), faded(72)), [178.8, 180.3], [219.7, 221.2]));
  });

  it('proves nothing when the fade is a drone or silence', async () => {
    const droning = (seed: number) => drone(cut(a, ad(AD, seed), b), [178.4, 180]);
    assert.deepEqual(await autosOf(soften(trackFixture(droning(71), droning(72)), [178.4, 180])), []);
    const silent = (seed: number) => silence(cut(a, ad(AD, seed), b), [177.5, 180]);
    assert.deepEqual(await autosOf(trackFixture(silent(71), silent(72))), []);
  });

  it('proves nothing when what follows is under speech level too', async () => {
    assert.deepEqual(await autosOf(soften(swapped(), [178.8, 183])), []);
  });

  it('proves nothing when the show changed before the cue', async () => {
    const local = replace(cut(a, ad(AD, 72), b), [177, 180]);
    assert.deepEqual(await autosOf(soften(swapped(local), [175.6, 177])), []);
  });
});

describe('a wrong server cue', () => {
  it('that starts under 30 s early never skips the show before a different ad', async () => {
    for (const early of [3, 5, 7, 12.5, 13, 20, 29]) {
      for (const paused of [true, false]) {
        for (const adSec of [AD, 70]) {
          const input = trackFixture(cut(a, ad(), b), cut(a, ad(adSec, 72), b));
          input.reference.ads = [{ startSec: SLOT.startSec - early, endSec: SLOT.endSec }];
          if (paused) soften(input, [SLOT.startSec - early + 3.6, SLOT.startSec - early + 5]);
          for (const gap of await autosOf(input)) {
            assert.ok(gap.startSec >= SLOT.startSec, `${early} ${paused}: ${JSON.stringify(gap)}`);
          }
        }
      }
    }
  });

  it('that starts early before a pod with one new spot offers the part from the cue as a button', async () => {
    const [server, local] = [71, 72].map(seed => cut(a, ad(30, seed), ad(30, 75), b));
    const input = trackFixture(server, local);
    input.reference.ads = [{ startSec: 175, endSec: 240 }];
    const gaps = await gapsOf(soften(input, [178.6, 180]));
    assert.deepEqual(gaps.map(g => g.action), ['button', 'auto']);
    assert.ok(gaps[1].startSec >= 210, JSON.stringify(gaps));
  });

  it('that ends under 30 s late never skips the show after a different ad', async () => {
    for (const late of [3, 5, 7, 12.5, 13, 20, 29]) {
      for (const paused of [true, false]) {
        const input = trackFixture(cut(a, ad(), b), cut(a, ad(AD, 72), b));
        input.reference.ads = [{ startSec: SLOT.startSec, endSec: SLOT.endSec + late }];
        if (paused) soften(input, [SLOT.endSec + late - 5, SLOT.endSec + late - 3.6]);
        for (const gap of await autosOf(input)) {
          assert.ok(gap.endSec <= SLOT.endSec, `${late} ${paused}: ${JSON.stringify(gap)}`);
        }
      }
    }
  });

  it('never skips show when a new spot parts it from the slot\'s own ad (review 2: Neon F1)', async () => {
    const spot = ad(30, 75), added = ad(30, 76);
    const cases: [string, Cut, Cut, Range, Range[]][] = [
      ['15 s early', cut(a, spot, b), cut(a, added, spot, b), [165, 210], [[180, 240]]],
      ['15 s late', cut(a, spot, b), cut(a, spot, added, b), [180, 225], [[180, 240]]],
      ['a cue with no ad', cut(a, b), cut(a, added, b), [165, 193], [[180, 210]]],
    ];
    for (const [name, server, local, [startSec, endSec], ads] of cases) {
      const input = trackFixture(server, local);
      input.reference.ads = [{ startSec, endSec }];
      for (const gap of await autosOf(input)) {
        assert.ok(ads.some(([from, to]) => gap.startSec >= from && gap.endSec <= to), `${name}: ${JSON.stringify(gap)}`);
      }
    }
  });

  it('never skips show that ends in a clip the ad break repeats (review 2: Carbon F2)', async () => {
    const speech: CutPart = { block: 0, toSec: 168 }, clip = ad(16, 75), last = ad(12, 76);
    for (const endSec of [212, 228]) {
      const input = trackFixture(cut(speech, clip, clip, last, b), cut(speech, clip, last, b));
      input.reference.ads = [{ startSec: 160, endSec }];
      for (const gap of await autosOf(input)) {
        assert.ok(gap.startSec >= 184 && gap.endSec <= 196, `${endSec}: ${JSON.stringify(gap)}`);
      }
    }
  });

  it('never skips show that runs over two decoder tiles with other clocks (review 2: Carbon F3)', async () => {
    const lastShow = { block: 1, toSec: 6 }, rest = { block: 1, fromSec: 6 };
    for (const cueSec of [157.5, 158, 159]) {
      for (const sign of [1, -1]) {
        const [server, local] = [71, 72].map(seed => cut(a, lastShow, ad(AD, seed), rest));
        const input = trackFixture(server, local);
        input.reference.ads = [{ startSec: cueSec, endSec: 186 + AD }];
        const { decode } = input;
        // Each tile starts almost half a word off the grid, early ones the other way than late ones,
        // and only the phase half a word off on the other side agrees.
        input.decode = async (at, ...limits) => {
          if (at === 0) return decode(at, ...limits);
          const late = at < 150 === sign > 0;
          const window = await decode(at + (late ? DAI_FP_HOP_SEC : -DAI_FP_HOP_SEC), ...limits);
          return { ...window, startSec: at + (late ? 0.49 : -0.499) * DAI_FP_HOP_SEC };
        };
        for (const gap of await autosOf(input)) assert.ok(gap.startSec >= 186, `${cueSec} ${sign}: ${JSON.stringify(gap)}`);
      }
    }
  });

  /**
   * NOT SAFE, and accepted (ADR-062): audio both cuts share is told from show by its length alone.
   * These cases skip show. They are here so that nobody takes the rule for a proof.
   */
  it('KNOWN LEAK: 30 s or more wrong, or a little wrong in front of a shared ad, it does skip show', async () => {
    const swapped = (startSec: number, endSec: number) => {
      const input = trackFixture(cut(a, ad(), b), cut(a, ad(AD, 72), b));
      input.reference.ads = [{ startSec, endSec }];
      return input;
    };
    const podAfterShow = (early: number) => {
      const [server, local] = [71, 72].map(seed => cut(a, ad(30, 75), ad(30, seed), b));
      const input = trackFixture(server, local);
      input.reference.ads = [{ startSec: 180 - early, endSec: 240 }];
      return input;
    };
    const cases: [string, TrackInput, Range, number][] = [
      ['31 s early', swapped(149, 220), [180, 220], 29.3],
      ['35 s early', swapped(145, 220), [180, 220], 33.3],
      ['31 s late', swapped(180, 251), [180, 220], 29.2],
      ['35 s late', swapped(180, 255), [180, 220], 33.3],
      ['5 s early, then a shared ad', podAfterShow(5), [180, 240], 3.3],
      ['20 s early, then a shared ad', podAfterShow(20), [180, 240], 18.3],
    ];
    for (const [name, input, [adStart, adEnd], leakSec] of cases) {
      const [gap, ...rest] = await autosOf(input);
      assert.equal(rest.length, 0, name);
      const show = Math.max(0, adStart - gap.startSec) + Math.max(0, gap.endSec - adEnd);
      assert.ok(Math.abs(show - leakSec) < 0.2, `${name}: ${show} s of show`);
    }
  });

  it('never skips show that a pause parts from the rest of the shared audio', async () => {
    const paused = (seed: number) => silence(cut(a, ad(AD, seed), b), [173, 175.5]);
    const input = trackFixture(paused(71), paused(72));
    input.reference.ads = [{ startSec: 160, endSec: SLOT.endSec }];
    for (const gap of await autosOf(input)) assert.ok(gap.startSec >= SLOT.startSec, JSON.stringify(gap));
  });

  it('that ends late never lets a silence stand for the audio around it (review: Carbon F2)', async () => {
    const coldOpen = { block: 0, toSec: 8.5 }, main = { block: 1 };
    const server = cut(ad(30), ad(30), { quietSec: 4.5 }, coldOpen, main);
    const local = cut(ad(30), { quietSec: 4.5 }, coldOpen, main);
    const input = trackFixture(server, local);
    input.reference.ads = [{ startSec: 0, endSec: 73 }];
    for (const gap of await autosOf(soften(input, [68, 69.4]))) assert.ok(gap.endSec <= 34.5, JSON.stringify(gap));
  });

  it('that starts early never lets a silence stand for added audio (review: Neon F2)', async () => {
    const quiet: CutPart = { quietSec: 15 };
    const input = trackFixture(cut(a, quiet, ad(30), b), cut(a, quiet, ad(2, 77), ad(30), b));
    input.reference.ads = [{ startSec: 175, endSec: 225 }];
    for (const gap of await autosOf(input)) assert.ok(gap.startSec >= 197, JSON.stringify(gap));
  });
});

describe('the same audio throughout', () => {
  const words = randomFrames(400, rng(5));
  const reader = (change: (parts: { ready: Uint8Array; quiet: Uint8Array; words: Uint16Array }) => void = () => {}) => {
    const parts = { ready: new Uint8Array(400).fill(1), quiet: new Uint8Array(400), words: words.slice() };
    change(parts);
    const { ready, quiet } = parts;
    return { ref: { words: parts.words, quiet }, phases: [parts.words, parts.words], quiet: [quiet, quiet], ready } as unknown as TrackReader;
  };
  const at = (offset = 0): Hit => ({ k: 100 + offset, r: 100, p: 0, errors: 0 });

  it('needs every word to be there and decoded', () => {
    assert.equal(sameThroughout(reader(), at(), 0, 400), true);
    assert.equal(sameThroughout(reader(), at(), 0, 401), false);
    assert.equal(sameThroughout(reader(({ words: w }) => w.fill(1)), at(-50), 0, 100), false);
    assert.equal(sameThroughout(reader(), at(50), 300, 400), false);
    assert.equal(sameThroughout(reader(({ ready }) => ready.fill(0, 200, 201)), at(), 0, 400), false);
  });

  it('lets a short silence through, and no long silence or drone', () => {
    assert.equal(sameThroughout(reader(({ quiet }) => quiet.fill(1, 200, 224)), at(), 0, 400), true);
    assert.equal(sameThroughout(reader(({ quiet }) => quiet.fill(1, 200, 280)), at(), 0, 400), false);
    assert.equal(sameThroughout(reader(({ words: w }) => w.fill(0x5a5a, 200, 280)), at(), 0, 400), false);
    assert.equal(sameThroughout(reader(({ quiet }) => quiet.fill(1)), at(), 0, 400), false);
  });
});

describe('a short outro after the last ad', () => {
  const outro = { block: 3 };
  const LAST = { startSec: 360, endSec: 360 + AD };
  const server = () => cut(a, b, ad(), outro);

  it('is joined to the show, so the ad before it is skipped', async () => {
    await assertSkipsAd(trackFixture(server(), server()), LAST);
    const quietEnd = () => silence(server(), [LAST.endSec + 2.5, LAST.endSec + 11]);
    await assertSkipsAd(trackFixture(quietEnd(), quietEnd()), LAST);
  });

  it('leaves the ad alone when any of it is not proven the same to the end', async () => {
    const locals: [string, Cut][] = [
      ['another ad', cut(a, b, ad(AD, 72), outro)],
      ['another outro', replace(server(), [LAST.endSec, LAST.endSec + 11])],
      ['an outro with new words', replace(server(), [LAST.endSec + 5, LAST.endSec + 7])],
      ['new words in the ad', replace(server(), [LAST.startSec + 20, LAST.startSec + 24])],
      ['more after the outro', cut(a, b, ad(), outro, ad(20, 73))],
      ['no outro', cut(a, b, ad())],
    ];
    for (const [name, local] of locals) {
      assert.deepEqual(await autosOf(trackFixture(server(), local)), [], name);
    }
  });

  it('ends where the track ends, when the ad times name another length (review: GLM F3)', async () => {
    /** The server's length for the ad times is `offSec` from its track's own. */
    const measured = (local: Cut, offSec: number) => {
      const input = trackFixture(server(), local);
      input.reference.trackDurationSec = input.reference.durationSec;
      input.reference.durationSec += offSec;
      return input;
    };
    for (const offSec of [-0.9, -0.6, 0.6, 0.9]) {
      await assertSkipsAd(measured(server(), offSec), LAST);
      for (const local of [cut(a, b, ad(), outro, ad(Math.abs(offSec), 73)), cut(a, b, ad(AD, 72), outro), cut(a, b, ad())]) {
        assert.deepEqual(await autosOf(measured(local, offSec)), [], `${offSec} ${local.durationSec}`);
      }
    }
  });

  it('proves nothing by silence alone', async () => {
    const silent = () => silence(server(), [LAST.endSec, LAST.endSec + 11]);
    assert.deepEqual(await autosOf(trackFixture(silent(), silent())), []);
  });
});

describe('decode work in a soft-spoken episode', () => {
  const long = [randomFrames(framesFor(1800), rng(61)), randomFrames(framesFor(1800), rng(62))];
  const episode = () => buildCut(long, [{ block: 0 }, ad(), { block: 1 }], rng(63));
  /** Half of the minute probes fall in quiet speech. */
  const softMinutes = (input: TrackInput) => {
    const ranges: Range[] = [];
    for (let at = 120; at < 3600; at += 120) ranges.push([at - 3, at + 12]);
    return soften(input, ...ranges);
  };

  it('confirms a quiet minute between two sure ones without decoding around it', async () => {
    const input = softMinutes(trackFixture(episode(), episode()));
    const result = await alignDaiTrack(input);
    assert.equal(result.status, 'aligned');
    assert.equal(result.runs.length, 2);
    assert.ok(result.decodedSec < 1200, `${result.decodedSec}`);
  });

  it('decodes the whole stretch when one of its quiet minutes is not proven (review: Neon F3)', async () => {
    const parts: CutPart[] = [{ block: 2, toSec: 20 }, ad(30), { block: 0, toSec: 125 }, { quietSec: 15 }, { block: 1 }];
    const [server, local] = [71, 71].map(seed => cut(...parts.map(p => ('adSec' in p ? ad(30, seed) : p))));
    const start = server.ads[0].endSec;
    const input = soften(trackFixture(server, local), [start, start + 9.5], [start + 65, start + 125]);
    await assertSkipsAd(input, server.ads[0]);
  });

  it('still inspects a quiet minute whose audio is not the show there', async () => {
    const local = replace(episode(), [595, 640]);
    const result = await alignDaiTrack(softMinutes(trackFixture(episode(), local)));
    assert.equal(result.status, 'aligned');
    assert.ok(result.runs.length > 2, 'the replaced part ends a run');
    assert.ok(result.runs.every(r => r.end.listenerSec <= 596 || r.start.listenerSec >= 639 || r.start.listenerSec > 1000));
  });

  it('may decode more of a longer episode, and never less than an hour', () => {
    assert.equal(decodeLimitSec(1800), 3600);
    assert.equal(decodeLimitSec(10800), 8100);
  });
});


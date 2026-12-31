import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { alignDaiTrack, TrackInput } from '../playback/daiTrack';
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
  it('that starts early never skips the show before a different ad', async () => {
    for (const early of [3, 5, 7]) {
      const input = trackFixture(cut(a, ad(), b), cut(a, ad(AD, 72), b));
      input.reference.ads = [{ startSec: SLOT.startSec - early, endSec: SLOT.endSec }];
      soften(input, [SLOT.startSec - early + 3.6, SLOT.startSec - early + 5]);
      for (const gap of await autosOf(input)) assert.ok(gap.startSec >= SLOT.startSec, `${early}: ${JSON.stringify(gap)}`);
    }
  });

  it('that starts early before a pod with one new spot offers that spot as a button', async () => {
    const [server, local] = [71, 72].map(seed => cut(a, ad(30, seed), ad(30, 75), b));
    const input = trackFixture(server, local);
    input.reference.ads = [{ startSec: 175, endSec: 240 }];
    const gaps = await gapsOf(soften(input, [178.6, 180]));
    assert.deepEqual(gaps.map(g => g.action), ['button', 'auto']);
    assert.ok(gaps[1].startSec >= 210, JSON.stringify(gaps));
  });

  it('that ends late never skips the show after a different ad', async () => {
    for (const late of [3, 5, 7]) {
      const input = trackFixture(cut(a, ad(), b), cut(a, ad(AD, 72), b));
      input.reference.ads = [{ startSec: SLOT.startSec, endSec: SLOT.endSec + late }];
      soften(input, [SLOT.endSec + late - 5, SLOT.endSec + late - 3.6]);
      for (const gap of await autosOf(input)) assert.ok(gap.endSec <= SLOT.endSec, `${late}: ${JSON.stringify(gap)}`);
    }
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


import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  DaiAdLibraryCacheStore,
  daiAdLibraryUrl,
  fetchDaiAdLibraryBlob,
  loadOrFetchDaiAdLibrary,
} from '../notes/daiAdLibraryClient';
import { BinaryFetchLike } from '../notes/daiTrackClient';
import { DAI_TIER_B_ENABLED } from '../notes/daiFlags';
import { createDaiTrackService } from '../notes/daiTrackService';
import { computeEpisodeKey } from '../notes/notesModel';
import {
  computeDaiAdSpotIdHex,
  createInsertionAdVerifier,
  DAI_AD_SPOT_MIN_WORDS,
  DAI_TIER_B_TRIM_SEC,
  DaiAdSpot,
  decodeDaiAdLibrary,
  encodeDaiAdLibrary,
} from '../playback/daiAdLibrary';
import { DAI_FP_HOP_SEC as H, DAI_FP_HOP_SIZE } from '../playback/daiFingerprint';
import { alignDaiTrack } from '../playback/daiTrack';
import { DAI_AD_LIBRARY_MAX_BYTES, encodeDaiTrack } from '../playback/daiTrackFormat';
import { framesFor, noisy, randomFrames, rng } from './daiFixtures';

const BUCKET_ID = 'e'.repeat(64);
const EP_KEY = computeEpisodeKey({ feedUrl: 'https://feeds.example.com/show.xml', guid: 'ep-tierb-1' });
const HASH = 'a'.repeat(64);

function makeSpot(wordCount: number, seed: number, opts?: { crossShow?: boolean; sightings?: number }) {
  const words = randomFrames(wordCount, rng(seed));
  const quiet = new Uint8Array(wordCount);
  const active = new Uint8Array(wordCount).fill(1);
  return {
    words,
    quiet,
    active,
    crossShow: opts?.crossShow ?? false,
    episodeSightings: opts?.sightings ?? 3,
  };
}

function makeDecoderFromArrays(phase0: Uint16Array, phase1: Uint16Array, quiet0: Uint8Array, quiet1: Uint8Array) {
  const durationSec = phase0.length * H;
  return async (startSec: number, windowSec: number) => {
    const at = Math.max(0, Math.round(startSec / H));
    const count = Math.max(0, Math.floor(windowSec / H + 1e-9) - 2);
    const end0 = Math.min(phase0.length, at + count);
    const end1 = Math.min(phase1.length, at + count);
    return {
      startSec: at * H,
      phases: [phase0.slice(at, Math.max(at, end0)), phase1.slice(at, Math.max(at, end1))],
      quiet: [quiet0.slice(at, Math.max(at, end0)), quiet1.slice(at, Math.max(at, end1))],
      fileDurationSec: durationSec,
    };
  };
}

function concatU16(parts: readonly Uint16Array[]): Uint16Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint16Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function concatU8(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

describe('dai-ads-v1 binary format (Revision 2 §2)', () => {
  it('round-trips header, sorted spots, flags, sightings, bitsets and SHA-256 bit for bit', () => {
    const s1 = makeSpot(313, 101, { crossShow: true, sightings: 5 });
    const s2 = makeSpot(469, 102, { crossShow: false, sightings: 2 });
    const { bytes, descriptor } = encodeDaiAdLibrary({ bucketId: BUCKET_ID, spots: [s1, s2] });

    assert.equal(descriptor.v, 1);
    assert.equal(descriptor.bucketId, BUCKET_ID);
    assert.equal(descriptor.spots, 2);
    assert.equal(descriptor.bytes, bytes.byteLength);

    const decoded = decodeDaiAdLibrary(bytes, { bucketId: BUCKET_ID, sha256: descriptor.sha256 });
    if (!decoded) throw new Error('expected decoded library');
    assert.equal(decoded.spotCount, 2);
    assert.equal(decoded.bucketId, BUCKET_ID);
    assert.equal(decoded.sha256, descriptor.sha256);
    assert.ok(decoded.spots[0].spotIdHex < decoded.spots[1].spotIdHex, 'spots sorted ascending by spotId');

    for (const src of [s1, s2]) {
      const id = computeDaiAdSpotIdHex(src.words, src.quiet, src.active);
      const found: DaiAdSpot | undefined = decoded.spots.find((s) => s.spotIdHex === id);
      if (!found) throw new Error(`missing spot ${id}`);
      assert.deepEqual(found.words, src.words);
      assert.deepEqual(found.quiet, src.quiet);
      assert.deepEqual(found.active, src.active);
      assert.equal(found.crossShow, src.crossShow);
      assert.equal(found.episodeSightings, src.episodeSightings);
    }
  });

  it('rejects bad magic, reserved bits, unsorted/tampered spotId, low sightings, bad padding, and trailing bytes', () => {
    const s1 = makeSpot(205, 201); // 205 % 8 = 5 -> 3 trailing padding bits
    const s2 = makeSpot(205, 202);
    const { bytes, descriptor } = encodeDaiAdLibrary({ bucketId: BUCKET_ID, spots: [s1, s2] });

    const mutate = (fn: (b: Uint8Array) => void) => {
      const copy = new Uint8Array(bytes);
      fn(copy);
      return decodeDaiAdLibrary(copy);
    };

    assert.equal(mutate((b) => { b[0] = 0x58; }), null, 'bad magic');
    assert.equal(mutate((b) => { b[4] = 2; }), null, 'bad format version');
    assert.equal(mutate((b) => { b[5] = 2; }), null, 'bad dspVersion');
    assert.equal(mutate((b) => { b[8] = 1; }), null, 'non-zero header flags');
    assert.equal(mutate((b) => { b[12] = 1; }), null, 'non-zero header reserved');
    assert.equal(mutate((b) => { b[48 + 18] = 0x02; }), null, 'non-zero spot reserved flag bit');
    assert.equal(mutate((b) => { b[48 + 19] = 1; }), null, 'episodeSightings < 2');
    assert.equal(mutate((b) => { b[48] ^= 0xff; }), null, 'tampered spotId');

    // Non-zero trailing bit in quietMask of spot 0 (after recomputing nothing -> also fails padding check).
    const maskOffset = 48 + 20 + 205 * 2;
    const maskBytes = Math.ceil(205 / 8);
    assert.equal(mutate((b) => { b[maskOffset + maskBytes - 1] |= 0x80; }), null, 'non-zero trailing quiet bit');

    // Trailing garbage byte.
    const extra = new Uint8Array(bytes.byteLength + 1);
    extra.set(bytes, 0);
    assert.equal(decodeDaiAdLibrary(extra), null, 'trailing garbage rejected');

    // Wrong expected bucketId or sha256.
    assert.equal(decodeDaiAdLibrary(bytes, { bucketId: '0'.repeat(64) }), null);
    assert.equal(decodeDaiAdLibrary(bytes, { sha256: '0'.repeat(64) }), null);
    assert.ok(decodeDaiAdLibrary(bytes, { bucketId: BUCKET_ID, sha256: descriptor.sha256 }));
    assert.ok(DAI_AD_SPOT_MIN_WORDS === 140);
  });
});

describe('Tier B insertion matcher (Revision 2 §2 safety & bridging rules)', () => {
  const showA = randomFrames(3000, rng(301)); // 192 s
  const showB = randomFrames(3000, rng(302)); // 192 s
  const refWords = concatU16([showA, showB]);
  const refQuiet = new Uint8Array(refWords.length);
  const refActive = new Uint8Array(refWords.length).fill(1);
  const refDurationSec = refWords.length * H;

  const spotAd1 = makeSpot(framesFor(30), 401, { crossShow: true, sightings: 4 });
  const spotAd2 = makeSpot(framesFor(30), 402, { crossShow: true, sightings: 3 });
  const spotAd3 = makeSpot(framesFor(20), 403, { crossShow: true, sightings: 3 });

  async function runWithInsertion(
    insertionParts: { words: Uint16Array; quiet?: Uint8Array; phase1Only?: boolean }[],
    librarySpots: ReturnType<typeof makeSpot>[]
  ) {
    const insP0Parts: Uint16Array[] = [];
    const insP1Parts: Uint16Array[] = [];
    const insQ0Parts: Uint8Array[] = [];
    const insQ1Parts: Uint8Array[] = [];

    for (const part of insertionParts) {
      const q = part.quiet ?? new Uint8Array(part.words.length);
      if (part.phase1Only) {
        insP0Parts.push(randomFrames(part.words.length, rng(555)));
        insP1Parts.push(noisy(part.words, 0.08, rng(556)));
      } else {
        insP0Parts.push(noisy(part.words, 0.08, rng(557)));
        insP1Parts.push(randomFrames(part.words.length, rng(558)));
      }
      insQ0Parts.push(q);
      insQ1Parts.push(q);
    }

    const showANoisy = noisy(showA, 0.06, rng(501));
    const showBNoisy = noisy(showB, 0.06, rng(502));
    const phase0 = concatU16([showANoisy, ...insP0Parts, showBNoisy]);
    const phase1 = concatU16([
      randomFrames(showA.length, rng(503)),
      ...insP1Parts,
      randomFrames(showB.length, rng(504)),
    ]);
    const quiet0 = concatU8([new Uint8Array(showA.length), ...insQ0Parts, new Uint8Array(showB.length)]);
    const quiet1 = concatU8([new Uint8Array(showA.length), ...insQ1Parts, new Uint8Array(showB.length)]);

    const { bytes } = encodeDaiAdLibrary({ bucketId: BUCKET_ID, spots: librarySpots });
    const decodedLib = decodeDaiAdLibrary(bytes)!;
    const verifyInsertionAds = createInsertionAdVerifier(decodedLib);

    return alignDaiTrack({
      reference: {
        words: refWords,
        quiet: refQuiet,
        active: refActive,
        durationSec: refDurationSec,
        ads: [],
        possibleAds: [],
      },
      decode: makeDecoderFromArrays(phase0, phase1, quiet0, quiet1),
      maxDecodedSec: 1500,
      maxWallMs: 30_000,
      now: () => performance.now(),
      shouldStop: () => false,
      verifyInsertionAds,
    });
  }

  it('auto-skips a full-spot known ad (both phase 0 and half-hop phase 1) strictly 0.5 s inside', async () => {
    const res0 = await runWithInsertion([{ words: spotAd1.words }], [spotAd1]);
    assert.equal(res0.status, 'aligned');
    const autos0 = res0.gaps.filter((g) => g.action === 'auto');
    assert.equal(autos0.length, 1);
    const insStart = showA.length * H;
    const insEnd = (showA.length + spotAd1.words.length) * H;
    assert.ok(autos0[0].startSec >= insStart + DAI_TIER_B_TRIM_SEC - 0.15);
    assert.ok(autos0[0].endSec <= insEnd - DAI_TIER_B_TRIM_SEC + 0.15);

    // Half-hop (phase 1 only) match works identically.
    const res1 = await runWithInsertion([{ words: spotAd1.words, phase1Only: true }], [spotAd1]);
    assert.equal(res1.status, 'aligned');
    assert.equal(res1.gaps.filter((g) => g.action === 'auto').length, 1);
  });

  it('never auto-skips unmatched leading/trailing audio: only the matched known ad auto-skips while remainders stay buttons', async () => {
    const unknownLead = randomFrames(framesFor(25), rng(601));
    const unknownTrail = randomFrames(framesFor(25), rng(602));
    const res = await runWithInsertion(
      [{ words: unknownLead }, { words: spotAd1.words }, { words: unknownTrail }],
      [spotAd1]
    );
    assert.equal(res.status, 'aligned');
    const autos = res.gaps.filter((g) => g.action === 'auto');
    const buttons = res.gaps.filter((g) => g.action === 'button');
    assert.equal(autos.length, 1, 'only the known ad auto-skips');
    const adStart = (showA.length + unknownLead.length) * H;
    const adEnd = adStart + spotAd1.words.length * H;
    assert.ok(autos[0].startSec >= adStart + 0.4, `auto start ${autos[0].startSec} stays inside known ad ${adStart}`);
    assert.ok(autos[0].endSec <= adEnd - 0.4, `auto end ${autos[0].endSec} stays inside known ad ${adEnd}`);
    assert.equal(buttons.length, 2, 'leading and trailing unmatched >=10 s stretches remain manual buttons');
  });

  it('bridges interior gaps <= 2 s (or <= 3 s quiet, total <= 4 s) and splits larger or non-quiet gaps', async () => {
    // 1.5 s non-quiet gap -> bridged into 1 auto-skip.
    const res15 = await runWithInsertion(
      [{ words: spotAd1.words }, { words: randomFrames(framesFor(1.5), rng(701)) }, { words: spotAd2.words }],
      [spotAd1, spotAd2]
    );
    assert.equal(res15.gaps.filter((g) => g.action === 'auto').length, 1, '1.5 s gap bridged');

    // 2.5 s quiet gap -> bridged into 1 auto-skip.
    const quiet25 = framesFor(2.5);
    const resQ25 = await runWithInsertion(
      [
        { words: spotAd1.words },
        { words: randomFrames(quiet25, rng(702)), quiet: new Uint8Array(quiet25).fill(1) },
        { words: spotAd2.words },
      ],
      [spotAd1, spotAd2]
    );
    assert.equal(resQ25.gaps.filter((g) => g.action === 'auto').length, 1, '2.5 s quiet gap bridged');

    // 2.5 s NON-quiet gap -> NOT bridged (2 separate auto-skips).
    const resN25 = await runWithInsertion(
      [{ words: spotAd1.words }, { words: randomFrames(framesFor(2.5), rng(703)) }, { words: spotAd2.words }],
      [spotAd1, spotAd2]
    );
    assert.equal(resN25.gaps.filter((g) => g.action === 'auto').length, 2, '2.5 s non-quiet gap NOT bridged');

    // Two 2.5 s quiet gaps = 5.0 s > 4.0 s total bridged cap -> second gap NOT bridged.
    const resTotalCap = await runWithInsertion(
      [
        { words: spotAd1.words },
        { words: randomFrames(quiet25, rng(704)), quiet: new Uint8Array(quiet25).fill(1) },
        { words: spotAd2.words },
        { words: randomFrames(quiet25, rng(705)), quiet: new Uint8Array(quiet25).fill(1) },
        { words: spotAd3.words },
      ],
      [spotAd1, spotAd2, spotAd3]
    );
    assert.equal(resTotalCap.gaps.filter((g) => g.action === 'auto').length, 2, 'total bridged capped at 4.0 s');
  });

  it('rejects partial <90% spot overlap and vetoes any spot matching reference show audio', async () => {
    // Only 75% of spotAd1 present -> below 90% threshold -> stays button.
    const truncated = spotAd1.words.subarray(0, Math.floor(spotAd1.words.length * 0.75));
    const resPartial = await runWithInsertion([{ words: truncated }], [spotAd1]);
    assert.equal(resPartial.gaps.filter((g) => g.action === 'auto').length, 0);
    assert.equal(resPartial.gaps.filter((g) => g.action === 'button').length, 1);

    // Poisoned spot that copies 20 s of reference show audio -> VETOED even if it matches the insertion!
    const poisonedWords = showA.slice(400, 400 + framesFor(20));
    const poisonedSpot = {
      words: poisonedWords,
      quiet: new Uint8Array(poisonedWords.length),
      active: new Uint8Array(poisonedWords.length).fill(1),
      crossShow: true,
      episodeSightings: 5,
    };
    const resPoison = await runWithInsertion([{ words: poisonedWords }], [poisonedSpot]);
    assert.equal(resPoison.gaps.filter((g) => g.action === 'auto').length, 0, 'reference-show match vetoed');
  });
});

describe('daiAdLibraryClient & Tier B off switch', () => {
  it('ships Tier B switched OFF by default', () => {
    assert.equal(DAI_TIER_B_ENABLED, false);
  });

  it('fetches, verifies bucketId + sha256 + spots, enforces redirect:error, zero auth headers, 128 KiB cap, and cache', async () => {
    const spot = makeSpot(200, 801, { crossShow: true, sightings: 3 });
    const { bytes, descriptor } = encodeDaiAdLibrary({ bucketId: BUCKET_ID, spots: [spot] });
    const capture: { url?: string; init?: unknown } = {};
    const fetchFor =
      (status: number, body: Uint8Array, contentLength?: string): BinaryFetchLike =>
      async (url, init) => {
        capture.url = url;
        capture.init = init;
        return {
          ok: status >= 200 && status < 300,
          status,
          headers: {
            get: (name) => (name.toLowerCase() === 'content-length' ? contentLength ?? String(body.byteLength) : null),
          },
          arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
        };
      };

    const ok = await fetchDaiAdLibraryBlob({
      descriptor,
      apiBaseUrl: 'https://spruceapp.fm/api/notes',
      fetchImpl: fetchFor(200, bytes),
    });
    assert.equal(ok.status, 'ok');
    assert.equal(capture.url, daiAdLibraryUrl(BUCKET_ID, descriptor.sha256, 'https://spruceapp.fm/api/notes'));
    const init = capture.init as { redirect?: string; headers?: Record<string, string> };
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers?.Authorization, undefined);

    const tooBig = await fetchDaiAdLibraryBlob({
      descriptor,
      fetchImpl: fetchFor(200, bytes, String(DAI_AD_LIBRARY_MAX_BYTES + 1)),
    });
    assert.equal(tooBig.status, 'invalid');

    const busy503 = await fetchDaiAdLibraryBlob({ descriptor, fetchImpl: fetchFor(503, new Uint8Array(0)) });
    assert.equal(busy503.status, 'retryable');

    for (const payload of [{ error: 'DAI_AD_LIBRARY_DISABLED' }, { code: 'DAI_AD_LIBRARY_DISABLED' }]) {
      const disabled503 = await fetchDaiAdLibraryBlob({
        descriptor,
        fetchImpl: async () => ({
          ok: false,
          status: 503,
          headers: { get: (n) => (n.toLowerCase() === 'content-type' ? 'application/json' : null) },
          arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(payload)).buffer,
        }),
      });
      assert.equal(disabled503.status, 'unavailable', JSON.stringify(payload));
    }

    // Round 2 Astra F15: stalled 503 JSON body honors timeoutMs.
    let stalledAborted = false;
    const stalled503 = await fetchDaiAdLibraryBlob({
      descriptor,
      timeoutMs: 30,
      fetchImpl: async (_url, init) => ({
        ok: false,
        status: 503,
        headers: { get: (n) => (n.toLowerCase() === 'content-type' ? 'application/json' : null) },
        arrayBuffer: () =>
          new Promise<ArrayBuffer>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              stalledAborted = true;
              reject(new Error('aborted'));
            });
          }),
      }),
    });
    assert.equal(stalledAborted, true);
    assert.equal(stalled503.status, 'retryable');

    // Round 2 Astra F16: unused 404 body cancelled cleanly.
    let notFoundCancelled = false;
    const notFound = await fetchDaiAdLibraryBlob({
      descriptor,
      fetchImpl: async () => ({
        ok: false,
        status: 404,
        headers: { get: () => null },
        body: {
          cancel: async () => {
            notFoundCancelled = true;
          },
          getReader: () => {
            throw new Error('must not read 404 body');
          },
        },
        arrayBuffer: async () => new ArrayBuffer(0),
      }),
    });
    assert.equal(notFound.status, 'unavailable');
    assert.equal(notFoundCancelled, true);

    // Round 1 Astra F14 / DeepSeek F2: streaming oversized chunked response aborts without calling arrayBuffer.
    let chunksRead = 0;
    let streamCancelled = false;
    const streamOver = await fetchDaiAdLibraryBlob({
      descriptor,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            async read() {
              chunksRead += 1;
              return { done: false, value: new Uint8Array(descriptor.bytes + 64) };
            },
            async cancel() {
              streamCancelled = true;
            },
          }),
        },
        async arrayBuffer() {
          throw new Error('must not allocate full arrayBuffer when body reader is available');
        },
      }),
    });
    assert.equal(streamOver.status, 'invalid');
    assert.equal(chunksRead, 1);
    assert.equal(streamCancelled, true);

    const map = new Map<string, Uint8Array>();
    const cache: DaiAdLibraryCacheStore = {
      async read(b, s) { return map.get(`${b}|${s}`) ?? null; },
      async write(b, s, d) { map.set(`${b}|${s}`, new Uint8Array(d)); },
      async remove(b, s) { map.delete(`${b}|${s}`); },
    };
    let calls = 0;
    const countingFetch: BinaryFetchLike = async (url, init) => {
      calls += 1;
      return fetchFor(200, bytes)(url, init);
    };

    const deferred = await loadOrFetchDaiAdLibrary({
      descriptor,
      cache,
      mayFetchNetwork: () => false,
      fetchImpl: countingFetch,
    });
    assert.equal(deferred.status, 'deferred');
    assert.equal(calls, 0);

    const fetched = await loadOrFetchDaiAdLibrary({
      descriptor,
      cache,
      mayFetchNetwork: () => true,
      fetchImpl: countingFetch,
    });
    assert.equal(fetched.status, 'ok');
    assert.equal(calls, 1);

    const fromCache = await loadOrFetchDaiAdLibrary({
      descriptor,
      cache,
      mayFetchNetwork: () => false,
      fetchImpl: countingFetch,
    });
    assert.equal(fromCache.status, 'ok');
    assert.equal(calls, 1);
  });

  it('daiTrackService wires Tier B only when tierBEnabled() is true, recording tier B and adLibrarySha256', async () => {
    const showA = randomFrames(2500, rng(901));
    const showB = randomFrames(2500, rng(902));
    const spot = makeSpot(framesFor(30), 903, { crossShow: true, sightings: 4 });
    const refWords = concatU16([showA, showB]);
    const refQuiet = new Uint8Array(refWords.length);
    const refActive = new Uint8Array(refWords.length).fill(1);
    const sampleCount = (refWords.length + 2) * DAI_FP_HOP_SIZE;
    const refDur = sampleCount / 8000;
    const { descriptor: trackDesc, bytes: trackBytes } = encodeDaiTrack({
      sampleCount,
      measuredDurationSec: refDur,
      words: refWords,
      quiet: refQuiet,
      active: refActive,
      adSegments: [],
      possibleAdSegments: [],
    });
    const { descriptor: libDesc, bytes: libBytes } = encodeDaiAdLibrary({ bucketId: BUCKET_ID, spots: [spot] });
    const decodedLib = decodeDaiAdLibrary(libBytes)!;

    const p0 = concatU16([noisy(showA, 0.06, rng(910)), noisy(spot.words, 0.06, rng(911)), noisy(showB, 0.06, rng(912))]);
    const p1 = randomFrames(p0.length, rng(913));
    const q = new Uint8Array(p0.length);
    const dec = makeDecoderFromArrays(p0, p1, q, q);

    for (const tierBOn of [false, true]) {
      let tierBCalls = 0;
      const saved: { tier: string; adLibrarySha256: string; autos: number; buttons: number }[] = [];
      const svc = createDaiTrackService({
        now: () => 1_700_000_000_000,
        enabled: () => true,
        tierBEnabled: () => tierBOn,
        available: () => true,
        decode: async (_uri, startSec, durationSec) => dec(startSec, durationSec),
        contentHash: async () => HASH,
        load: async () => null,
        countFailedRerun: async () => {},
        save: async (rec) => {
          saved.push({
            tier: rec.tier,
            adLibrarySha256: rec.adLibrarySha256,
            autos: rec.adSegments.length,
            buttons: rec.possibleAdSegments.length,
          });
        },
        apply: () => {},
        loadTrack: async () => {
          const { decodeDaiTrack } = await import('../playback/daiTrackFormat');
          return { status: 'ok', track: decodeDaiTrack(trackBytes)! };
        },
        createTierBVerifier: async () => {
          tierBCalls += 1;
          return {
            adLibrarySha256: decodedLib.sha256,
            verify: createInsertionAdVerifier(decodedLib),
          };
        },
        isStillLocal: () => true,
        isEligible: () => true,
        mayRun: () => true,
        mayFetchNetwork: () => true,
        releaseDecoder: () => {},
      });
      svc.noteFile({ episodeKey: EP_KEY, episodeId: 'ep-b', fileUri: 'file:///ep.mp3', contentHash: HASH });
      svc.noteEdition({
        episodeKey: EP_KEY,
        daiTrack: trackDesc,
        adLibrary: libDesc,
        serverAds: { adSegments: [], possibleAdSegments: [] },
        serverDurationSec: refDur,
      });
      await svc.idle();

      assert.equal(saved.length, 1);
      if (tierBOn) {
        assert.equal(tierBCalls, 1);
        assert.equal(saved[0].tier, 'B');
        assert.equal(saved[0].adLibrarySha256, libDesc.sha256);
        assert.equal(saved[0].autos, 1);
        assert.equal(saved[0].buttons, 0);
      } else {
        assert.equal(tierBCalls, 0, 'Tier B off switch makes zero ad-library calls');
        assert.equal(saved[0].tier, 'A');
        assert.equal(saved[0].adLibrarySha256, '');
        assert.equal(saved[0].autos, 0);
        assert.equal(saved[0].buttons, 1);
      }
    }
  });

  it('Round 1 zero-Tier-B-when-off contract: default build does zero Tier B allocation, lookup, fetch, scan, or persisted row loading', () => {
    assert.equal(DAI_TIER_B_ENABLED, false);
    const root = path.resolve(__dirname, '../../../src/engine/notes');
    const alignStoreSrc = fs.readFileSync(path.join(root, 'daiAlignStore.ts'), 'utf8');
    assert.ok(
      alignStoreSrc.includes('const adLibraryCache = DAI_TIER_B_ENABLED ? createExpoDaiAdLibraryCache() : null;'),
      'adLibraryCache must not be allocated when DAI_TIER_B_ENABLED is false'
    );
    assert.ok(
      alignStoreSrc.includes('...(DAI_TIER_B_ENABLED && adLibraryCache'),
      'createTierBVerifier must not be wired when DAI_TIER_B_ENABLED is false'
    );
    assert.ok(
      alignStoreSrc.includes('...(DAI_TIER_B_ENABLED && update.adLibrary ? { adLibrary: update.adLibrary } : {})'),
      'adLibrary descriptor must not be forwarded when DAI_TIER_B_ENABLED is false'
    );
    const adTimesStoreSrc = fs.readFileSync(path.join(root, 'adTimesStore.ts'), 'utf8');
    assert.ok(adTimesStoreSrc.includes('...(DAI_TIER_B_ENABLED ? { includeAdLibrary: true } : {})'));
    const notesServiceSrc = fs.readFileSync(path.join(root, 'notesService.ts'), 'utf8');
    assert.ok(notesServiceSrc.includes('...(hashedFile && DAI_TIER_B_ENABLED ? { includeAdLibrary: true } : {})'));
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { lookupUpdate } from '../notes/adTimesMaps';
import { createAdTimesService } from '../notes/adTimesService';
import { DaiLocalFile } from '../notes/daiAlignService';
import { DAI_TRACK_ALIGN_VERSION, DaiTrackAlignmentRecord } from '../notes/daiAlignmentRows';
import { DAI_TIER_B_ENABLED, DAI_TRACK_V2_ENABLED } from '../notes/daiFlags';
import {
  BinaryFetchLike,
  DaiTrackCacheStore,
  daiTrackUrl,
  fetchDaiTrackBlob,
  loadOrFetchDaiTrack,
} from '../notes/daiTrackClient';
import { createDaiTrackService, DaiTrackEdition, DaiTrackServiceDeps } from '../notes/daiTrackService';
import { computeEpisodeKey, lookupAdTimestampsApi, NotesFetchLike } from '../notes/notesModel';
import { DAI_FP_HOP_SEC as H, DAI_FP_HOP_SIZE } from '../playback/daiFingerprint';
import {
  canonicalTimelineDigest,
  DAI_TRACK_MAX_BYTES,
  encodeDaiTrack,
} from '../playback/daiTrackFormat';
import { buildCut, Cut, fakeDecoder, noisy, randomFrames, rng } from './daiFixtures';

const EP_KEY = computeEpisodeKey({ feedUrl: 'https://feeds.example.com/show.xml', guid: 'ep-track-1' });
const HASH = 'a'.repeat(64);
const HASH_2 = 'b'.repeat(64);
const BUCKET_ID = 'c'.repeat(64);
const AD_LIB_SHA = 'd'.repeat(64);
const FILE: DaiLocalFile = {
  episodeKey: EP_KEY,
  episodeId: 'ep-1',
  fileUri: 'file:///downloads/ep-1.mp3',
  contentHash: HASH,
};

function makeEncodedTrack(cut: Cut, serverAds: { startSec: number; endSec: number; sponsor?: string }[] = []) {
  const words = cut.frames;
  const quiet = new Uint8Array(words.length);
  const active = new Uint8Array(words.length).fill(1);
  const sampleCount = (words.length + 2) * DAI_FP_HOP_SIZE;
  const durationSec = sampleCount / 8000;
  const { bytes, descriptor } = encodeDaiTrack({
    sampleCount,
    measuredDurationSec: durationSec,
    words,
    quiet,
    active,
    adSegments: serverAds,
    possibleAdSegments: [],
  });
  return { bytes, descriptor, durationSec, serverAds };
}

function makeMemoryCache() {
  const map = new Map<string, Uint8Array>();
  const removed: string[] = [];
  const cache: DaiTrackCacheStore = {
    async read(episodeKey, sha256) {
      return map.get(`${episodeKey}|${sha256}`) ?? null;
    },
    async write(episodeKey, sha256, bytes) {
      map.set(`${episodeKey}|${sha256}`, new Uint8Array(bytes));
    },
    async remove(episodeKey, sha256) {
      const k = `${episodeKey}|${sha256}`;
      removed.push(k);
      map.delete(k);
    },
  };
  return { cache, map, removed };
}

function binaryFetchFor(
  status: number,
  bytes: Uint8Array,
  extra?: { contentLength?: string; capture?: { url?: string; init?: unknown } }
): BinaryFetchLike {
  return async (url, init) => {
    if (extra?.capture) {
      extra.capture.url = url;
      extra.capture.init = init;
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get(name: string) {
          if (name.toLowerCase() === 'content-length') {
            return extra?.contentLength ?? String(bytes.byteLength);
          }
          return null;
        },
      },
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      },
    };
  };
}

const blocks = [randomFrames(3000, rng(11)), randomFrames(3000, rng(12))];
const serverCut = buildCut(blocks, [{ block: 0 }, { block: 1 }], rng(13));
const listenerRaw = buildCut(blocks, [{ block: 0 }, { adSec: 45 }, { block: 1 }], rng(14));
const listenerCut: Cut = { ...listenerRaw, frames: noisy(listenerRaw.frames, 0.08, rng(15)) };
const encodedServer = makeEncodedTrack(serverCut, []);

describe('DAI full-track: lookup opt-in flags and descriptors', () => {
  it('defaults Tier A enabled and Tier B disabled by default', () => {
    assert.equal(DAI_TRACK_V2_ENABLED, true);
    assert.equal(DAI_TIER_B_ENABLED, false);
  });

  it('sends includeTrack and includeAdLibrary only when requested and accepts them on episodeKey finals only', async () => {
    const adLibrary = { v: 1, bucketId: BUCKET_ID, sha256: AD_LIB_SHA, spots: 4, bytes: 8192 };
    const seen: { body?: Record<string, unknown> } = {};
    const fetchOf =
      (body: Record<string, unknown>): NotesFetchLike =>
      async (_url, init) => {
        seen.body = JSON.parse(init?.body ?? '{}');
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) };
      };
    const final = {
      hit: true,
      matchType: 'episodeKey',
      adSegments: [{ startSec: 0, endSec: 30 }],
      durationSec: encodedServer.durationSec,
      daiTrack: encodedServer.descriptor,
      adLibrary,
    };

    const asked = await lookupAdTimestampsApi({
      episodeKey: EP_KEY,
      includeTrack: true,
      includeAdLibrary: true,
      fetchImpl: fetchOf(final),
    });
    assert.equal(seen.body?.includeTrack, true);
    assert.equal(seen.body?.includeAdLibrary, true);
    assert.deepEqual(asked.daiTrack, encodedServer.descriptor);
    assert.deepEqual(asked.adLibrary, adLibrary);

    const upd = lookupUpdate(EP_KEY, asked);
    assert.deepEqual(upd?.daiTrack, encodedServer.descriptor);
    assert.deepEqual(upd?.adLibrary, adLibrary);

    // Not asked -> omitted from request and ignored from response.
    const plain = await lookupAdTimestampsApi({ episodeKey: EP_KEY, fetchImpl: fetchOf(final) });
    assert.equal(seen.body?.includeTrack, undefined);
    assert.equal(seen.body?.includeAdLibrary, undefined);
    assert.equal(plain.daiTrack, undefined);
    assert.equal(plain.adLibrary, undefined);

    // audioHash exact match, partial, or malformed -> ignored.
    const exact = await lookupAdTimestampsApi({
      episodeKey: EP_KEY,
      audioHash: HASH,
      includeTrack: true,
      includeAdLibrary: true,
      fetchImpl: fetchOf({ ...final, matchType: 'audioHash' }),
    });
    assert.equal(exact.daiTrack, undefined);
    assert.equal(exact.adLibrary, undefined);

    const partial = await lookupAdTimestampsApi({
      episodeKey: EP_KEY,
      includeTrack: true,
      includeAdLibrary: true,
      fetchImpl: fetchOf({ ...final, partial: true }),
    });
    assert.equal(partial.daiTrack, undefined);
    assert.equal(partial.adLibrary, undefined);

    const bad = await lookupAdTimestampsApi({
      episodeKey: EP_KEY,
      includeTrack: true,
      includeAdLibrary: true,
      fetchImpl: fetchOf({
        ...final,
        daiTrack: { ...encodedServer.descriptor, bytes: encodedServer.descriptor.bytes + 1 },
        adLibrary: { ...adLibrary, spots: 99 },
      }),
    });
    assert.equal(bad.daiTrack, undefined);
    assert.equal(bad.adLibrary, undefined);
    assert.equal(bad.hit, true);
  });

  it('fetchAnchors in adTimesService accepts an episode final carrying daiTrack even without daiAnchors (F15)', async () => {
    const applied: unknown[] = [];
    const service = createAdTimesService({
      now: () => 1000,
      setTimer: () => 0,
      clearTimer: () => {},
      request: async () => ({ status: 'unavailable', reason: 'failed' }),
      lookup: async () => ({
        result: {
          hit: true,
          matchType: 'episodeKey',
          adSegments: [],
          durationSec: encodedServer.durationSec,
          daiTrack: encodedServer.descriptor,
        },
      }),
      resolve: () => null,
      holdsFinal: () => false,
      apply: (u) => applied.push(u),
      isAudience: () => false,
    });
    service.fetchAnchorsOnce(EP_KEY);
    await new Promise((r) => setImmediate(r));
    assert.equal(applied.length, 1);
  });
});

describe('DAI full-track: daiTrackClient binary fetch, integrity & cache', () => {
  it('fetches, verifies SHA-256 + timelineDigest, enforces redirect:error and zero auth headers', async () => {
    const capture: { url?: string; init?: unknown } = {};
    const out = await fetchDaiTrackBlob({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
      apiBaseUrl: 'https://spruceapp.fm/api/notes',
      fetchImpl: binaryFetchFor(200, encodedServer.bytes, { capture }),
    });
    assert.equal(out.status, 'ok');
    assert.equal(capture.url, daiTrackUrl(EP_KEY, encodedServer.descriptor.sha256, 'https://spruceapp.fm/api/notes'));
    const init = capture.init as { method?: string; redirect?: string; headers?: Record<string, string> };
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers?.Authorization, undefined);
    assert.equal(init.headers?.Accept, 'application/octet-stream');
    assert.equal(out.track.wordCount, serverCut.frames.length);
  });

  it('rejects oversized Content-Length, tampered bytes, wrong digest, and classifies HTTP status codes', async () => {
    const oversized = await fetchDaiTrackBlob({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
      fetchImpl: binaryFetchFor(200, encodedServer.bytes, { contentLength: String(DAI_TRACK_MAX_BYTES + 1) }),
    });
    assert.equal(oversized.status, 'invalid');

    const tampered = new Uint8Array(encodedServer.bytes);
    tampered[90] ^= 0xff;
    const badSha = await fetchDaiTrackBlob({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
      fetchImpl: binaryFetchFor(200, tampered),
    });
    assert.equal(badSha.status, 'invalid');

    const badDigest = await fetchDaiTrackBlob({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: '0'.repeat(64),
      fetchImpl: binaryFetchFor(200, encodedServer.bytes),
    });
    assert.equal(badDigest.status, 'invalid');

    for (const status of [404, 410, 503]) {
      const unavail = await fetchDaiTrackBlob({
        episodeKey: EP_KEY,
        descriptor: encodedServer.descriptor,
        expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
        fetchImpl: binaryFetchFor(status, new Uint8Array(0)),
      });
      assert.equal(unavail.status, 'unavailable', `HTTP ${status}`);
    }

    for (const status of [429, 500, 502]) {
      const retryable = await fetchDaiTrackBlob({
        episodeKey: EP_KEY,
        descriptor: encodedServer.descriptor,
        expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
        fetchImpl: binaryFetchFor(status, new Uint8Array(0)),
      });
      assert.equal(retryable.status, 'retryable', `HTTP ${status}`);
    }
  });

  it('reads verified cache offline, purges corrupt cache, and defers network fetch when blocked', async () => {
    const { cache, map } = makeMemoryCache();
    let fetchCount = 0;
    const countingFetch: BinaryFetchLike = async (url, init) => {
      fetchCount += 1;
      return binaryFetchFor(200, encodedServer.bytes)(url, init);
    };

    // Network blocked (offline / Wi-Fi only) + empty cache -> deferred, zero network calls.
    const deferred = await loadOrFetchDaiTrack({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
      cache,
      mayFetchNetwork: () => false,
      fetchImpl: countingFetch,
    });
    assert.equal(deferred.status, 'deferred');
    assert.equal(fetchCount, 0);

    // Network allowed -> fetches once and caches.
    const fetched = await loadOrFetchDaiTrack({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
      cache,
      mayFetchNetwork: () => true,
      fetchImpl: countingFetch,
    });
    assert.equal(fetched.status, 'ok');
    assert.equal(fetchCount, 1);
    assert.equal(map.size, 1);

    // Cached -> succeeds even while offline (zero network calls).
    const cached = await loadOrFetchDaiTrack({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
      cache,
      mayFetchNetwork: () => false,
      fetchImpl: countingFetch,
    });
    assert.equal(cached.status, 'ok');
    assert.equal(fetchCount, 1);

    // Corrupt cache entry -> purged and re-fetched when online.
    const corrupt = new Uint8Array(encodedServer.bytes);
    corrupt[100] ^= 0x55;
    await cache.write(EP_KEY, encodedServer.descriptor.sha256, corrupt);
    const recovered = await loadOrFetchDaiTrack({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
      cache,
      mayFetchNetwork: () => true,
      fetchImpl: countingFetch,
    });
    assert.equal(recovered.status, 'ok');
    assert.equal(fetchCount, 2);
  });
});

interface TrackHarness {
  deps: DaiTrackServiceDeps;
  saved: DaiTrackAlignmentRecord[];
  applied: DaiTrackAlignmentRecord[];
  fallbacks: string[];
  deletedTracks: string[];
  fetchCalls: number;
  decodeCalls: number;
  released: number;
  hashes: Record<string, string>;
  state: {
    enabled: boolean;
    available: boolean;
    local: boolean;
    eligible: boolean;
    mayRun: boolean;
    mayFetchNetwork: boolean;
    saveShouldFail: boolean;
    decodeClockStepMs: number;
    loadStatus?: 'unavailable' | 'retryable' | 'invalid';
  };
}

function makeTrackHarness(cut: Cut = listenerCut, stored = new Map<string, DaiTrackAlignmentRecord>()): TrackHarness {
  const dec = fakeDecoder(cut);
  const { cache } = makeMemoryCache();
  let clock = 1_700_000_000_000;
  const h: TrackHarness = {
    saved: [],
    applied: [],
    fallbacks: [],
    deletedTracks: [],
    fetchCalls: 0,
    decodeCalls: 0,
    released: 0,
    hashes: { [FILE.fileUri]: HASH },
    state: {
      enabled: true,
      available: true,
      local: true,
      eligible: true,
      mayRun: true,
      mayFetchNetwork: true,
      saveShouldFail: false,
      decodeClockStepMs: 0,
    },
    deps: null!,
  };
  h.deps = {
    now: () => clock,
    enabled: () => h.state.enabled,
    tierBEnabled: () => false,
    available: () => h.state.available,
    decode: async (_uri, startSec, durationSec, deadlineMs) => {
      h.decodeCalls += 1;
      clock += h.state.decodeClockStepMs;
      const w = await dec.decode(startSec, durationSec, deadlineMs);
      const p0 = w.phases[0];
      const p1 = randomFrames(p0.length, rng(900 + Math.round(startSec)));
      return {
        ...w,
        phases: [p0, p1],
        quiet: [new Uint8Array(p0.length), new Uint8Array(p1.length)],
      };
    },
    contentHash: async (uri) => h.hashes[uri] ?? null,
    load: async (ep, hash) => stored.get(`${ep}|${hash}`) ?? null,
    save: async (rec) => {
      if (h.state.saveShouldFail) throw new Error('disk full');
      h.saved.push(rec);
      stored.set(`${rec.episodeKey}|${rec.contentHash}`, rec);
    },
    apply: (rec) => h.applied.push(rec),
    loadTrack: async ({ episodeKey, descriptor, expectedTimelineDigest, mayFetchNetwork, shouldStop }) => {
      if (h.state.loadStatus) {
        h.fetchCalls += 1;
        return { status: h.state.loadStatus };
      }
      return loadOrFetchDaiTrack({
        episodeKey,
        descriptor,
        expectedTimelineDigest,
        cache,
        mayFetchNetwork,
        shouldStop,
        fetchImpl: async (url, init) => {
          h.fetchCalls += 1;
          return binaryFetchFor(200, encodedServer.bytes)(url, init);
        },
      });
    },
    deleteCachedTrack: async (ep, sha) => {
      h.deletedTracks.push(`${ep}|${sha}`);
      await cache.remove(ep, sha);
    },
    isStillLocal: () => h.state.local,
    isEligible: () => h.state.eligible,
    mayRun: () => h.state.mayRun,
    mayFetchNetwork: () => h.state.mayFetchNetwork,
    releaseDecoder: () => {
      h.released += 1;
    },
    onFallbackToV1: (ep) => h.fallbacks.push(ep),
    yieldTurn: () => new Promise((r) => setImmediate(r)),
  };
  return h;
}

function makeEdition(overrides: Partial<DaiTrackEdition> = {}): DaiTrackEdition {
  return {
    episodeKey: EP_KEY,
    daiTrack: encodedServer.descriptor,
    serverAds: { adSegments: [], possibleAdSegments: [] },
    serverDurationSec: encodedServer.durationSec,
    ...overrides,
  };
}

describe('DAI full-track: daiTrackService worker', () => {
  it('aligns a listener-only insertion into a Tier A v2 record, applies showRuns, and deletes cached track after durable save', async () => {
    const h = makeTrackHarness();
    const service = createDaiTrackService(h.deps);
    service.noteEdition(makeEdition());
    service.noteFile(FILE);
    await service.idle();

    assert.equal(h.fetchCalls, 1);
    assert.equal(h.saved.length, 1);
    assert.equal(h.applied.length, 1);
    assert.equal(h.released, 1);
    assert.equal(h.fallbacks.length, 0);
    const rec = h.saved[0];
    assert.equal(rec.version, DAI_TRACK_ALIGN_VERSION);
    assert.equal(rec.tier, 'A');
    assert.equal(rec.status, 'aligned');
    assert.equal(rec.adSegments.length, 0, 'listener-only insertion never auto-skips in Tier A');
    assert.equal(rec.possibleAdSegments.length, 1, 'listener-only insertion becomes a Skip Ad button');
    assert.ok(rec.showRuns.length >= 2, 'verified showRuns persisted for feed chapter suppression');
    assert.equal(h.deletedTracks.length, 1, 'cached binary track deleted after durable save');

    // Re-notifying the same file + edition does not re-fetch or re-decode.
    const decodesBefore = h.decodeCalls;
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();
    assert.equal(h.fetchCalls, 1);
    assert.equal(h.decodeCalls, decodesBefore);
  });

  it('respects DAI_TRACK_V2_ENABLED off switch, 404 unavailability, and policy re-checks before fetch (F16)', async () => {
    // Off switch -> zero fetch/decode, immediate fallback to v1.
    const disabled = makeTrackHarness();
    disabled.state.enabled = false;
    const sDisabled = createDaiTrackService(disabled.deps);
    sDisabled.noteFile(FILE);
    sDisabled.noteEdition(makeEdition());
    await sDisabled.idle();
    assert.equal(disabled.fetchCalls, 0);
    assert.equal(disabled.decodeCalls, 0);
    assert.deepEqual(disabled.fallbacks, [EP_KEY]);

    // Ineligible (Smart Skip off or private feed) -> zero fetch/decode.
    const inelig = makeTrackHarness();
    inelig.state.eligible = false;
    const sInelig = createDaiTrackService(inelig.deps);
    sInelig.noteFile(FILE);
    sInelig.noteEdition(makeEdition());
    await sInelig.idle();
    assert.equal(inelig.fetchCalls, 0);
    assert.equal(inelig.decodeCalls, 0);

    // Offline / Wi-Fi blocked -> zero fetch, falls back to v1 without recording a failure.
    const offline = makeTrackHarness();
    offline.state.mayFetchNetwork = false;
    const sOffline = createDaiTrackService(offline.deps);
    sOffline.noteFile(FILE);
    sOffline.noteEdition(makeEdition());
    await sOffline.idle();
    assert.equal(offline.fetchCalls, 0);
    assert.equal(offline.saved.length, 0);
    assert.deepEqual(offline.fallbacks, [EP_KEY]);

    // Terminal 404 -> falls back to v1 and does not re-fetch on subsequent triggers.
    const unavail = makeTrackHarness();
    unavail.state.loadStatus = 'unavailable';
    const sUnavail = createDaiTrackService(unavail.deps);
    sUnavail.noteFile(FILE);
    sUnavail.noteEdition(makeEdition());
    await sUnavail.idle();
    sUnavail.noteFile(FILE);
    await sUnavail.idle();
    assert.equal(unavail.fetchCalls, 1, 'terminal 404 never retries within session');
    assert.equal(unavail.fallbacks.length, 2);
  });

  it('aborts early on slow codecs (Android AAC decode rate cap) and falls back to v1', async () => {
    const h = makeTrackHarness();
    // Simulate 30 ms per decoded audio second (~270 ms per 9 s probe) against an 18 ms/s cap.
    h.state.decodeClockStepMs = 300;
    h.deps.maxDecodeMsPerAudioSec = 18;
    h.deps.minRateSampleSec = 24;
    const service = createDaiTrackService(h.deps);
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();
    assert.equal(h.saved.length, 1);
    assert.equal(h.saved[0].status, 'failed');
    assert.equal(h.saved[0].reason, 'budget');
    assert.equal(h.applied.length, 0, 'failed v2 never overwrites working v1');
    assert.deepEqual(h.fallbacks, [EP_KEY]);
    assert.ok(h.decodeCalls <= 6, `aborted early after ${h.decodeCalls} probes`);
  });

  it('keeps cached track when save fails or run is cancelled, and drops result if file changed mid-run', async () => {
    const saveFail = makeTrackHarness();
    saveFail.state.saveShouldFail = true;
    const sFail = createDaiTrackService(saveFail.deps);
    sFail.noteFile(FILE);
    sFail.noteEdition(makeEdition());
    await sFail.idle();
    assert.equal(saveFail.deletedTracks.length, 0, 'cached track kept if SQLite save fails');

    const replaced = makeTrackHarness();
    const realDecode = replaced.deps.decode;
    replaced.deps.decode = async (...args) => {
      replaced.hashes[FILE.fileUri] = HASH_2;
      return realDecode(...args);
    };
    const sRep = createDaiTrackService(replaced.deps);
    sRep.noteFile(FILE);
    sRep.noteEdition(makeEdition());
    await sRep.idle();
    assert.equal(replaced.saved.length + replaced.applied.length, 0);
  });

  it('re-runs when a newer edition arrives while a job is actively running (verified F13(3))', async () => {
    const serverCut2 = buildCut(blocks, [{ adSec: 15 }, { block: 0 }, { block: 1 }], rng(25));
    const encoded2 = makeEncodedTrack(serverCut2, [{ startSec: 0, endSec: 15 }]);
    const h = makeTrackHarness();
    const origLoadTrack = h.deps.loadTrack;
    let firstRun = true;
    let serviceRef: ReturnType<typeof createDaiTrackService> | null = null;
    h.deps.loadTrack = async (params) => {
      if (params.descriptor.sha256 === encoded2.descriptor.sha256) {
        return loadOrFetchDaiTrack({
          ...params,
          fetchImpl: binaryFetchFor(200, encoded2.bytes),
        });
      }
      if (firstRun) {
        firstRun = false;
        // Newer edition arrives while job 1 is in flight.
        serviceRef?.noteEdition({
          episodeKey: EP_KEY,
          daiTrack: encoded2.descriptor,
          serverAds: { adSegments: [{ startSec: 0, endSec: 15, confidence: 0.95, source: 'ai' }], possibleAdSegments: [] },
          serverDurationSec: encoded2.durationSec,
        });
      }
      return origLoadTrack(params);
    };
    const service = createDaiTrackService(h.deps);
    serviceRef = service;
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();

    assert.equal(h.saved.length, 2, 'newer edition queued while job ran is processed immediately after');
    assert.equal(h.saved[1].trackSha256, encoded2.descriptor.sha256);
    assert.equal(
      h.saved[1].timelineDigest,
      canonicalTimelineDigest({
        measuredDurationSec: encoded2.durationSec,
        adSegments: [{ startSec: 0, endSec: 15 }],
        possibleAdSegments: [],
      })
    );
    assert.ok(H > 0);
  });
});

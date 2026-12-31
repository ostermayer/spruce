import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { lookupUpdate } from '../notes/adTimesMaps';
import { createAdTimesService } from '../notes/adTimesService';
import { DAI_MAX_ATTEMPTS, DaiLocalFile } from '../notes/daiAlignService';
import {
  AlignedAdTimes,
  countFailedRerun,
  DAI_TRACK_ALIGN_VERSION,
  DaiAlignmentRecord,
  DaiTrackAlignmentRecord,
  saveOverOtherTrackRow,
  selectAllSettledDaiRows,
  selectDaiTrackAlignmentRow,
  upsertDaiTrackAlignmentRow,
  withAlignedRecords,
  withV1InCharge,
} from '../notes/daiAlignmentRows';
import { migrateNotesDatabase, NotesBindValue, NotesDatabase } from '../notes/notesSchema';
import { DAI_ALIGN_VERSION } from '../playback/daiAlignment';
import { alignedFileKey } from '../playback/smartSkip';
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
      isRenewal: () => false,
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

    for (const status of [400, 404, 405, 410]) {
      const unavail = await fetchDaiTrackBlob({
        episodeKey: EP_KEY,
        descriptor: encodedServer.descriptor,
        expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
        fetchImpl: binaryFetchFor(status, new Uint8Array(0)),
      });
      assert.equal(unavail.status, 'unavailable', `HTTP ${status}`);
    }

    // Explicit 503 DAI_TRACK_DISABLED JSON (server's exact `error` field AND legacy `code` alias) -> terminal unavailable;
    // busy/transient 503 -> retryable with Retry-After (Round 2: Astra F17 / Neon F3 / Carbon F4 / GLM F3 / DeepSeek F1).
    for (const payload of [{ error: 'DAI_TRACK_DISABLED' }, { code: 'DAI_TRACK_DISABLED' }]) {
      const disabled503 = await fetchDaiTrackBlob({
        episodeKey: EP_KEY,
        descriptor: encodedServer.descriptor,
        expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
        fetchImpl: async () => ({
          ok: false,
          status: 503,
          headers: { get: (n) => (n.toLowerCase() === 'content-type' ? 'application/json' : null) },
          arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(payload)).buffer,
        }),
      });
      assert.equal(disabled503.status, 'unavailable', JSON.stringify(payload));
    }

    const busy503 = await fetchDaiTrackBlob({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        headers: {
          get: (n) => {
            if (n.toLowerCase() === 'retry-after') return '5';
            if (n.toLowerCase() === 'content-type') return 'application/json';
            return null;
          },
        },
        arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ error: 'DAI_TRACK_BUSY' })).buffer,
      }),
    });
    assert.equal(busy503.status, 'retryable');
    assert.equal(busy503.retryAfterSec, 5);

    for (const status of [429, 500, 502, 503]) {
      const retryable = await fetchDaiTrackBlob({
        episodeKey: EP_KEY,
        descriptor: encodedServer.descriptor,
        expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
        fetchImpl: binaryFetchFor(status, new Uint8Array(0)),
      });
      assert.equal(retryable.status, 'retryable', `HTTP ${status}`);
    }
  });

  it('Round 1 Astra F14 / DeepSeek F2: aborts chunked stream immediately when bytes exceed descriptor cap without full allocation', async () => {
    let chunksRead = 0;
    let cancelled = false;
    let signalAborted = false;
    const out = await fetchDaiTrackBlob({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
      fetchImpl: async (_url, init) => {
        init?.signal?.addEventListener('abort', () => {
          signalAborted = true;
        });
        return {
          ok: true,
          status: 200,
          headers: { get: () => null }, // chunked response: no Content-Length!
          body: {
            getReader: () => ({
              async read() {
                chunksRead += 1;
                if (chunksRead <= 100) {
                  return { done: false, value: new Uint8Array(Math.ceil(encodedServer.descriptor.bytes / 2) + 10) };
                }
                return { done: true, value: undefined };
              },
              async cancel() {
                cancelled = true;
              },
            }),
          },
          async arrayBuffer() {
            throw new Error('must not call arrayBuffer when streaming body reader is available');
          },
        };
      },
    });
    assert.equal(out.status, 'invalid');
    assert.equal(chunksRead, 2, 'must stop immediately on the chunk that overflows descriptor.bytes');
    assert.equal(cancelled, true);
    assert.equal(signalAborted, true);
  });

  it('Round 2 Astra F15 & F16: stalled 503 JSON body honors fetch timeout and early non-2xx responses discard unused bodies', async () => {
    // Astra F15: 503 response with hanging JSON body must abort cleanly on timeoutMs instead of stalling forever.
    let aborted503 = false;
    const stalled503 = await fetchDaiTrackBlob({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
      timeoutMs: 30,
      fetchImpl: async (_url, init) => ({
        ok: false,
        status: 503,
        headers: { get: (n) => (n.toLowerCase() === 'content-type' ? 'application/json' : null) },
        arrayBuffer: () =>
          new Promise<ArrayBuffer>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              aborted503 = true;
              reject(new Error('aborted'));
            });
          }),
      }),
    });
    assert.equal(aborted503, true, 'abort timer must stay armed while reading 503 JSON body');
    assert.equal(stalled503.status, 'retryable');

    // Astra F16: unused 429 response body is explicitly cancelled/discarded.
    let bodyCancelled = false;
    const rateLimited = await fetchDaiTrackBlob({
      episodeKey: EP_KEY,
      descriptor: encodedServer.descriptor,
      expectedTimelineDigest: encodedServer.descriptor.timelineDigest,
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        headers: { get: (n) => (n.toLowerCase() === 'retry-after' ? '3' : null) },
        body: {
          cancel: async () => {
            bodyCancelled = true;
          },
          getReader: () => {
            throw new Error('must not read unused 429 body');
          },
        },
        arrayBuffer: async () => {
          throw new Error('must not buffer unused 429 body');
        },
      }),
    });
    assert.equal(rateLimited.status, 'retryable');
    assert.equal(rateLimited.retryAfterSec, 3);
    assert.equal(bodyCancelled, true, 'unused 429 body must be cancelled');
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

function nodeNotesDatabase(db: DatabaseSync): NotesDatabase {
  return {
    execAsync: async (source) => {
      db.exec(source);
    },
    runAsync: async (source, params) => ({ changes: Number(db.prepare(source).run(...params).changes) }),
    getFirstAsync: async <T>(source: string, params: NotesBindValue[]) => (db.prepare(source).get(...params) as T | undefined) ?? null,
    getAllAsync: async <T>(source: string, params: NotesBindValue[]) => db.prepare(source).all(...params) as T[],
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
    countFailedRerun: async (rec, failedRerun) => {
      const key = `${rec.episodeKey}|${rec.contentHash}`;
      const row = stored.get(key);
      if (row?.timelineDigest === rec.timelineDigest) stored.set(key, { ...row, failedRerun, updatedAt: clock });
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

    assert.equal(h.saved.length, 1, 'stale in-flight job 1 discarded without saving; newer edition 2 saved (Astra F6)');
    assert.equal(h.saved[0].trackSha256, encoded2.descriptor.sha256);
    assert.equal(
      h.saved[0].timelineDigest,
      canonicalTimelineDigest({
        measuredDurationSec: encoded2.durationSec,
        adSegments: [{ startSec: 0, endSec: 15 }],
        possibleAdSegments: [],
      })
    );
    assert.ok(H > 0);
  });

  it('Round 1 Astra F7 / Neon F1 / DeepSeek F1: preserves raw server spans with 1–2 s gaps for timelineDigest verification', async () => {
    const rawAds = [
      { startSec: 100, endSec: 130, confidence: 0.95 },
      { startSec: 131, endSec: 161, confidence: 0.95 },
    ];
    const track = makeEncodedTrack(serverCut, rawAds);
    const res = await lookupAdTimestampsApi({
      episodeKey: EP_KEY,
      includeTrack: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            hit: true,
            matchType: 'episodeKey',
            durationSec: track.durationSec,
            adSegments: rawAds,
            possibleAdSegments: [],
            daiTrack: track.descriptor,
          }),
      }),
    });
    // Legacy display normalization merges 1 s gap, while rawServerAdSegments preserves exact server spans.
    assert.equal(res.adSegments.length, 1);
    assert.equal(res.rawServerAdSegments?.length, 2);
    const upd = lookupUpdate(EP_KEY, res);
    assert.equal(upd?.rawServerAdSegments?.length, 2);
    const digest = canonicalTimelineDigest({
      measuredDurationSec: track.durationSec,
      adSegments: upd!.rawServerAdSegments!,
      possibleAdSegments: upd!.rawServerPossibleAdSegments ?? [],
    });
    assert.equal(digest, track.descriptor.timelineDigest);
  });

  it('Round 1 Astra F6: returning to an earlier descriptor after Tier B withdrawal re-aligns and replaces the Tier B verdict', async () => {
    const stored = new Map<string, DaiTrackAlignmentRecord>();
    const h = makeTrackHarness(listenerCut, stored);
    h.deps.tierBEnabled = () => true;
    h.deps.createTierBVerifier = async () => ({
      status: 'ok' as const,
      adLibrarySha256: AD_LIB_SHA,
      verify: async ({ trimmed }) => [{ startSec: trimmed.startSec, endSec: trimmed.endSec }],
    });
    const service = createDaiTrackService(h.deps);
    const libDesc = { v: 1 as const, bucketId: BUCKET_ID, sha256: AD_LIB_SHA, spots: 1, bytes: 2048 };

    // 1. Edition without library -> Tier A manual button.
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();
    assert.equal(h.applied[h.applied.length - 1].tier, 'A');
    assert.equal(h.applied[h.applied.length - 1].adSegments.length, 0);
    assert.equal(h.applied[h.applied.length - 1].possibleAdSegments.length, 1);

    // 2. Edition with library -> Tier B auto-skip.
    service.noteEdition(makeEdition({ adLibrary: libDesc }));
    await service.idle();
    assert.equal(h.applied[h.applied.length - 1].tier, 'B');
    assert.equal(h.applied[h.applied.length - 1].adSegments.length, 1);

    // 3. Edition withdraws library (back to identity 1!) -> must re-align and replace Tier B with Tier A!
    service.noteEdition(makeEdition());
    await service.idle();
    assert.equal(h.applied[h.applied.length - 1].tier, 'A');
    assert.equal(h.applied[h.applied.length - 1].adSegments.length, 0);
    assert.equal(h.applied[h.applied.length - 1].possibleAdSegments.length, 1);
    assert.equal(stored.get(`${EP_KEY}|${HASH}`)?.tier, 'A');
  });

  it('Round 1 Astra F8: persists vetoed showMatch intervals in showRuns so feed sponsor chapters cannot cover replayed show', async () => {
    const replayCutRaw = buildCut(
      blocks,
      [{ block: 0 }, { adSec: 14 }, { block: 0, fromSec: 48, toSec: 76 }, { adSec: 23 }, { block: 1 }],
      rng(77)
    );
    const replayCut: Cut = { ...replayCutRaw, frames: noisy(replayCutRaw.frames, 0.06, rng(78)) };
    const h = makeTrackHarness(replayCut);
    const service = createDaiTrackService(h.deps);
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();
    assert.equal(h.saved.length, 1);
    const rec = h.saved[0];
    assert.equal(rec.status, 'aligned');
    assert.equal(rec.adSegments.length + rec.possibleAdSegments.length, 0);
    // The replay span (~206..234 s) must be covered by persisted `showRuns`.
    const replayMid = blocks[0].length * H + 14 + 14;
    assert.ok(
      rec.showRuns.some((r) => r.startSec <= replayMid && r.endSec >= replayMid),
      `expected vetoed replay around ${replayMid.toFixed(1)} s in showRuns: ${JSON.stringify(rec.showRuns)}`
    );
  });

  it('Round 1 GLM F1: failed v2 re-run for a newer edition never overwrites an existing settled v2 row in SQLite', async () => {
    const stored = new Map<string, DaiTrackAlignmentRecord>();
    const h = makeTrackHarness(listenerCut, stored);
    const service = createDaiTrackService(h.deps);
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();
    assert.equal(stored.get(`${EP_KEY}|${HASH}`)?.status, 'aligned');
    const originalTrackSha = stored.get(`${EP_KEY}|${HASH}`)!.trackSha256;

    // Newer edition arrives and fails with budget (slow codec).
    const serverCut2 = buildCut(blocks, [{ adSec: 15 }, { block: 0 }, { block: 1 }], rng(79));
    const encoded2 = makeEncodedTrack(serverCut2, [{ startSec: 0, endSec: 15 }]);
    const origLoad = h.deps.loadTrack;
    h.deps.loadTrack = async (params) =>
      params.descriptor.sha256 === encoded2.descriptor.sha256
        ? loadOrFetchDaiTrack({ ...params, fetchImpl: binaryFetchFor(200, encoded2.bytes) })
        : origLoad(params);
    h.state.decodeClockStepMs = 300;
    h.deps.maxDecodeMsPerAudioSec = 18;
    h.deps.minRateSampleSec = 16;

    service.noteEdition(
      makeEdition({
        daiTrack: encoded2.descriptor,
        serverAds: { adSegments: [{ startSec: 0, endSec: 15, confidence: 0.95, source: 'ai' }], possibleAdSegments: [] },
        serverDurationSec: encoded2.durationSec,
      })
    );
    await service.idle();
    assert.equal(stored.get(`${EP_KEY}|${HASH}`)?.status, 'aligned', 'settled v2 row survives failed re-run');
    assert.equal(stored.get(`${EP_KEY}|${HASH}`)?.trackSha256, originalTrackSha);
  });

  it('Round 1 Neon F7: excludes cold-open first decode (Mp3FrameIndex scan) from Android slow-codec abort', async () => {
    const h = makeTrackHarness();
    let clock = 1_700_000_000_000;
    let calls = 0;
    const realDecode = h.deps.decode;
    h.deps.now = () => clock;
    h.deps.maxDecodeMsPerAudioSec = 18;
    h.deps.minRateSampleSec = 24;
    h.deps.decode = async (...args) => {
      calls += 1;
      // Cold-open first decode pays 800 ms Mp3FrameIndex scan; steady-state probes are 20 ms (~2.4 ms/audio-s).
      clock += calls === 1 ? 800 : 20;
      return realDecode(...args);
    };
    const service = createDaiTrackService(h.deps);
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();
    assert.equal(h.saved.length, 1);
    assert.equal(h.saved[0].status, 'aligned', 'fast MP3 with slow cold-open index scan must align cleanly');
  });

  it('Round 1 Astra F11 / GLM F2 / DeepSeek F3: retryable 503 honors Retry-After cooldown and succeeds on later retry', async () => {
    const h = makeTrackHarness();
    let clock = 1_700_000_000_000;
    let first = true;
    const realLoad = h.deps.loadTrack;
    h.deps.now = () => clock;
    h.deps.loadTrack = async (params) => {
      if (first) {
        first = false;
        h.fetchCalls += 1;
        return { status: 'retryable', retryAfterSec: 5 };
      }
      return realLoad(params);
    };
    const service = createDaiTrackService(h.deps);
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();
    assert.equal(h.fetchCalls, 1);
    assert.equal(h.saved.length, 0);

    // Within 5 s cooldown -> does not hammer server.
    clock += 2000;
    service.noteFile(FILE);
    await service.idle();
    assert.equal(h.fetchCalls, 1);

    // Past cooldown -> retries and aligns!
    clock += 4000;
    service.noteFile(FILE);
    await service.idle();
    assert.equal(h.fetchCalls, 2);
    assert.equal(h.saved.length, 1);
    assert.equal(h.saved[0].status, 'aligned');
  });

  it('Round 1 Carbon F3 / Neon F8 / DeepSeek F5: unavailable or deferred adLibrary does not cause re-download or re-decode loops', async () => {
    const libDesc = { v: 1 as const, bucketId: BUCKET_ID, sha256: AD_LIB_SHA, spots: 1, bytes: 2048 };

    // Case 1: adLibrary returns terminal unavailable -> falls back to Tier A once, never re-downloads/re-decodes.
    const unavail = makeTrackHarness();
    unavail.deps.tierBEnabled = () => true;
    unavail.deps.createTierBVerifier = async () => ({ status: 'unavailable' });
    const s1 = createDaiTrackService(unavail.deps);
    s1.noteFile(FILE);
    s1.noteEdition(makeEdition({ adLibrary: libDesc }));
    await s1.idle();
    const decodes1 = unavail.decodeCalls;
    assert.equal(unavail.fetchCalls, 1);
    assert.equal(unavail.saved.length, 1);
    assert.equal(unavail.saved[0].tier, 'A');
    s1.noteFile(FILE);
    s1.noteEdition(makeEdition({ adLibrary: libDesc }));
    await s1.idle();
    assert.equal(unavail.fetchCalls, 1, 'must not re-fetch track after terminal adLibrary 404');
    assert.equal(unavail.decodeCalls, decodes1, 'must not re-decode after terminal adLibrary 404');

    // Case 2: adLibrary deferred (e.g. cellular) -> settles Tier A, retains cached track, 0 decodes on repeated plays, upgrades when online.
    const def = makeTrackHarness();
    def.deps.tierBEnabled = () => true;
    let libOnline = false;
    def.deps.createTierBVerifier = async () =>
      libOnline
        ? {
            status: 'ok' as const,
            adLibrarySha256: AD_LIB_SHA,
            verify: async ({ trimmed }) => [{ startSec: trimmed.startSec, endSec: trimmed.endSec }],
          }
        : { status: 'deferred' };
    const s2 = createDaiTrackService(def.deps);
    s2.noteFile(FILE);
    s2.noteEdition(makeEdition({ adLibrary: libDesc }));
    await s2.idle();
    const decodesAfterTierA = def.decodeCalls;
    assert.equal(def.deletedTracks.length, 0, 'retains cached track while Tier B is deferred');
    assert.equal(def.saved.length, 1);
    assert.equal(def.saved[0].tier, 'A');

    // Repeated play while still deferred -> 0 fetches, 0 decodes!
    s2.noteFile(FILE);
    await s2.idle();
    assert.equal(def.fetchCalls, 1);
    assert.equal(def.decodeCalls, decodesAfterTierA);

    // Network returns -> upgrades to Tier B using cached track (0 extra track fetches) and then deletes cached track.
    libOnline = true;
    s2.noteFile(FILE);
    await s2.idle();
    assert.equal(def.fetchCalls, 1, 'upgrades to Tier B from retained track cache without re-downloading');
    assert.equal(def.saved[def.saved.length - 1].tier, 'B');
    assert.equal(def.deletedTracks.length, 1);
  });

  it('Round 2 Astra F8: SQLite deps.load() failure propagates into v1 fallback without fabricating stored=null or saving failed', async () => {
    const h = makeTrackHarness();
    h.deps.load = async () => {
      throw new Error('sqlite I/O error');
    };
    const service = createDaiTrackService(h.deps);
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();
    assert.equal(h.fetchCalls, 0, 'must not fetch when SQLite load failed');
    assert.equal(h.decodeCalls, 0, 'must not decode when SQLite load failed');
    assert.equal(h.saved.length, 0, 'must never write a row after load failure');
    assert.deepEqual(h.fallbacks, [EP_KEY], 'must fall back to v1 on load error');
  });

  it('Round 2 Astra F9: edition arriving during async deps.save() drops stale apply and runs newer edition', async () => {
    const serverCut2 = buildCut(blocks, [{ adSec: 15 }, { block: 0 }, { block: 1 }], rng(99));
    const encoded2 = makeEncodedTrack(serverCut2, [{ startSec: 0, endSec: 15 }]);
    const h = makeTrackHarness();
    const origLoad = h.deps.loadTrack;
    const origSave = h.deps.save;
    let serviceRef: ReturnType<typeof createDaiTrackService> | null = null;
    let firstSave = true;

    h.deps.loadTrack = async (params) =>
      params.descriptor.sha256 === encoded2.descriptor.sha256
        ? loadOrFetchDaiTrack({ ...params, fetchImpl: binaryFetchFor(200, encoded2.bytes) })
        : origLoad(params);

    h.deps.save = async (rec) => {
      await origSave(rec);
      if (firstSave) {
        firstSave = false;
        // Newer edition arrives while job 1 is suspended inside save()!
        serviceRef?.noteEdition(
          makeEdition({
            daiTrack: encoded2.descriptor,
            serverAds: { adSegments: [{ startSec: 0, endSec: 15, confidence: 0.95, source: 'ai' }], possibleAdSegments: [] },
            serverDurationSec: encoded2.durationSec,
          })
        );
      }
    };

    const service = createDaiTrackService(h.deps);
    serviceRef = service;
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();

    assert.equal(h.applied.length, 1, 'obsolete edition 1 must NOT be applied after save');
    assert.equal(h.applied[0].trackSha256, encoded2.descriptor.sha256, 'only newer edition 2 is applied');
  });

  it('ADR-061 round 1: a forgotten edition is neither applied nor saved: mid-run, as its kept row is read, or later', async () => {
    const stored = new Map<string, DaiTrackAlignmentRecord>();
    const first = makeTrackHarness(listenerCut, stored);
    const service = createDaiTrackService(first.deps);
    const decode = first.deps.decode;
    first.deps.decode = async (...args) => {
      service.forget(EP_KEY);
      return decode(...args);
    };
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();
    service.noteFile(FILE);
    await service.idle();
    assert.deepEqual([first.applied, first.saved], [[], []]);

    first.deps.decode = decode;
    service.noteEdition(makeEdition());
    await service.idle();
    assert.equal(first.applied.length, 1, 'the same edition noted again runs');

    const second = makeTrackHarness(listenerCut, stored);
    const load = second.deps.load;
    const again = createDaiTrackService(second.deps);
    second.deps.load = async (...args) => {
      const row = await load(...args);
      again.forget(EP_KEY);
      return row;
    };
    again.noteFile(FILE);
    again.noteEdition(makeEdition());
    await again.idle();
    assert.deepEqual(second.applied, []);
  });

  it('ADR-061 round 2: the same edition noted again after it was forgotten runs, though the first run was still going', async () => {
    const h = makeTrackHarness();
    const service = createDaiTrackService(h.deps);
    const loadTrack = h.deps.loadTrack;
    let first = true;
    h.deps.loadTrack = async (params) => {
      if (!first) return loadTrack(params);
      first = false;
      service.forget(EP_KEY);
      assert.equal(params.shouldStop?.(), true);
      service.noteEdition(makeEdition());
      return { status: 'cancelled' };
    };
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();
    assert.equal(h.applied.length, 1);
  });

  it('ADR-061 round 2: a failed run over a result for other ad times keeps it and lets v1 try the new anchors', async () => {
    const stored = new Map<string, DaiTrackAlignmentRecord>();
    const first = makeTrackHarness(listenerCut, stored);
    const service = createDaiTrackService(first.deps);
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();
    const row = { ...stored.get(`${EP_KEY}|${HASH}`)!, trackSha256: '1'.repeat(64) };
    for (const [timelineDigest, fallbacks] of [['2'.repeat(64), [EP_KEY]], [row.timelineDigest, []]] as const) {
      const older = { ...row, timelineDigest };
      const h = makeTrackHarness(listenerCut, new Map([[`${EP_KEY}|${HASH}`, older]]));
      h.state.decodeClockStepMs = 300;
      h.deps.maxDecodeMsPerAudioSec = 18;
      h.deps.minRateSampleSec = 16;
      const again = createDaiTrackService(h.deps);
      again.noteFile(FILE);
      again.noteEdition(makeEdition());
      await again.idle();
      assert.deepEqual(h.applied, [older], 'the older times stay in use');
      assert.deepEqual(h.fallbacks, fallbacks);
      again.forget(EP_KEY);
      again.noteEdition(makeEdition());
      await again.idle();
      assert.deepEqual(h.fallbacks, [...fallbacks, ...fallbacks], 'v1 forgot its anchors too: it gets them again');
    }
  });

  it('Round 2 Astra F18: failed Tier A re-run over a preserved disabled Tier B disk row keeps disk row AND falls back to v1', async () => {
    const stored = new Map<string, DaiTrackAlignmentRecord>();
    const prevTierB: DaiTrackAlignmentRecord = {
      episodeKey: EP_KEY,
      contentHash: HASH,
      trackSha256: '1'.repeat(64),
      timelineDigest: '2'.repeat(64),
      adLibrarySha256: AD_LIB_SHA,
      version: DAI_TRACK_ALIGN_VERSION,
      tier: 'B',
      status: 'aligned',
      coverage: 0.95,
      adSegments: [{ startSec: 100, endSec: 145, confidence: 0.95, source: 'ai' }],
      possibleAdSegments: [],
      showRuns: [],
      attempts: 1,
      updatedAt: 1_700_000_000_000,
    };
    stored.set(`${EP_KEY}|${HASH}`, prevTierB);

    const h = makeTrackHarness(listenerCut, stored);
    h.deps.tierBEnabled = () => false;
    // Force Tier A re-run to fail on slow codec budget.
    h.state.decodeClockStepMs = 300;
    h.deps.maxDecodeMsPerAudioSec = 18;
    h.deps.minRateSampleSec = 16;

    const service = createDaiTrackService(h.deps);
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    await service.idle();

    assert.equal(stored.get(`${EP_KEY}|${HASH}`)?.tier, 'B', 'disabled Tier B disk row preserved');
    assert.equal(h.applied.length, 0, 'disabled Tier B row must NOT be applied');
    assert.deepEqual(h.fallbacks, [EP_KEY], 'must trigger v1 fallback instead of leaving zero alignment');
  });

  it('makes a version 2 result again, and keeps it in use when the new run fails', async () => {
    const old: DaiTrackAlignmentRecord = {
      episodeKey: EP_KEY,
      contentHash: HASH,
      trackSha256: encodedServer.descriptor.sha256,
      timelineDigest: encodedServer.descriptor.timelineDigest,
      adLibrarySha256: '',
      version: 2,
      tier: 'A',
      status: 'aligned',
      coverage: 0.99,
      adSegments: [],
      possibleAdSegments: [{ startSec: 193, endSec: 236, confidence: 0.6, source: 'ai' }],
      showRuns: [],
      attempts: 2,
      updatedAt: 1,
    };
    for (const fails of [false, true]) {
      const stored = new Map([[`${EP_KEY}|${HASH}`, old]]);
      const h = makeTrackHarness(listenerCut, stored);
      if (fails) h.deps.maxDecodedSec = 20;
      const service = createDaiTrackService(h.deps);
      service.noteFile(FILE);
      service.noteEdition(makeEdition());
      await service.idle();
      const kept = stored.get(`${EP_KEY}|${HASH}`)!;
      if (fails) {
        const { failedRerun, ...result } = kept;
        assert.deepEqual(result, { ...old, updatedAt: kept.updatedAt });
        assert.equal(failedRerun?.attempts, 1);
        assert.deepEqual(h.applied, [old]);
      } else {
        assert.equal(kept.version, DAI_TRACK_ALIGN_VERSION);
        assert.equal(kept.attempts, 1);
        assert.deepEqual(h.applied, [kept]);
      }
    }
  });

  it('stops a failing new run over a kept result after a few tries, also across sessions (review: GLM F2)', async () => {
    const rowKey = `${EP_KEY}|${HASH}`;
    for (const sameTimes of [true, false]) {
      const old: DaiTrackAlignmentRecord = {
        episodeKey: EP_KEY,
        contentHash: HASH,
        trackSha256: encodedServer.descriptor.sha256,
        timelineDigest: sameTimes ? encodedServer.descriptor.timelineDigest : '9'.repeat(64),
        adLibrarySha256: '',
        version: 2,
        tier: 'A',
        status: 'aligned',
        coverage: 0.99,
        adSegments: [{ startSec: 193, endSec: 236, confidence: 0.92, source: 'ai' }],
        possibleAdSegments: [],
        showRuns: [],
        attempts: 2,
        updatedAt: 1,
      };
      const stored = new Map([[rowKey, old]]);
      /** One launch of the app and one play; whether it decoded. */
      const session = async (maxDecodedSec?: number) => {
        const h = makeTrackHarness(listenerCut, stored);
        h.deps.maxDecodedSec = maxDecodedSec;
        const service = createDaiTrackService(h.deps);
        service.noteFile(FILE);
        service.noteEdition(makeEdition());
        await service.idle();
        if (maxDecodedSec) {
          assert.deepEqual(h.applied.map((r) => r.adSegments), [old.adSegments]);
          assert.equal(h.fallbacks.length, sameTimes ? 0 : 1);
        }
        return h.decodeCalls > 0;
      };
      const ran: boolean[] = [];
      for (let i = 0; i < DAI_MAX_ATTEMPTS + 2; i += 1) ran.push(await session(20));
      assert.deepEqual(ran, [true, true, true, false, false]);
      const { failedRerun, updatedAt, ...result } = stored.get(rowKey)!;
      const { updatedAt: before, ...kept } = old;
      assert.deepEqual(result, kept);
      assert.ok(updatedAt > before, 'a row in use is not pruned as an old one (review 2: GLM F2)');

      // Failures of another edition, or of an older version, do not count.
      stored.set(rowKey, { ...old, failedRerun: { ...failedRerun!, edition: 'other' } });
      assert.equal(await session(), true);
      assert.equal(stored.get(rowKey)?.version, DAI_TRACK_ALIGN_VERSION);
      assert.equal(stored.get(rowKey)?.failedRerun, undefined);
    }
  });

  it('counts a failed re-run once per play and across sessions when its ad library cannot be had (review 2: Neon F2)', async () => {
    const rowKey = `${EP_KEY}|${HASH}`;
    const adLibrary = { v: 1 as const, bucketId: BUCKET_ID, sha256: AD_LIB_SHA, spots: 1, bytes: 2048 };
    for (const status of ['unavailable', 'invalid', 'deferred'] as const) {
      for (const reason of ['budget', 'timeout'] as const) {
        const stored = new Map<string, DaiTrackAlignmentRecord>([[rowKey, {
          episodeKey: EP_KEY,
          contentHash: HASH,
          trackSha256: encodedServer.descriptor.sha256,
          timelineDigest: encodedServer.descriptor.timelineDigest,
          adLibrarySha256: '',
          version: 2,
          tier: 'A',
          status: 'aligned',
          coverage: 0.99,
          adSegments: [],
          possibleAdSegments: [],
          showRuns: [],
          attempts: 1,
          updatedAt: 1,
        }]]);
        const runs: number[] = [];
        for (let i = 0; i < DAI_MAX_ATTEMPTS + 2; i += 1) {
          const h = makeTrackHarness(listenerCut, stored);
          h.deps.tierBEnabled = () => true;
          h.deps.createTierBVerifier = async () => ({ status });
          if (reason === 'budget') h.deps.maxDecodedSec = 20;
          else h.deps.decode = async () => { throw Object.assign(new Error('slow'), { code: 'ERR_AUDIO_WINDOW_TIMEOUT' }); };
          const release = h.deps.releaseDecoder;
          let ran = 0;
          h.deps.releaseDecoder = () => { ran += 1; release(); };
          const service = createDaiTrackService(h.deps);
          service.noteFile(FILE);
          service.noteEdition(makeEdition({ adLibrary }));
          await service.idle();
          runs.push(ran);
          assert.ok(h.applied.length > 0, 'the kept result is in use');
        }
        assert.deepEqual(runs, [1, 1, 1, 0, 0], `${status} ${reason}`);
        assert.equal(stored.get(rowKey)?.failedRerun?.attempts, DAI_MAX_ATTEMPTS);
      }
    }
  });

  it('never puts a kept result back over the anchor result that replaced it meanwhile (review 2: Carbon F5, GLM F1)', async () => {
    const segment = (startSec: number) => [{ startSec, endSec: startSec + 40, confidence: 0.92, source: 'ai' as const }];
    const key = alignedFileKey(EP_KEY, HASH);
    const old: DaiTrackAlignmentRecord = {
      episodeKey: EP_KEY,
      contentHash: HASH,
      trackSha256: encodedServer.descriptor.sha256,
      timelineDigest: '9'.repeat(64),
      adLibrarySha256: '',
      version: 2,
      tier: 'A',
      status: 'aligned',
      coverage: 0.99,
      adSegments: segment(160),
      possibleAdSegments: [],
      showRuns: [],
      attempts: 1,
      updatedAt: 1,
    };
    const anchors: DaiAlignmentRecord = {
      episodeKey: EP_KEY,
      contentHash: HASH,
      anchorsId: 'a'.repeat(64),
      version: DAI_ALIGN_VERSION,
      status: 'aligned',
      coverage: 0.99,
      adSegments: segment(180),
      possibleAdSegments: [],
      attempts: 1,
      updatedAt: 2,
    };
    for (const when of ['track read', 'decode', 'just before the save'] as const) {
      for (const outcome of ['unavailable', 'deferred', 'budget'] as const) {
        if (outcome !== 'budget' && when !== 'track read') continue;
        const db = nodeNotesDatabase(new DatabaseSync(':memory:'));
        await migrateNotesDatabase(db);
        await upsertDaiTrackAlignmentRow(db, old);
        let maps: AlignedAdTimes = withAlignedRecords(
          { alignedAdSegmentsByFile: {}, alignedPossibleAdSegmentsByFile: {}, divergentFiles: {} },
          await selectAllSettledDaiRows(db)
        );
        assert.equal(maps.alignedAdSegmentsByFile[key][0].startSec, 160);
        let replaced = false;
        /** What the anchor pass does with a result for the current ad times. */
        const replace = async (at: typeof when) => {
          if (at !== when || replaced) return;
          replaced = true;
          assert.equal(await saveOverOtherTrackRow(db, anchors, encodedServer.descriptor.timelineDigest), true);
          maps = withV1InCharge(maps, anchors);
        };
        const h = makeTrackHarness(listenerCut);
        const { decode, loadTrack } = h.deps;
        h.deps.load = (episodeKey, hash) => selectDaiTrackAlignmentRow(db, episodeKey, hash);
        h.deps.save = (record) => upsertDaiTrackAlignmentRow(db, record);
        h.deps.countFailedRerun = async (record, failed) => {
          await replace('just before the save');
          await countFailedRerun(db, record, failed, 3);
        };
        h.deps.apply = (record) => { maps = withAlignedRecords(maps, [record]); };
        h.deps.loadTrack = async (params) => {
          await replace('track read');
          return outcome === 'budget' ? loadTrack(params) : { status: outcome };
        };
        h.deps.decode = async (...args) => {
          await replace('decode');
          return decode(...args);
        };
        h.deps.maxDecodedSec = 20;
        const service = createDaiTrackService(h.deps);
        service.noteFile(FILE);
        service.noteEdition(makeEdition());
        await service.idle();
        const name = `${when}, ${outcome}`;
        assert.equal(replaced, true, name);
        assert.equal(maps.alignedAdSegmentsByFile[key][0].startSec, 180, `${name}: in the maps`);
        assert.equal(await selectDaiTrackAlignmentRow(db, EP_KEY, HASH), null, `${name}: on disk`);
        const relaunched = withAlignedRecords(
          { alignedAdSegmentsByFile: {}, alignedPossibleAdSegmentsByFile: {}, divergentFiles: {} },
          await selectAllSettledDaiRows(db)
        );
        assert.equal(relaunched.alignedAdSegmentsByFile[key][0].startSec, 180, `${name}: after a restart`);
      }
    }
  });

  it('a version 2 result is in use whenever its track cannot be read, and v1 runs only for other times', async () => {
    const old: DaiTrackAlignmentRecord = {
      episodeKey: EP_KEY,
      contentHash: HASH,
      trackSha256: encodedServer.descriptor.sha256,
      timelineDigest: encodedServer.descriptor.timelineDigest,
      adLibrarySha256: '',
      version: 2,
      tier: 'A',
      status: 'divergent',
      coverage: 0.1,
      adSegments: [],
      possibleAdSegments: [],
      showRuns: [],
      attempts: 1,
      updatedAt: 1,
    };
    for (const status of ['deferred', 'retryable', 'unavailable', 'invalid'] as const) {
      for (const sameTimes of [true, false]) {
        const row = sameTimes ? old : { ...old, timelineDigest: '9'.repeat(64) };
        const h = makeTrackHarness(listenerCut, new Map([[`${EP_KEY}|${HASH}`, row]]));
        h.deps.loadTrack = async () => ({ status, ...(status === 'retryable' ? { retryAfterSec: 60 } : {}) });
        const service = createDaiTrackService(h.deps);
        service.noteFile(FILE);
        service.noteEdition(makeEdition());
        await service.idle();
        // Once more: now the session knows the track is gone, or waits for it.
        service.noteFile(FILE);
        await service.idle();
        const name = `${status} ${sameTimes}`;
        assert.deepEqual(h.applied, [row, row], name);
        assert.deepEqual(h.fallbacks, sameTimes ? [] : [EP_KEY, EP_KEY], name);
      }
    }
  });

  it('Final check Carbon F3: ABA edition switch (E1 queued -> E2 runs -> reverts to E1 mid-run) re-queues and applies E1', async () => {
    const epA = computeEpisodeKey({ feedUrl: 'https://feeds.example.com/show.xml', guid: 'ep-blocker-a' });
    const fileA: DaiLocalFile = { episodeKey: epA, episodeId: 'ep-a', fileUri: 'file:///downloads/ep-a.mp3', contentHash: HASH_2 };

    const serverCut2 = buildCut(blocks, [{ adSec: 15 }, { block: 0 }, { block: 1 }], rng(109));
    const encoded2 = makeEncodedTrack(serverCut2, [{ startSec: 0, endSec: 15 }]);
    const h = makeTrackHarness();
    h.hashes[fileA.fileUri] = HASH_2;

    let releaseEpA!: () => void;
    const epABlocked = new Promise<void>((resolve) => {
      releaseEpA = resolve;
    });
    let epAStarted!: () => void;
    const epAWait = new Promise<void>((resolve) => {
      epAStarted = resolve;
    });

    const origLoad = h.deps.loadTrack;
    let serviceRef: ReturnType<typeof createDaiTrackService> | null = null;
    let revertedToE1 = false;

    h.deps.loadTrack = async (params) => {
      if (params.episodeKey === epA) {
        epAStarted();
        await epABlocked;
        return origLoad(params);
      }
      if (params.descriptor.sha256 === encoded2.descriptor.sha256) {
        if (!revertedToE1) {
          revertedToE1 = true;
          // While runJob(EP_KEY) is executing E2, edition reverts back to E1!
          serviceRef?.noteEdition(makeEdition());
        }
        return loadOrFetchDaiTrack({ ...params, fetchImpl: binaryFetchFor(200, encoded2.bytes) });
      }
      return origLoad(params);
    };

    const service = createDaiTrackService(h.deps);
    serviceRef = service;

    // 1. Start episode A so `chain` is busy.
    service.noteFile(fileA);
    service.noteEdition(makeEdition({ episodeKey: epA }));
    await epAWait;

    // 2. Queue EP_KEY with E1, then supersede to E2 BEFORE runJob(EP_KEY) starts!
    service.noteFile(FILE);
    service.noteEdition(makeEdition());
    service.noteEdition(
      makeEdition({
        daiTrack: encoded2.descriptor,
        serverAds: { adSegments: [{ startSec: 0, endSec: 15, confidence: 0.95, source: 'ai' }], possibleAdSegments: [] },
        serverDurationSec: encoded2.durationSec,
      })
    );

    // 3. Unblock episode A; runJob(EP_KEY) executes E2, reverts to E1 mid-run, and must re-queue & apply E1!
    releaseEpA();
    await service.idle();

    const appliedForB = h.applied.filter((r) => r.episodeKey === EP_KEY);
    assert.equal(appliedForB.length, 1, `expected reverted E1 to run and apply, got ${JSON.stringify(appliedForB)}`);
    assert.equal(appliedForB[0].trackSha256, encodedServer.descriptor.sha256);
  });
});

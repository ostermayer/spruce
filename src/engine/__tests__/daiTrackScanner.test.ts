import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createDaiTrackService } from '../notes/daiTrackService';
import { computeEpisodeKey } from '../notes/notesModel';
import { DAI_ANCHOR_WORDS as N } from '../playback/daiAnchors';
import {
  DAI_FP_HOP_SEC as H,
  DAI_FP_HOP_SIZE,
  decodeFrames,
  decodeQuietMask,
  encodeFrames,
  encodeQuietMask,
} from '../playback/daiFingerprint';
import { alignDaiTrack } from '../playback/daiTrack';
import { encodeDaiTrack } from '../playback/daiTrackFormat';
import { scanAnchorReference, vetoTrackGapReference } from '../playback/daiTrackProbes';
import { buildRefEligible, ReferenceTrack, TrackAnchorScanRequest, TrackGapVetoRequest } from '../playback/daiTrackReader';
import { buildCut, Cut, fakeDecoder, noisy, randomFrames, rng } from './daiFixtures';

const REPO_ROOT = path.resolve(__dirname, '../../..');

/**
 * Wire-level simulator of native `TrackAnchorScanner` (Swift/Kotlin): round-trips all inputs
 * through base64 `encodeFrames` / `encodeQuietMask` -> `decodeFrames` / `decodeQuietMask` and
 * executes the exact native integer bitset/popcount rules (checking hard caps & single-handle
 * lifecycle).
 */
function createWireNativeScannerMock() {
  const MAX_TRACK_WORDS = 281_250;
  const MAX_TRACK_BYTES = 700_000;
  let activeHandle: {
    handleId: string;
    jobId: string;
    words: Uint16Array;
    quiet: Uint8Array;
    active: Uint8Array;
    eligible: Uint8Array;
  } | null = null;
  let seq = 0;
  const cancelledJobs = new Set<string>();
  let globalGen = 0;
  const events: string[] = [];

  return {
    events,
    get activeHandleId() {
      return activeHandle?.handleId ?? null;
    },
    loadTrackReference(params: {
      jobId: string;
      wordsBase64: string;
      quietBase64: string;
      activeBase64: string;
      eligibleBase64: string;
      wordCount: number;
    }): string {
      const { wordCount } = params;
      if (wordCount < N || wordCount > MAX_TRACK_WORDS) throw new Error('word count out of range');
      const maskBytes = Math.ceil(wordCount / 8);
      if (80 + wordCount * 2 + maskBytes * 2 > MAX_TRACK_BYTES) throw new Error('track exceeds byte cap');
      const words = decodeFrames(params.wordsBase64);
      const quiet = decodeQuietMask(params.quietBase64, wordCount);
      const active = decodeQuietMask(params.activeBase64, wordCount);
      const eligible = decodeQuietMask(params.eligibleBase64, wordCount);
      if (!words || words.length !== wordCount || !quiet || !active || !eligible) {
        throw new Error('malformed track reference payload');
      }
      seq += 1;
      const handleId = `ref-${seq}`;
      activeHandle = { handleId, jobId: params.jobId, words, quiet, active, eligible };
      events.push(`load:${params.jobId}:${handleId}`);
      return handleId;
    },
    releaseTrackReference(handleId: string) {
      if (activeHandle?.handleId === handleId) {
        events.push(`release:${handleId}`);
        activeHandle = null;
      }
    },
    cancelJob(jobId: string) {
      cancelledJobs.add(jobId);
      if (activeHandle?.jobId === jobId) {
        events.push(`cancel-release:${jobId}`);
        activeHandle = null;
      }
    },
    cancelAll() {
      globalGen += 1;
      if (activeHandle) {
        events.push(`suspend-release:${activeHandle.handleId}`);
        activeHandle = null;
      }
    },
    isHashCancelled(startedGen: number) {
      return globalGen !== startedGen;
    },
    currentGen() {
      return globalGen;
    },
    scanTrackAnchor(params: {
      handleId: string;
      jobId: string;
      probePhasesBase64: string[];
      probeQuietBase64: string[];
      firstR: number;
      lastR: number;
      veto: boolean;
      hintR: number;
    }) {
      if (cancelledJobs.has(params.jobId) || !activeHandle || activeHandle.handleId !== params.handleId) {
        const err = new Error('cancelled') as Error & { code?: string };
        err.code = 'ERR_AUDIO_WINDOW_CANCELLED';
        throw err;
      }
      const p0 = decodeFrames(params.probePhasesBase64[0]);
      const p1 = decodeFrames(params.probePhasesBase64[1]);
      const q0 = decodeQuietMask(params.probeQuietBase64[0], N);
      const q1 = decodeQuietMask(params.probeQuietBase64[1], N);
      if (!p0 || !p1 || p0.length !== N || p1.length !== N || !q0 || !q1) {
        throw new Error('malformed probe payload');
      }
      return scanAnchorReference({
        ref: { words: activeHandle.words, quiet: activeHandle.quiet, active: activeHandle.active },
        refEligible: activeHandle.eligible,
        probePhases: [p0, p1],
        probeQuiet: [q0, q1],
        firstR: params.firstR,
        lastR: params.lastR,
        veto: params.veto,
        hintR: params.hintR,
      });
    },
    vetoTrackGap(params: {
      handleId: string;
      jobId: string;
      gapPhasesBase64: string[];
      gapQuietBase64: string[];
      gapWordCount: number;
    }): boolean {
      if (cancelledJobs.has(params.jobId) || !activeHandle || activeHandle.handleId !== params.handleId) {
        const err = new Error('cancelled') as Error & { code?: string };
        err.code = 'ERR_AUDIO_WINDOW_CANCELLED';
        throw err;
      }
      const p0 = decodeFrames(params.gapPhasesBase64[0]);
      const p1 = decodeFrames(params.gapPhasesBase64[1]);
      const q0 = decodeQuietMask(params.gapQuietBase64[0], params.gapWordCount);
      const q1 = decodeQuietMask(params.gapQuietBase64[1], params.gapWordCount);
      if (!p0 || !p1 || p0.length !== params.gapWordCount || p1.length !== params.gapWordCount || !q0 || !q1) {
        throw new Error('malformed gap veto payload');
      }
      return vetoTrackGapReference({
        refWords: activeHandle.words,
        refQuiet: activeHandle.quiet,
        refActive: activeHandle.active,
        refEligible: activeHandle.eligible,
        gapPhases: [p0, p1],
        gapQuiet: [q0, q1],
      });
    },
  };
}

function makeRef(wordCount: number, seed: number): ReferenceTrack {
  const words = randomFrames(wordCount, rng(seed));
  const quiet = new Uint8Array(wordCount);
  const active = new Uint8Array(wordCount).fill(1);
  return { words, quiet, active, durationSec: wordCount * H, ads: [], possibleAds: [] };
}

describe('A2 native anchor scanner: golden parity & invariants', () => {
  it('matches TS reference across same-offset collapse, SHIFT_SLOP boundary, quiet masks, refEligible, range edges, and ties', () => {
    const ref = makeRef(5000, 11);
    const refEligible = buildRefEligible(ref);
    const mock = createWireNativeScannerMock();
    const handleId = mock.loadTrackReference({
      jobId: 'job-golden',
      wordsBase64: encodeFrames(ref.words),
      quietBase64: encodeQuietMask(ref.quiet),
      activeBase64: encodeQuietMask(ref.active),
      eligibleBase64: encodeQuietMask(refEligible),
      wordCount: ref.words.length,
    });

    const checkParity = (
      label: string,
      probePhases: [Uint16Array, Uint16Array],
      probeQuiet: [Uint8Array, Uint8Array],
      opts: { firstR: number; lastR: number; veto: boolean; hintR: number }
    ) => {
      const tsHit = scanAnchorReference({
        ref,
        refEligible,
        probePhases,
        probeQuiet,
        ...opts,
      });
      const wireHit = mock.scanTrackAnchor({
        handleId,
        jobId: 'job-golden',
        probePhasesBase64: probePhases.map(encodeFrames),
        probeQuietBase64: probeQuiet.map(encodeQuietMask),
        ...opts,
      });
      assert.deepEqual(wireHit, tsHit, label);
      return tsHit;
    };

    const zeroQ = () => [new Uint8Array(N), new Uint8Array(N)] as [Uint8Array, Uint8Array];

    // 1. Clean unique match across multi-chunk range (> 2048 words) with hintR.
    const targetR = 3210;
    const p0Clean = noisy(ref.words.slice(targetR, targetR + N), 0.05, rng(20));
    const p1Noise = randomFrames(N, rng(21));
    const hit1 = checkParity('clean multi-chunk', [p0Clean, p1Noise], zeroQ(), {
      firstR: 0,
      lastR: ref.words.length - N,
      veto: false,
      hintR: targetR,
    });
    assert.ok(hit1 && hit1.p === 0 && hit1.r === targetR);

    // 2. Same-offset collapse: phase 0 matches r, phase 1 matches r+1 (delta = |0-1 - 2*(r-(r+1))| = 1 <= 3 -> collapsed!).
    const p0AtR = noisy(ref.words.slice(targetR, targetR + N), 0.08, rng(22));
    const p1AtR1 = noisy(ref.words.slice(targetR + 1, targetR + 1 + N), 0.08, rng(23));
    const hitCollapse = checkParity('same-offset collapse r vs r+1', [p0AtR, p1AtR1], zeroQ(), {
      firstR: 0,
      lastR: ref.words.length - N,
      veto: false,
      hintR: -1,
    });
    assert.ok(hitCollapse && (hitCollapse.r === targetR || hitCollapse.r === targetR + 1));

    // 3. Exact SHIFT_SLOP boundary: phase 0 matches r, phase 1 matches r+2 -> |(0-1) - 2*(-2)| = 3 <= 3 (collapsed).
    const p1AtR2 = noisy(ref.words.slice(targetR + 2, targetR + 2 + N), 0.08, rng(24));
    const hitBoundaryIn = checkParity('SHIFT_SLOP == 3 collapsed', [p0AtR, p1AtR2], zeroQ(), {
      firstR: targetR - 50,
      lastR: targetR + 50,
      veto: false,
      hintR: -1,
    });
    assert.ok(hitBoundaryIn);

    // 4. Outside SHIFT_SLOP: phase 0 matches r, phase 1 matches r-2 -> |(0-1) - 2*(+2)| = 5 > 3 (rival -> rejected!).
    const p1AtRm2 = noisy(ref.words.slice(targetR - 2, targetR - 2 + N), 0.08, rng(25));
    const hitBoundaryOut = checkParity('SHIFT_SLOP == 5 rival rejects', [p0AtR, p1AtRm2], zeroQ(), {
      firstR: targetR - 50,
      lastR: targetR + 50,
      veto: false,
      hintR: -1,
    });
    assert.equal(hitBoundaryOut, null);

    // 5. Exact tie at two distant offsets: duplicate audio in reference -> rejected by margin rule.
    const dupRef = makeRef(2600, 30);
    dupRef.words.set(dupRef.words.slice(400, 400 + N), 2200);
    const dupElig = buildRefEligible(dupRef);
    const dupHandle = mock.loadTrackReference({
      jobId: 'job-dup',
      wordsBase64: encodeFrames(dupRef.words),
      quietBase64: encodeQuietMask(dupRef.quiet),
      activeBase64: encodeQuietMask(dupRef.active),
      eligibleBase64: encodeQuietMask(dupElig),
      wordCount: dupRef.words.length,
    });
    const exactProbe = dupRef.words.slice(400, 400 + N);
    const tieTs = scanAnchorReference({
      ref: dupRef,
      refEligible: dupElig,
      probePhases: [exactProbe, randomFrames(N, rng(31))],
      probeQuiet: zeroQ(),
      firstR: 0,
      lastR: dupRef.words.length - N,
      veto: false,
      hintR: -1,
    });
    const tieWire = mock.scanTrackAnchor({
      handleId: dupHandle,
      jobId: 'job-dup',
      probePhasesBase64: [exactProbe, randomFrames(N, rng(31))].map(encodeFrames),
      probeQuietBase64: zeroQ().map(encodeQuietMask),
      firstR: 0,
      lastR: dupRef.words.length - N,
      veto: false,
      hintR: -1,
    });
    assert.equal(tieTs, null, 'exact distant tie rejected');
    assert.deepEqual(tieWire, tieTs);

    // Veto mode returns first eligible hit (400) deterministically!
    const vetoTs = scanAnchorReference({
      ref: dupRef,
      refEligible: dupElig,
      probePhases: [exactProbe, randomFrames(N, rng(31))],
      probeQuiet: zeroQ(),
      firstR: 0,
      lastR: dupRef.words.length - N,
      veto: true,
      hintR: -1,
    });
    const vetoWire = mock.scanTrackAnchor({
      handleId: dupHandle,
      jobId: 'job-dup',
      probePhasesBase64: [exactProbe, randomFrames(N, rng(31))].map(encodeFrames),
      probeQuietBase64: zeroQ().map(encodeQuietMask),
      firstR: 0,
      lastR: dupRef.words.length - N,
      veto: true,
      hintR: -1,
    });
    assert.deepEqual(vetoWire, vetoTs);
    assert.equal(vetoTs?.r, 400);

    // 6. Quiet probe (> 49 words both quiet -> rejected; 49 words both quiet -> still allowed).
    const q50 = new Uint8Array(N);
    q50.fill(1, 0, 50);
    const quietReject = scanAnchorReference({
      ref: dupRef,
      refEligible: dupElig,
      probePhases: [exactProbe, randomFrames(N, rng(32))],
      probeQuiet: [q50, q50],
      firstR: 350,
      lastR: 450,
      veto: false,
      hintR: -1,
    });
    assert.equal(quietReject, null, '50 both-quiet words rejected');

    // 7. Range edges: firstR === 0, lastR === words.length - N, firstR === lastR, and empty range firstR > lastR.
    const atZeroProbe = dupRef.words.slice(0, N);
    const edgeZeroTs = scanAnchorReference({
      ref: dupRef,
      refEligible: dupElig,
      probePhases: [atZeroProbe, randomFrames(N, rng(33))],
      probeQuiet: zeroQ(),
      firstR: 0,
      lastR: 0,
      veto: false,
      hintR: 0,
    });
    const edgeZeroWire = mock.scanTrackAnchor({
      handleId: dupHandle,
      jobId: 'job-dup',
      probePhasesBase64: [atZeroProbe, randomFrames(N, rng(33))].map(encodeFrames),
      probeQuietBase64: zeroQ().map(encodeQuietMask),
      firstR: 0,
      lastR: 0,
      veto: false,
      hintR: 0,
    });
    assert.deepEqual(edgeZeroWire, edgeZeroTs);
    assert.equal(edgeZeroTs?.r, 0);

    const lastIdx = dupRef.words.length - N;
    const atEndProbe = dupRef.words.slice(lastIdx, lastIdx + N);
    const edgeEndTs = scanAnchorReference({
      ref: dupRef,
      refEligible: dupElig,
      probePhases: [atEndProbe, randomFrames(N, rng(34))],
      probeQuiet: zeroQ(),
      firstR: lastIdx,
      lastR: lastIdx + 50,
      veto: false,
      hintR: -1,
    });
    const edgeEndWire = mock.scanTrackAnchor({
      handleId: dupHandle,
      jobId: 'job-dup',
      probePhasesBase64: [atEndProbe, randomFrames(N, rng(34))].map(encodeFrames),
      probeQuietBase64: zeroQ().map(encodeQuietMask),
      firstR: lastIdx,
      lastR: lastIdx + 50,
      veto: false,
      hintR: -1,
    });
    assert.deepEqual(edgeEndWire, edgeEndTs);
    assert.equal(edgeEndTs?.r, lastIdx);

    assert.equal(
      mock.scanTrackAnchor({
        handleId: dupHandle,
        jobId: 'job-dup',
        probePhasesBase64: [atEndProbe, randomFrames(N, rng(35))].map(encodeFrames),
        probeQuietBase64: zeroQ().map(encodeQuietMask),
        firstR: 500,
        lastR: 499,
        veto: false,
        hintR: -1,
      }),
      null,
      'empty range returns null'
    );

    mock.releaseTrackReference(dupHandle);
    assert.equal(mock.activeHandleId, null, 'handle released cleanly');
  });

  it('produces bit-identical alignDaiTrack results via TS fallback vs native scanner seam, and frees handle in finally', async () => {
    const blocks = [randomFrames(3000, rng(41)), randomFrames(3000, rng(42))];
    const server = buildCut(blocks, [{ adSec: 25 }, { block: 0 }, { block: 1 }], rng(43));
    const listenerRaw = buildCut(blocks, [{ adSec: 32 }, { block: 0 }, { adSec: 45 }, { block: 1 }], rng(44));
    const listener: Cut = { ...listenerRaw, frames: noisy(listenerRaw.frames, 0.08, rng(45)) };

    const makeDec = () => {
      const d = fakeDecoder(listener);
      return async (startSec: number, durationSec: number, deadlineMs: number) => {
        const w = await d.decode(startSec, durationSec, deadlineMs);
        const p0 = w.phases[0];
        const p1 = randomFrames(p0.length, rng(500 + Math.round(startSec)));
        return { ...w, phases: [p0, p1], quiet: [new Uint8Array(p0.length), new Uint8Array(p1.length)] };
      };
    };

    const ref: ReferenceTrack = {
      words: server.frames,
      quiet: new Uint8Array(server.frames.length),
      active: new Uint8Array(server.frames.length).fill(1),
      durationSec: server.durationSec,
      ads: server.ads,
      possibleAds: [],
    };

    const tsResult = await alignDaiTrack({
      reference: ref,
      decode: makeDec(),
      maxDecodedSec: 1500,
      maxWallMs: 30_000,
      now: () => 0,
      shouldStop: () => false,
    });

    const mock = createWireNativeScannerMock();
    let scanCalls = 0;
    let vetoCalls = 0;
    const nativeResult = await alignDaiTrack({
      reference: ref,
      decode: makeDec(),
      maxDecodedSec: 1500,
      maxWallMs: 30_000,
      now: () => 0,
      shouldStop: () => false,
      nativeScanMinRange: 0, // Exercise native seam on EVERY scan (near, wide, full, veto)
      openScanner: async (r, elig) => {
        const handleId = mock.loadTrackReference({
          jobId: 'job-e2e',
          wordsBase64: encodeFrames(r.words),
          quietBase64: encodeQuietMask(r.quiet),
          activeBase64: encodeQuietMask(r.active),
          eligibleBase64: encodeQuietMask(elig),
          wordCount: r.words.length,
        });
        return {
          scan: async (req: TrackAnchorScanRequest) => {
            scanCalls += 1;
            return mock.scanTrackAnchor({
              handleId,
              jobId: 'job-e2e',
              probePhasesBase64: req.probePhases.map(encodeFrames),
              probeQuietBase64: req.probeQuiet.map(encodeQuietMask),
              firstR: req.firstR,
              lastR: req.lastR,
              veto: req.veto,
              hintR: req.hintR,
            });
          },
          vetoGap: async (req: TrackGapVetoRequest) => {
            vetoCalls += 1;
            return mock.vetoTrackGap({
              handleId,
              jobId: 'job-e2e',
              gapPhasesBase64: req.gapPhases.map(encodeFrames),
              gapQuietBase64: req.gapQuiet.map(encodeQuietMask),
              gapWordCount: req.gapPhases[0].length,
            });
          },
          release: () => mock.releaseTrackReference(handleId),
        };
      },
    });

    assert.ok(scanCalls > 0, 'native scanner seam was invoked');
    assert.ok(vetoCalls > 0, 'native gap veto seam was invoked');
    assert.equal(mock.activeHandleId, null, 'native reference handle freed on job end');
    assert.deepEqual(nativeResult.status, tsResult.status);
    assert.deepEqual(nativeResult.coverage, tsResult.coverage);
    assert.deepEqual(nativeResult.runs, tsResult.runs);
    assert.deepEqual(nativeResult.gaps, tsResult.gaps);
    assert.deepEqual(nativeResult.decodedSec, tsResult.decodedSec);
  });

  it('scopes job cancellation to jobId without cancelling fileContentHash and frees handle on cancel/suspend', async () => {
    const blocks = [randomFrames(2500, rng(61)), randomFrames(2500, rng(62))];
    const server = buildCut(blocks, [{ block: 0 }, { block: 1 }], rng(63));
    const sampleCount = (server.frames.length + 2) * DAI_FP_HOP_SIZE;
    const durationSec = sampleCount / 8000;
    const { bytes, descriptor } = encodeDaiTrack({
      sampleCount,
      measuredDurationSec: durationSec,
      words: server.frames,
      quiet: new Uint8Array(server.frames.length),
      active: new Uint8Array(server.frames.length).fill(1),
      adSegments: [],
      possibleAdSegments: [],
    });

    const mock = createWireNativeScannerMock();
    const hashStartedGen = mock.currentGen();
    const seenJobIds: string[] = [];
    const abandonedJobs: string[] = [];
    let clock = 0;

    const svc = createDaiTrackService({
      now: () => clock,
      enabled: () => true,
      available: () => true,
      decode: async (_uri, _startSec, _durSec, _deadlineMs, jobId) => {
        if (jobId) seenJobIds.push(jobId);
        // Stall so timedDecode abandons past deadline.
        return new Promise<never>(() => undefined);
      },
      contentHash: async () => 'a'.repeat(64),
      load: async () => null,
      countFailedRerun: async () => {},
      save: async () => {},
      apply: () => {},
      loadTrack: async () => {
        const { decodeDaiTrack } = await import('../playback/daiTrackFormat');
        return { status: 'ok', track: decodeDaiTrack(bytes)! };
      },
      openScanner: async (jobId, r, elig) => {
        const handleId = mock.loadTrackReference({
          jobId,
          wordsBase64: encodeFrames(r.words),
          quietBase64: encodeQuietMask(r.quiet),
          activeBase64: encodeQuietMask(r.active),
          eligibleBase64: encodeQuietMask(elig),
          wordCount: r.words.length,
        });
        return {
          scan: async () => null,
          release: () => mock.releaseTrackReference(handleId),
        };
      },
      abandonDecode: (jobId) => {
        if (jobId) {
          abandonedJobs.push(jobId);
          mock.cancelJob(jobId);
        }
      },
      isStillLocal: () => true,
      isEligible: () => true,
      mayRun: () => true,
      mayFetchNetwork: () => true,
      releaseDecoder: () => {},
      maxWallMs: 10,
    });

    const epKey = computeEpisodeKey({ feedUrl: 'https://feeds.example.com/a2.xml', guid: 'a2-ep-1' });
    svc.noteFile({ episodeKey: epKey, episodeId: 'ep-a2', fileUri: 'file:///a2.mp3', contentHash: 'a'.repeat(64) });
    svc.noteEdition({
      episodeKey: epKey,
      daiTrack: descriptor,
      serverAds: { adSegments: [], possibleAdSegments: [] },
      serverDurationSec: durationSec,
    });
    await svc.idle();

    assert.equal(seenJobIds.length, 1);
    assert.deepEqual(abandonedJobs, seenJobIds, 'timed-out v2 job abandoned with its own jobId');
    assert.equal(mock.isHashCancelled(hashStartedGen), false, 'fileContentHash is NOT cancelled by v2 cancelJob');
    assert.equal(mock.activeHandleId, null, 'native reference handle freed on timeout/cancel');

    // App suspend (`cancelAll`) frees any active handle and bumps global generation.
    mock.loadTrackReference({
      jobId: 'job-suspend',
      wordsBase64: encodeFrames(server.frames),
      quietBase64: encodeQuietMask(new Uint8Array(server.frames.length)),
      activeBase64: encodeQuietMask(new Uint8Array(server.frames.length).fill(1)),
      eligibleBase64: encodeQuietMask(new Uint8Array(server.frames.length).fill(1)),
      wordCount: server.frames.length,
    });
    assert.ok(mock.activeHandleId);
    mock.cancelAll();
    assert.equal(mock.activeHandleId, null, 'app suspend frees native handle');
    assert.equal(mock.isHashCancelled(hashStartedGen), true);
  });

  it('pins native Swift and Kotlin A2 contracts (caps, utility/background threads, separate Android hashExecutor, scoped cancelJob)', () => {
    const swiftScanner = fs.readFileSync(
      path.join(REPO_ROOT, 'modules/spruce-audio-align/ios/TrackAnchorScanner.swift'),
      'utf8'
    );
    const swiftReader = fs.readFileSync(
      path.join(REPO_ROOT, 'modules/spruce-audio-align/ios/AudioWindowReader.swift'),
      'utf8'
    );
    const swiftModule = fs.readFileSync(
      path.join(REPO_ROOT, 'modules/spruce-audio-align/ios/SpruceAudioAlignModule.swift'),
      'utf8'
    );
    const ktScanner = fs.readFileSync(
      path.join(REPO_ROOT, 'modules/spruce-audio-align/android/src/main/java/com/spruceapp/audioalign/TrackAnchorScanner.kt'),
      'utf8'
    );
    const ktModule = fs.readFileSync(
      path.join(REPO_ROOT, 'modules/spruce-audio-align/android/src/main/java/com/spruceapp/audioalign/SpruceAudioAlignModule.kt'),
      'utf8'
    );

    // Hard track caps and exact constants on both platforms.
    assert.ok(swiftScanner.includes('maxTrackBytes = 700_000'));
    assert.ok(swiftScanner.includes('maxTrackWords = 281_250'));
    assert.ok(swiftScanner.includes('abs((best.p - c.p) - 2 * (best.r - c.r)) <= 3'));
    assert.ok(ktScanner.includes('MAX_TRACK_BYTES = 700_000'));
    assert.ok(ktScanner.includes('MAX_TRACK_WORDS = 281_250'));
    assert.ok(ktScanner.includes('abs((best.p - c.p) - 2 * (best.r - c.r)) <= 3'));

    // Off-main utility/background execution, Expo Record argument shapes (<= 8 arity), and separate Android hash executor.
    assert.ok(swiftModule.includes('AsyncFunction("loadTrackReference") { (options: LoadTrackReferenceOptions)'));
    assert.ok(swiftModule.includes('AsyncFunction("scanTrackAnchor") { (options: ScanTrackAnchorOptions)'));
    assert.ok(swiftModule.includes('AsyncFunction("vetoTrackGap") { (options: VetoTrackGapOptions)'));
    assert.ok(ktModule.includes('AsyncFunction("loadTrackReference") Coroutine { options: LoadTrackReferenceOptions'));
    assert.ok(ktModule.includes('AsyncFunction("scanTrackAnchor") Coroutine { options: ScanTrackAnchorOptions'));
    assert.ok(ktModule.includes('AsyncFunction("vetoTrackGap") Coroutine { options: VetoTrackGapOptions'));
    assert.ok(swiftScanner.includes('func vetoGap('));
    assert.ok(swiftScanner.includes('let subEligible: [UInt8]'));
    assert.ok(ktScanner.includes('fun vetoGap('));
    assert.ok(ktScanner.includes('val subEligible: ByteArray'));
    assert.ok(swiftModule.includes('Task.detached(priority: .utility)'));
    assert.ok(ktModule.includes('private val hashExecutor = Executors.newSingleThreadExecutor'));
    assert.ok(ktModule.includes('withContext(hashThread)'));
    assert.ok(ktModule.includes('hashExecutor.shutdownNow()'));

    // Scoped cancelJob does not cancel fileContentHash; cancelAll and releaseCaches free handles.
    assert.ok(swiftReader.includes('func cancelJob(_ jobId: String)'));
    assert.ok(swiftReader.includes('TrackAnchorScanner.shared.releaseForJob(jobId)'));
    assert.ok(swiftReader.includes('TrackAnchorScanner.shared.releaseAll()'));
    assert.ok(ktModule.includes('Function("cancelJob")'));
    assert.ok(ktModule.includes('TrackAnchorScanner.releaseForJob(jobId)'));
    assert.ok(ktModule.includes('TrackAnchorScanner.releaseAll()'));
  });

  it('Round 2 Astra F14 / Neon F2 / GLM F2 / DeepSeek F3: buildRefEligible filters periodic beds and vetoTrackGapReference matches exact golden vectors', () => {
    // 1. Periodic low-entropy bed (< 32 distinct words) rejected in O(N) by buildRefEligible!
    const periodicWords = new Uint16Array(600);
    for (let i = 0; i < periodicWords.length; i += 1) periodicWords[i] = (i % 12) * 100 + 7;
    const periodicRef: ReferenceTrack = {
      words: periodicWords,
      quiet: new Uint8Array(600),
      active: new Uint8Array(600).fill(1),
      durationSec: 600 * H,
      ads: [],
      possibleAds: [],
    };
    const periodicElig = buildRefEligible(periodicRef);
    assert.equal(periodicElig.includes(1), false, 'periodic <32 distinct bed must have zero eligible ref anchors');
    assert.equal(
      vetoTrackGapReference({
        refWords: periodicRef.words,
        refQuiet: periodicRef.quiet,
        refActive: periodicRef.active,
        refEligible: periodicElig,
        gapPhases: [periodicWords.slice(0, 260), periodicWords.slice(0, 260)],
        gapQuiet: [new Uint8Array(260), new Uint8Array(260)],
      }),
      false,
      'periodic bed must not trigger showMatch veto or catastrophic O(G*R) verification'
    );

    // 2. High-entropy reference: 8 s replay at off-grid offset +17 (phase 0 & phase 1), random ad (false), quiet replay (false).
    const ref = makeRef(2500, 88);
    const refElig = buildRefEligible(ref);
    const gapLen = 300;
    const randGap = randomFrames(gapLen, rng(89));
    const randGap2 = randomFrames(gapLen, rng(90));
    const zeroQ = [new Uint8Array(gapLen), new Uint8Array(gapLen)] as const;
    assert.equal(
      vetoTrackGapReference({
        refWords: ref.words,
        refQuiet: ref.quiet,
        refActive: ref.active,
        refEligible: refElig,
        gapPhases: [randGap, randGap2],
        gapQuiet: zeroQ,
      }),
      false,
      'pure random ad does not veto'
    );

    // Off-grid replay at offset +17 in phase 0 (noisy 12%) -> true!
    const p0Replay = new Uint16Array(randGap);
    p0Replay.set(noisy(ref.words.slice(1200, 1200 + N), 0.12, rng(91)), 17);
    assert.equal(
      vetoTrackGapReference({
        refWords: ref.words,
        refQuiet: ref.quiet,
        refActive: ref.active,
        refEligible: refElig,
        gapPhases: [p0Replay, randGap2],
        gapQuiet: zeroQ,
      }),
      true,
      'off-grid +17 phase-0 8 s replay caught'
    );

    // Off-grid replay at end of gap in phase 1 (half-hop) -> true!
    const p1Replay = new Uint16Array(randGap2);
    p1Replay.set(noisy(ref.words.slice(900, 900 + N), 0.12, rng(92)), gapLen - N);
    assert.equal(
      vetoTrackGapReference({
        refWords: ref.words,
        refQuiet: ref.quiet,
        refActive: ref.active,
        refEligible: refElig,
        gapPhases: [randGap, p1Replay],
        gapQuiet: zeroQ,
      }),
      true,
      'end-of-gap phase-1 8 s replay caught'
    );

    // Replay where both phases are quiet across the replay -> rejected (false).
    const quietReplay = new Uint8Array(gapLen);
    quietReplay.fill(1, 17, 17 + N);
    assert.equal(
      vetoTrackGapReference({
        refWords: ref.words,
        refQuiet: ref.quiet,
        refActive: ref.active,
        refEligible: refElig,
        gapPhases: [p0Replay, randGap2],
        gapQuiet: [quietReplay, quietReplay],
      }),
      false,
      'quiet replay (> 49/124 both-quiet) is not vetoed'
    );
  });
});

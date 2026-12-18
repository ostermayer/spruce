/**
 * Serial low-priority v2 full-track DAI alignment worker (Revision 2 / ADR-051).
 *
 * Pure over injected dependencies (storage, decoder, binary track fetch/cache, clock, policy
 * checks, optional shared native lock) so Node tests run every path deterministically.
 *
 * Key guarantees:
 *  - Never overwrites a working v1 `dai_alignments` row: v2 writes exclusively to
 *    `dai_track_alignments`, and failed runs never publish partial verdicts.
 *  - Re-checks Smart Skip enabled, public feed, local file, app state, and network/Wi-Fi policy
 *    before EVERY binary fetch and before decoding.
 *  - Deletes the cached binary track after a durable v2 save (or terminal invalidation).
 *  - Monitors native decode speed and aborts early on slow codecs (e.g. Android AAC) so the
 *    caller can fall back cleanly to v1 anchors.
 *  - Re-checks if a newer edition arrived while a job was actively running.
 */

import { alignDaiTrack, InsertionEvidenceInput, TrackResult } from '../playback/daiTrack';
import {
  canonicalTimelineDigest,
  DaiAdLibraryDescriptor,
  DaiTrackDescriptor,
  DecodedDaiTrack,
} from '../playback/daiTrackFormat';
import { ReferenceTrack, Span, TrackAnchorScanner } from '../playback/daiTrackReader';
import { DaiAlignStop, DaiFailReason, DecodedWindow } from '../playback/daiSearch';
import { DAI_MAX_ATTEMPTS, DaiLocalFile } from './daiAlignService';
import {
  DAI_TRACK_ALIGN_VERSION,
  DaiShowRunSpan,
  DaiTrackAlignmentRecord,
  DaiTrackTier,
} from './daiAlignmentRows';
import { DaiTrackFetchOutcome } from './daiTrackClient';
import { NoteAdSegment } from './notesModel';

/** Server ad timeline & full-track descriptor for one episode edition. */
export interface DaiTrackEdition {
  episodeKey: string;
  daiTrack: DaiTrackDescriptor;
  adLibrary?: DaiAdLibraryDescriptor;
  serverAds: {
    adSegments: NoteAdSegment[];
    possibleAdSegments: NoteAdSegment[];
  };
  serverDurationSec: number;
}

export type DaiTrackLoadResult =
  | { status: 'ok'; track: DecodedDaiTrack }
  | { status: 'unavailable' | 'retryable' | 'invalid' | 'cancelled' | 'deferred' };

export interface DaiTrackServiceDeps {
  now(): number;
  /** Feature off-switch for Tier A v2 full-track alignment. */
  enabled(): boolean;
  /** Feature off-switch for Tier B ad-library verification (default false until gate passes). */
  tierBEnabled?(): boolean;
  /** The native decoder is available in this build. */
  available(): boolean;
  decode(
    fileUri: string,
    startSec: number,
    durationSec: number,
    deadlineMs: number,
    jobId?: string
  ): Promise<DecodedWindow>;
  contentHash(fileUri: string): Promise<string | null>;
  load(episodeKey: string, contentHash: string): Promise<DaiTrackAlignmentRecord | null>;
  save(record: DaiTrackAlignmentRecord): Promise<void>;
  apply(record: DaiTrackAlignmentRecord): void;
  /** Loads (from cache or network) and verifies the `dai-track-v1` binary payload. */
  loadTrack(params: {
    episodeKey: string;
    descriptor: DaiTrackDescriptor;
    expectedTimelineDigest: string;
    mayFetchNetwork: () => boolean;
    shouldStop: () => boolean;
  }): Promise<DaiTrackLoadResult | DaiTrackFetchOutcome>;
  /** Deletes any cached binary track after durable v2 persistence or terminal failure. */
  deleteCachedTrack?(episodeKey: string, sha256: string): Promise<void>;
  /** Optional Tier B verifier seam; invoked only when `tierBEnabled()` is true and `adLibrary` exists. */
  createTierBVerifier?(params: {
    episodeKey: string;
    adLibrary: DaiAdLibraryDescriptor;
    mayFetchNetwork: () => boolean;
    shouldStop: () => boolean;
  }): Promise<{
    adLibrarySha256: string;
    verify: (input: InsertionEvidenceInput) => Promise<Span[]>;
  } | null>;
  /** File is still the episode's downloaded file. */
  isStillLocal(file: DaiLocalFile): boolean;
  /** Smart Skip is still enabled and the episode's feed is still public (not private/imported). */
  isEligible(file: DaiLocalFile): boolean;
  /** App may run background alignment now (foreground or playing in background). */
  mayRun(): boolean;
  /** Network policy permits fetching a binary track now (online + respects Wi-Fi preference). */
  mayFetchNetwork(file: DaiLocalFile): boolean;
  /** Frees native decoder caches after a job finishes. */
  releaseDecoder(): void;
  /** Cancels in-flight native work for one job without disturbing `fileContentHash` or other jobs. */
  abandonDecode?(jobId?: string): void;
  /** Optional native Hamming anchor scanner opened once per job and freed in `finally`. */
  openScanner?(jobId: string, ref: ReferenceTrack, refEligible: Uint8Array): Promise<TrackAnchorScanner | null>;
  /** Optional exclusive execution wrapper shared with v1 so native decodes never overlap. */
  runExclusive?<T>(fn: () => Promise<T>): Promise<T>;
  /** Called when v2 cannot align (disabled, unavailable, deferred, or failed) so v1 may cover the file. */
  onFallbackToV1?(episodeKey: string): void;
  /** Cooperative turn yield between probe/edge batches. */
  yieldTurn?(): Promise<void>;
  /** Maximum decoded listener audio seconds per run (default 3000 s). */
  maxDecodedSec?: number;
  /** Maximum wall-clock ms per run (default 120,000 ms). */
  maxWallMs?: number;
  /**
   * Optional slow-codec early abort threshold (ms of decode wall time per decoded audio second).
   * Once at least `minRateSampleSec` audio seconds have been decoded, exceeding this rate aborts
   * v2 with `reason: 'budget'` so slow Android AAC files fall back cleanly to v1.
   */
  maxDecodeMsPerAudioSec?: number;
  minRateSampleSec?: number;
}

export interface DaiTrackService {
  noteFile(file: DaiLocalFile): void;
  noteEdition(edition: DaiTrackEdition): void;
  idle(): Promise<void>;
}

const DEFAULT_MAX_DECODED_SEC = 3000;
const DEFAULT_MAX_WALL_MS = 120_000;
const DEFAULT_MIN_RATE_SAMPLE_SEC = 32;
const MAX_REMEMBERED = 64;
const AUTO_CONFIDENCE = 0.92;
const BUTTON_CONFIDENCE = 0.6;
const TENTHS = 10;

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value as string);
}

function roundTenth(sec: number): number {
  return Math.round(sec * TENTHS) / TENTHS;
}

function editionIdentity(edition: DaiTrackEdition, expectedAdLibSha: string): string {
  return `${edition.daiTrack.sha256}|${edition.daiTrack.timelineDigest}|${expectedAdLibSha}`;
}

/** Whether a stored v2 row already settles this file for the current track, timeline, and Tier B library. */
export function isTrackSettled(
  record: DaiTrackAlignmentRecord,
  edition: DaiTrackEdition,
  expectedAdLibrarySha256 = ''
): boolean {
  if (record.version !== DAI_TRACK_ALIGN_VERSION) return false;
  if (record.trackSha256 !== edition.daiTrack.sha256) return false;
  if (record.timelineDigest !== edition.daiTrack.timelineDigest) return false;
  if (record.adLibrarySha256 !== expectedAdLibrarySha256) return false;
  return !(record.status === 'failed' && record.reason === 'timeout' && record.attempts < DAI_MAX_ATTEMPTS);
}

function extractShowRuns(result: TrackResult): DaiShowRunSpan[] {
  if (result.status !== 'aligned') return [];
  const runs: DaiShowRunSpan[] = [];
  for (const r of result.runs) {
    const startSec = roundTenth(r.start.latestSec);
    const endSec = roundTenth(r.end.earliestSec);
    if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
      runs.push({ startSec, endSec });
    }
  }
  return runs;
}

function extractAdSegments(result: TrackResult): {
  adSegments: NoteAdSegment[];
  possibleAdSegments: NoteAdSegment[];
} {
  if (result.status !== 'aligned') return { adSegments: [], possibleAdSegments: [] };
  const adSegments: NoteAdSegment[] = [];
  const possibleAdSegments: NoteAdSegment[] = [];
  for (const gap of result.gaps) {
    if (gap.action === 'auto') {
      adSegments.push({
        startSec: gap.startSec,
        endSec: gap.endSec,
        confidence: AUTO_CONFIDENCE,
        source: 'ai',
        ...(gap.sponsor ? { sponsor: gap.sponsor } : {}),
      });
    } else if (gap.action === 'button') {
      possibleAdSegments.push({
        startSec: gap.startSec,
        endSec: gap.endSec,
        confidence: BUTTON_CONFIDENCE,
        source: 'ai',
      });
    }
  }
  return { adSegments, possibleAdSegments };
}

function recordOf(params: {
  file: DaiLocalFile;
  edition: DaiTrackEdition;
  adLibrarySha256: string;
  tier: DaiTrackTier;
  result: TrackResult;
  previous: DaiTrackAlignmentRecord | null;
  now: number;
}): DaiTrackAlignmentRecord {
  const { file, edition, adLibrarySha256, tier, result, previous, now } = params;
  const sameInputs =
    previous !== null &&
    previous.trackSha256 === edition.daiTrack.sha256 &&
    previous.timelineDigest === edition.daiTrack.timelineDigest &&
    previous.adLibrarySha256 === adLibrarySha256;
  const attempts = (sameInputs ? previous.attempts : 0) + 1;
  const { adSegments, possibleAdSegments } = extractAdSegments(result);
  return {
    episodeKey: file.episodeKey,
    contentHash: file.contentHash,
    trackSha256: edition.daiTrack.sha256,
    timelineDigest: edition.daiTrack.timelineDigest,
    adLibrarySha256,
    version: DAI_TRACK_ALIGN_VERSION,
    tier,
    status: result.status,
    ...(result.status === 'failed' && result.reason ? { reason: result.reason } : {}),
    coverage: result.status === 'failed' ? 0 : result.coverage,
    adSegments,
    possibleAdSegments,
    showRuns: extractShowRuns(result),
    attempts,
    updatedAt: now,
  };
}

export function createDaiTrackService(deps: DaiTrackServiceDeps): DaiTrackService {
  const files = new Map<string, DaiLocalFile>();
  const editions = new Map<string, DaiTrackEdition>();
  /** `episodeKey|contentHash|trackSha|timelineDigest|adLibSha` settled this session. */
  const settled = new Set<string>();
  /** Tracks terminally unavailable (`404`/`410`/`503`) or invalid this session: never re-fetched. */
  const unavailableTracks = new Set<string>();
  const queued = new Set<string>();
  let chain: Promise<void> = Promise.resolve();
  let jobSeq = 0;

  const expectedAdLibShaFor = (edition: DaiTrackEdition): string =>
    deps.tierBEnabled?.() && edition.adLibrary ? edition.adLibrary.sha256 : '';

  const exclusive = <T>(fn: () => Promise<T>): Promise<T> =>
    deps.runExclusive ? deps.runExclusive(fn) : fn();

  const runJob = async (episodeKey: string): Promise<void> => {
    const file = files.get(episodeKey);
    const edition = editions.get(episodeKey);
    if (!file || !edition) return;
    if (!deps.enabled() || !deps.available()) {
      deps.onFallbackToV1?.(episodeKey);
      return;
    }

    const expectedAdLibSha = expectedAdLibShaFor(edition);
    const idKey = `${episodeKey}|${file.contentHash}|${editionIdentity(edition, expectedAdLibSha)}`;
    if (settled.has(idKey)) return;

    const stored = await deps.load(episodeKey, file.contentHash).catch(() => null);
    if (stored && isTrackSettled(stored, edition, expectedAdLibSha)) {
      settled.add(idKey);
      if (stored.status !== 'failed') deps.apply(stored);
      else deps.onFallbackToV1?.(episodeKey);
      return;
    }

    const trackKey = `${episodeKey}|${edition.daiTrack.sha256}`;
    if (unavailableTracks.has(trackKey)) {
      deps.onFallbackToV1?.(episodeKey);
      return;
    }

    const mayGoOn = () => deps.mayRun() && deps.isStillLocal(file) && deps.isEligible(file);
    if (!mayGoOn()) return;

    // Verify the lookup descriptor's timelineDigest matches the edition's actual server timeline.
    const expectedTimelineDigest = canonicalTimelineDigest({
      measuredDurationSec: edition.serverDurationSec,
      adSegments: edition.serverAds.adSegments,
      possibleAdSegments: edition.serverAds.possibleAdSegments,
    });
    if (expectedTimelineDigest !== edition.daiTrack.timelineDigest) {
      unavailableTracks.add(trackKey);
      deps.onFallbackToV1?.(episodeKey);
      return;
    }

    const loaded = await deps.loadTrack({
      episodeKey,
      descriptor: edition.daiTrack,
      expectedTimelineDigest,
      mayFetchNetwork: () => mayGoOn() && deps.mayFetchNetwork(file),
      shouldStop: () => !mayGoOn(),
    });

    if (loaded.status === 'cancelled') return;
    if (loaded.status === 'deferred' || loaded.status === 'retryable') {
      // Network offline / Wi-Fi blocked / transient outage: let v1 cover the file for now,
      // and leave v2 retryable at the next trigger.
      deps.onFallbackToV1?.(episodeKey);
      return;
    }
    if (loaded.status === 'unavailable' || loaded.status === 'invalid') {
      unavailableTracks.add(trackKey);
      await deps.deleteCachedTrack?.(episodeKey, edition.daiTrack.sha256).catch(() => {});
      deps.onFallbackToV1?.(episodeKey);
      return;
    }
    if (loaded.status !== 'ok') return;
    const decodedTrack = loaded.track;

    if (!mayGoOn()) return;

    // Optional Tier B verifier (strictly gated by `tierBEnabled()`).
    let activeTier: DaiTrackTier = 'A';
    let activeAdLibSha = '';
    let verifyInsertionAds: ((input: InsertionEvidenceInput) => Promise<Span[]>) | undefined;
    if (deps.tierBEnabled?.() && edition.adLibrary && deps.createTierBVerifier) {
      const verifier = await deps
        .createTierBVerifier({
          episodeKey,
          adLibrary: edition.adLibrary,
          mayFetchNetwork: () => mayGoOn() && deps.mayFetchNetwork(file),
          shouldStop: () => !mayGoOn(),
        })
        .catch(() => null);
      if (verifier) {
        activeTier = 'B';
        activeAdLibSha = verifier.adLibrarySha256;
        verifyInsertionAds = verifier.verify;
      }
    }

    if (!mayGoOn()) return;

    const maxDecodeRate = deps.maxDecodeMsPerAudioSec ?? 0;
    const minRateSampleSec = deps.minRateSampleSec ?? DEFAULT_MIN_RATE_SAMPLE_SEC;
    const jobId = `dai-v2-${++jobSeq}`;
    let totalDecodeMs = 0;
    let totalDecodeAudioSec = 0;
    let slowCodecAbort = false;

    const result = await exclusive(async () => {
      if (!mayGoOn()) {
        return {
          status: 'failed' as const,
          reason: 'cancelled' as DaiFailReason,
          runs: [],
          gaps: [],
          coverage: 0,
          decodedSec: 0,
          elapsedMs: 0,
        };
      }
      try {
        return await alignDaiTrack({
          reference: {
            words: decodedTrack.words,
            quiet: decodedTrack.quiet,
            active: decodedTrack.active,
            durationSec: edition.serverDurationSec,
            trackDurationSec: decodedTrack.trackDurationSec,
            ads: edition.serverAds.adSegments.map((s) => ({
              startSec: s.startSec,
              endSec: s.endSec,
              ...(s.sponsor ? { sponsor: s.sponsor } : {}),
            })),
            possibleAds: edition.serverAds.possibleAdSegments.map((s) => ({
              startSec: s.startSec,
              endSec: s.endSec,
            })),
          },
          decode: async (startSec, durationSec, deadlineMs) => {
            if (slowCodecAbort) throw new DaiAlignStop('budget');
            const t0 = deps.now();
            const win = await deps.decode(file.fileUri, startSec, durationSec, deadlineMs, jobId);
            const dt = Math.max(0, deps.now() - t0);
            totalDecodeMs += dt;
            totalDecodeAudioSec += Math.max(0, durationSec);
            if (
              maxDecodeRate > 0 &&
              totalDecodeAudioSec >= minRateSampleSec &&
              totalDecodeMs / totalDecodeAudioSec > maxDecodeRate
            ) {
              slowCodecAbort = true;
              throw new DaiAlignStop('budget');
            }
            return win;
          },
          maxDecodedSec: deps.maxDecodedSec ?? DEFAULT_MAX_DECODED_SEC,
          maxWallMs: deps.maxWallMs ?? DEFAULT_MAX_WALL_MS,
          now: deps.now,
          shouldStop: () => !mayGoOn(),
          abandon: () => deps.abandonDecode?.(jobId),
          ...(deps.openScanner
            ? { openScanner: (ref, refEligible) => deps.openScanner!(jobId, ref, refEligible) }
            : {}),
          yieldTurn: deps.yieldTurn,
          ...(verifyInsertionAds ? { verifyInsertionAds } : {}),
        });
      } finally {
        deps.releaseDecoder();
      }
    });

    if (result.status === 'failed' && result.reason === 'cancelled') return;

    const currentHash = await deps.contentHash(file.fileUri).catch(() => null);
    if (currentHash !== file.contentHash || !deps.isStillLocal(file)) return;

    const record = recordOf({
      file,
      edition,
      adLibrarySha256: activeAdLibSha,
      tier: activeTier,
      result,
      previous: stored,
      now: deps.now(),
    });

    let savedOk = false;
    try {
      await deps.save(record);
      savedOk = true;
    } catch {
      savedOk = false;
    }

    if (record.status !== 'failed') {
      deps.apply(record);
    } else {
      deps.onFallbackToV1?.(episodeKey);
    }

    const doneKey = `${episodeKey}|${file.contentHash}|${editionIdentity(edition, activeAdLibSha)}`;
    if (isTrackSettled(record, edition, activeAdLibSha)) {
      settled.add(doneKey);
      // Delete temporary cached track only after durable SQLite persistence succeeds.
      if (savedOk) {
        await deps.deleteCachedTrack?.(episodeKey, edition.daiTrack.sha256).catch(() => {});
      }
    }
  };

  const consider = (episodeKey: string) => {
    const file = files.get(episodeKey);
    const edition = editions.get(episodeKey);
    if (!file || !edition || !deps.available()) return;
    if (!deps.enabled()) {
      deps.onFallbackToV1?.(episodeKey);
      return;
    }
    const idKey = `${episodeKey}|${file.contentHash}|${editionIdentity(edition, expectedAdLibShaFor(edition))}`;
    if (settled.has(idKey)) return;
    const queueKey = `${episodeKey}|${file.contentHash}`;
    if (queued.has(queueKey)) return;
    queued.add(queueKey);
    chain = chain
      .then(() => runJob(episodeKey))
      .catch(() => {})
      .then(() => {
        queued.delete(queueKey);
        // Re-check if a newer edition or replaced file arrived while this job was actively running.
        const latestFile = files.get(episodeKey);
        const latestEdition = editions.get(episodeKey);
        if (latestFile && latestEdition) {
          const latestId = `${episodeKey}|${latestFile.contentHash}|${editionIdentity(
            latestEdition,
            expectedAdLibShaFor(latestEdition)
          )}`;
          if (latestId !== idKey && !settled.has(latestId)) {
            consider(episodeKey);
          }
        }
      });
  };

  return {
    noteFile(file) {
      remember(files, file.episodeKey, file);
      consider(file.episodeKey);
    },
    noteEdition(edition) {
      remember(editions, edition.episodeKey, edition);
      consider(edition.episodeKey);
    },
    idle: async () => {
      let seen: Promise<void> | null = null;
      while (seen !== chain) {
        seen = chain;
        await chain;
      }
    },
  };
}

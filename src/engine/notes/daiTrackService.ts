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

import { runReference } from '../playback/alignedTranscriptClock';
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
  DaiFailedRerun,
  DaiTrackAlignmentRecord,
  DaiTrackTier,
  isUsableTrackVersion,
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
  | { status: 'unavailable' | 'retryable' | 'invalid' | 'cancelled' | 'deferred'; retryAfterSec?: number };

export type TierBVerifierResult =
  | {
      status?: 'ok';
      adLibrarySha256: string;
      verify: (input: InsertionEvidenceInput) => Promise<Span[]>;
    }
  | {
      status: 'unavailable' | 'invalid' | 'deferred' | 'cancelled';
    }
  | {
      status: 'retryable';
      retryAfterSec?: number;
    };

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
  /** Counts a failed newer run on the settled row `record`, if that row is still there. */
  countFailedRerun(record: DaiTrackAlignmentRecord, failed: DaiFailedRerun): Promise<void>;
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
  }): Promise<TierBVerifierResult | null>;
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
  /** Maximum decoded listener audio seconds per run (default `decodeLimitSec`: it grows with the episode). */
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
  /** Drops the episode's edition and what it settled; a run for it keeps nothing. Its file stays known. */
  forget(episodeKey: string): void;
  idle(): Promise<void>;
}

const MIN_DECODE_LIMIT_SEC = 3600;
/** A long episode with other ads in every slot reads under half of itself; the wall limit still holds. */
const DECODE_LIMIT_SHARE = 0.75;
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

/** The most audio one run may decode, for an episode of this length. */
export function decodeLimitSec(episodeSec: number): number {
  return Math.max(MIN_DECODE_LIMIT_SEC, episodeSec * DECODE_LIMIT_SHARE);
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

export function extractShowRuns(result: TrackResult, referenceSec: number): DaiShowRunSpan[] {
  if (result.status !== 'aligned') return [];
  const runs: DaiShowRunSpan[] = [];
  for (const r of result.runs) {
    const startSec = roundTenth(r.start.latestSec);
    const endSec = roundTenth(r.end.earliestSec);
    if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
      const reference = runReference(r, referenceSec);
      runs.push({ startSec, endSec, ...(reference ? { reference } : {}) });
    }
  }
  // Persist vetoed interior show matches as protected intervals so feed sponsor chapters cannot
  // restore a Skip Ad button over a replayed show segment, including after restart (Astra F8).
  for (const g of result.gaps) {
    if (g.withheld !== 'showMatch') continue;
    const startSec = roundTenth(g.startSec);
    const endSec = roundTenth(g.endSec);
    if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
      runs.push({ startSec, endSec });
    }
  }
  runs.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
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
    previous.version === DAI_TRACK_ALIGN_VERSION &&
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
    showRuns: extractShowRuns(result, edition.serverDurationSec),
    attempts,
    updatedAt: now,
  };
}

/** The same track, ad times and library: a final noted at each play is one edition. */
function isSameEdition(a: DaiTrackEdition | undefined, b: DaiTrackEdition): a is DaiTrackEdition {
  if (!a || editionIdentity(a, '') !== editionIdentity(b, '')) return false;
  return (a.adLibrary && adLibKeyFor(a.adLibrary)) === (b.adLibrary && adLibKeyFor(b.adLibrary));
}

function adLibKeyFor(adLibrary: DaiAdLibraryDescriptor): string {
  return `${adLibrary.bucketId}|${adLibrary.sha256}`;
}

export function createDaiTrackService(deps: DaiTrackServiceDeps): DaiTrackService {
  const files = new Map<string, DaiLocalFile>();
  const editions = new Map<string, DaiTrackEdition>();
  /**
   * Currently active/applied edition identity per `${episodeKey}|${contentHash}` (Astra F6):
   * replacing a single current identity instead of an append-only set guarantees returning to an
   * earlier descriptor (e.g. after a Tier B library is withdrawn) re-runs and replaces it.
   */
  const activeIdentityByFile = new Map<string, string>();
  /** Tracks terminally unavailable (`400`/`404`/`405`/`410`/disabled `503`) or invalid this session. */
  const unavailableTracks = new Set<string>();
  /** Per-track cooldown from server `Retry-After` on retryable `503`/`429` responses (Astra F11/GLM F2/DeepSeek F3). */
  const trackRetryAfterMs = new Map<string, number>();
  /** Tier B ad libraries terminally unavailable/invalid this session: fall back to Tier A once without looping (Carbon F3/Neon F8). */
  const unavailableAdLibraries = new Set<string>();
  /** Per-library cooldown from server `Retry-After` on retryable `503`/`429` responses. */
  const adLibraryRetryAfterMs = new Map<string, number>();
  /** This session's failures of editions that must not overwrite an already-settled SQLite v2 row (GLM F1). */
  const failedSessionById = new Map<string, { attempts: number; permanent: boolean }>();
  const queued = new Set<string>();
  let chain: Promise<void> = Promise.resolve();
  let jobSeq = 0;

  const expectedAdLibShaFor = (edition: DaiTrackEdition): string => {
    if (!deps.tierBEnabled?.() || !edition.adLibrary) return '';
    if (unavailableAdLibraries.has(adLibKeyFor(edition.adLibrary))) return '';
    return edition.adLibrary.sha256;
  };

  /**
   * No newer final replaced the edition, and it was not forgotten. By identity: one forgotten and
   * noted again is another, so the run that stopped for the first is followed by one for it.
   */
  const isCurrentEdition = (edition: DaiTrackEdition): boolean => editions.get(edition.episodeKey) === edition;

  const exclusive = <T>(fn: () => Promise<T>): Promise<T> =>
    deps.runExclusive ? deps.runExclusive(fn) : fn();

  const runJob = async (episodeKey: string): Promise<{ edition: DaiTrackEdition; fullKey: string } | null> => {
    const file = files.get(episodeKey);
    const edition = editions.get(episodeKey);
    if (!file || !edition) return null;
    if (!deps.enabled() || !deps.available()) {
      deps.onFallbackToV1?.(episodeKey);
      return null;
    }

    const fileKey = `${episodeKey}|${file.contentHash}`;
    const expectedAdLibSha = expectedAdLibShaFor(edition);
    const targetIdentity = editionIdentity(edition, expectedAdLibSha);
    const tierAIdentity = editionIdentity(edition, '');
    const fullTargetKey = `${fileKey}|${targetIdentity}`;

    await executeRunJob(episodeKey, file, edition, fileKey, expectedAdLibSha, targetIdentity, tierAIdentity, fullTargetKey);
    // As it is now: a library found missing meanwhile was left out of the run, which is no reason for another.
    return { edition, fullKey: `${fileKey}|${editionIdentity(edition, expectedAdLibShaFor(edition))}` };
  };

  const executeRunJob = async (
    episodeKey: string,
    file: DaiLocalFile,
    edition: DaiTrackEdition,
    fileKey: string,
    expectedAdLibSha: string,
    targetIdentity: string,
    tierAIdentity: string,
    fullTargetKey: string
  ): Promise<void> => {

    if (activeIdentityByFile.get(fileKey) === targetIdentity) return;
    if (failedSessionById.get(fullTargetKey)?.permanent) return;

    // Distinguish transient SQLite read errors from missing rows so a read failure can never
    // bypass settled-row preservation (Round 2, Astra F8).
    let stored: DaiTrackAlignmentRecord | null;
    try {
      stored = await deps.load(episodeKey, file.contentHash);
    } catch {
      deps.onFallbackToV1?.(episodeKey);
      return;
    }
    if (!isCurrentEdition(edition)) return;
    if (stored && isTrackSettled(stored, edition, expectedAdLibSha)) {
      activeIdentityByFile.set(fileKey, targetIdentity);
      if (stored.status !== 'failed') deps.apply(stored);
      else deps.onFallbackToV1?.(episodeKey);
      return;
    }

    // Separate durable-row preservation from runtime eligibility: if the preserved row belongs to
    // disabled Tier B, fall back to v1 instead of leaving no active alignment (Round 2, Astra F18).
    const settledPrevious =
      stored !== null &&
      isUsableTrackVersion(stored.version) &&
      (stored.status === 'aligned' || stored.status === 'divergent')
        ? stored
        : null;
    const previousEligible =
      settledPrevious !== null &&
      (Boolean(deps.tierBEnabled?.()) || (settledPrevious.tier !== 'B' && !settledPrevious.adLibrarySha256));
    /** The row as it was read is still the file's: the anchor pass may have replaced it since (ADR-061). */
    const isPreviousStillThere = async (): Promise<boolean> => {
      const row = await deps.load(episodeKey, file.contentHash).catch(() => null);
      return (
        row !== null &&
        settledPrevious !== null &&
        row.status === settledPrevious.status &&
        row.version === settledPrevious.version &&
        row.trackSha256 === settledPrevious.trackSha256 &&
        row.timelineDigest === settledPrevious.timelineDigest &&
        row.adLibrarySha256 === settledPrevious.adLibrarySha256
      );
    };
    /** No new result: the stored one stays in use, and v1 runs when there is none for these ad times (ADR-061). */
    const keepWhatIsThere = async (): Promise<void> => {
      if (settledPrevious !== null && previousEligible && (await isPreviousStillThere())) {
        if (!isCurrentEdition(edition)) return;
        deps.apply(settledPrevious);
        if (settledPrevious.timelineDigest === edition.daiTrack.timelineDigest) return;
      }
      deps.onFallbackToV1?.(episodeKey);
    };

    /** Failed runs over the kept row, with the library a run really used: none when it cannot be had. */
    const failuresWith = (adLibSha: string) => {
      const identity = editionIdentity(edition, adLibSha);
      const key = `${fileKey}|${identity}`;
      const rerunEdition = `v${DAI_TRACK_ALIGN_VERSION}|${identity}`;
      const session = failedSessionById.get(key);
      const stored = settledPrevious?.failedRerun?.edition === rerunEdition ? settledPrevious.failedRerun.attempts : 0;
      const attempts = Math.max(stored, session?.attempts ?? 0);
      return { key, rerunEdition, attempts, stop: Boolean(session?.permanent) || attempts >= DAI_MAX_ATTEMPTS };
    };
    const stoppedByFailures = async (adLibSha: string): Promise<boolean> => {
      const { key, attempts, stop } = failuresWith(adLibSha);
      if (settledPrevious === null || !stop) return false;
      failedSessionById.set(key, { attempts, permanent: true });
      await keepWhatIsThere();
      return true;
    };
    if (await stoppedByFailures(expectedAdLibSha)) return;

    const storedSettlesTierA = Boolean(
      stored && stored.status !== 'failed' && isTrackSettled(stored, edition, '')
    );

    const trackKey = `${episodeKey}|${edition.daiTrack.sha256}`;
    if (unavailableTracks.has(trackKey)) {
      await keepWhatIsThere();
      return;
    }
    const retryUntil = trackRetryAfterMs.get(trackKey) ?? 0;
    if (retryUntil > deps.now()) {
      await keepWhatIsThere();
      return;
    }

    const mayGoOn = () =>
      deps.mayRun() && deps.isStillLocal(file) && deps.isEligible(file) && isCurrentEdition(edition);
    if (!mayGoOn()) return;

    // Verify the lookup descriptor's timelineDigest matches the edition's actual server timeline.
    const expectedTimelineDigest = canonicalTimelineDigest({
      measuredDurationSec: edition.serverDurationSec,
      adSegments: edition.serverAds.adSegments,
      possibleAdSegments: edition.serverAds.possibleAdSegments,
    });
    if (expectedTimelineDigest !== edition.daiTrack.timelineDigest) {
      unavailableTracks.add(trackKey);
      await keepWhatIsThere();
      return;
    }

    // Optional Tier B verifier (strictly gated by `tierBEnabled()`). Resolve before decoding when
    // Tier A is already settled so a deferred/unavailable ad library never causes a redundant
    // full-track download or decode loop (Carbon F3, Neon F8, DeepSeek F5).
    let activeTier: DaiTrackTier = 'A';
    let activeAdLibSha = '';
    let verifyInsertionAds: ((input: InsertionEvidenceInput) => Promise<Span[]>) | undefined;
    let tierBDeferredOrRetryable = false;

    const resolveTierB = async (): Promise<'ok' | 'skip' | 'cancelled'> => {
      if (!expectedAdLibSha || !edition.adLibrary || !deps.createTierBVerifier) return 'skip';
      const libKey = adLibKeyFor(edition.adLibrary);
      const libRetryUntil = adLibraryRetryAfterMs.get(libKey) ?? 0;
      if (libRetryUntil > deps.now()) {
        tierBDeferredOrRetryable = true;
        return 'skip';
      }
      const outcome = await deps
        .createTierBVerifier({
          episodeKey,
          adLibrary: edition.adLibrary,
          mayFetchNetwork: () => mayGoOn() && deps.mayFetchNetwork(file),
          shouldStop: () => !mayGoOn(),
        })
        .catch(() => null);
      if (!outcome) {
        unavailableAdLibraries.add(libKey);
        return 'skip';
      }
      if ('verify' in outcome) {
        activeTier = 'B';
        activeAdLibSha = outcome.adLibrarySha256;
        verifyInsertionAds = outcome.verify;
        return 'ok';
      }
      if (outcome.status === 'cancelled') return 'cancelled';
      if (outcome.status === 'unavailable' || outcome.status === 'invalid') {
        unavailableAdLibraries.add(libKey);
        return 'skip';
      }
      if (outcome.status === 'retryable' && outcome.retryAfterSec && outcome.retryAfterSec > 0) {
        adLibraryRetryAfterMs.set(libKey, deps.now() + outcome.retryAfterSec * 1000);
      }
      tierBDeferredOrRetryable = true;
      return 'skip';
    };

    if (storedSettlesTierA && expectedAdLibSha) {
      const tierBState = await resolveTierB();
      if (tierBState === 'cancelled') return;
      if (!verifyInsertionAds) {
        // Tier A is already settled on disk; apply it without re-downloading or re-decoding.
        await keepWhatIsThere();
        if (!tierBDeferredOrRetryable) {
          activeIdentityByFile.set(fileKey, tierAIdentity);
          await deps.deleteCachedTrack?.(episodeKey, edition.daiTrack.sha256).catch(() => {});
        }
        return;
      }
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
      if (loaded.status === 'retryable' && 'retryAfterSec' in loaded && loaded.retryAfterSec && loaded.retryAfterSec > 0) {
        trackRetryAfterMs.set(trackKey, deps.now() + loaded.retryAfterSec * 1000);
      }
      // Network offline / Wi-Fi blocked / transient outage: keep what is there for now,
      // and leave v2 retryable at the next trigger.
      await keepWhatIsThere();
      return;
    }
    if (loaded.status === 'unavailable' || loaded.status === 'invalid') {
      unavailableTracks.add(trackKey);
      await deps.deleteCachedTrack?.(episodeKey, edition.daiTrack.sha256).catch(() => {});
      await keepWhatIsThere();
      return;
    }
    if (loaded.status !== 'ok') return;
    const decodedTrack = loaded.track;

    if (!mayGoOn()) return;

    if (!storedSettlesTierA && expectedAdLibSha) {
      const tierBState = await resolveTierB();
      if (tierBState === 'cancelled') return;
    }

    if (!mayGoOn()) return;
    if (await stoppedByFailures(activeAdLibSha)) return;

    const maxDecodeRate = deps.maxDecodeMsPerAudioSec ?? 0;
    const minRateSampleSec = deps.minRateSampleSec ?? DEFAULT_MIN_RATE_SAMPLE_SEC;
    const jobId = `dai-v2-${++jobSeq}`;
    let decodeCallCount = 0;
    let steadyDecodeMs = 0;
    let steadyDecodeAudioSec = 0;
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
            const callIndex = decodeCallCount++;
            const t0 = deps.now();
            const win = await deps.decode(file.fileUri, startSec, durationSec, deadlineMs, jobId);
            const dt = Math.max(0, deps.now() - t0);
            // Exclude the first (cold-open) decode call from the steady-state codec rate so
            // Android's one-time full-file Mp3FrameIndex header scan never aborts a fast MP3 (Neon F7).
            if (callIndex > 0) {
              steadyDecodeMs += dt;
              steadyDecodeAudioSec += Math.max(0, durationSec);
              if (
                maxDecodeRate > 0 &&
                steadyDecodeAudioSec >= minRateSampleSec &&
                steadyDecodeMs / steadyDecodeAudioSec > maxDecodeRate
              ) {
                slowCodecAbort = true;
                throw new DaiAlignStop('budget');
              }
            }
            return win;
          },
          maxDecodedSec: deps.maxDecodedSec ?? decodeLimitSec(edition.serverDurationSec),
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

    // Re-check current edition & file identity both before AND after async SQLite persistence so
    // an older in-flight job can never overwrite or activate a stale edition (Round 2, Astra F9).
    const isRunStillCurrent = (): boolean => {
      if (!deps.isStillLocal(file)) return false;
      return files.get(episodeKey)?.contentHash === file.contentHash && isCurrentEdition(edition);
    };

    if (!isRunStillCurrent()) return;

    const record = recordOf({
      file,
      edition,
      adLibrarySha256: activeAdLibSha,
      tier: activeTier,
      result,
      previous: stored,
      now: deps.now(),
    });

    // Never overwrite a previously settled aligned/divergent v2 row in SQLite with a failed re-run
    // for a newer edition (GLM F1). The row keeps its verdict and counts the failures beside it, so
    // the re-runs stop in later sessions too; the session's count holds when that write fails.
    if (record.status === 'failed' && settledPrevious !== null) {
      const { key, rerunEdition, attempts: before } = failuresWith(activeAdLibSha);
      const attempts = before + 1;
      const permanent = record.reason !== 'timeout' || attempts >= DAI_MAX_ATTEMPTS;
      failedSessionById.set(key, { attempts, permanent });
      await deps.countFailedRerun(settledPrevious, { edition: rerunEdition, attempts }).catch(() => {});
      if (isRunStillCurrent()) await keepWhatIsThere();
      return;
    }

    let savedOk = false;
    try {
      await deps.save(record);
      savedOk = true;
    } catch {
      savedOk = false;
    }

    // Re-check after async SQLite write: if a newer edition arrived during save, do NOT activate
    // or memoize this obsolete result (`consider` will run the newer edition immediately; Astra F9).
    if (!isRunStillCurrent()) return;

    if (record.status !== 'failed') {
      deps.apply(record);
    } else {
      deps.onFallbackToV1?.(episodeKey);
    }

    const doneIdentity = editionIdentity(edition, activeAdLibSha);
    if (isTrackSettled(record, edition, activeAdLibSha)) {
      if (!tierBDeferredOrRetryable) {
        activeIdentityByFile.set(fileKey, doneIdentity);
        // Delete temporary cached track only after durable SQLite persistence settles the full
        // requested tier; retain the track when Tier B was transiently deferred so upgrade needs
        // no re-download (Carbon F3).
        if (savedOk) {
          await deps.deleteCachedTrack?.(episodeKey, edition.daiTrack.sha256).catch(() => {});
        }
      } else {
        activeIdentityByFile.set(fileKey, tierAIdentity);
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
    const fileKey = `${episodeKey}|${file.contentHash}`;
    const expectedAdLibSha = expectedAdLibShaFor(edition);
    const targetIdentity = editionIdentity(edition, expectedAdLibSha);
    if (activeIdentityByFile.get(fileKey) === targetIdentity) return;
    if (failedSessionById.get(`${fileKey}|${targetIdentity}`)?.permanent) return;
    // If Tier A is already settled and only a deferred Tier B upgrade remains while network is
    // still blocked or cooling down, avoid queueing a no-op job on every play (DeepSeek F5).
    if (expectedAdLibSha && activeIdentityByFile.get(fileKey) === editionIdentity(edition, '')) {
      const libKey = edition.adLibrary ? adLibKeyFor(edition.adLibrary) : '';
      const libRetryUntil = libKey ? (adLibraryRetryAfterMs.get(libKey) ?? 0) : 0;
      if (!deps.mayFetchNetwork(file) || libRetryUntil > deps.now()) return;
    }
    const queueKey = fileKey;
    if (queued.has(queueKey)) return;
    queued.add(queueKey);
    chain = chain
      .then(() => runJob(episodeKey))
      .catch(() => null)
      .then((executed) => {
        queued.delete(queueKey);
        // Re-check against the identity `runJob` actually executed (handles ABA edition races
        // where E1 -> E2 -> E1 happens while queued/running; final check, Carbon F3), and against
        // the edition itself: one forgotten and noted again did not run yet.
        const latestFile = files.get(episodeKey);
        const latestEdition = editions.get(episodeKey);
        if (latestFile && latestEdition && executed !== null) {
          const latestFileKey = `${episodeKey}|${latestFile.contentHash}`;
          const latestTargetId = editionIdentity(latestEdition, expectedAdLibShaFor(latestEdition));
          const latestFullKey = `${latestFileKey}|${latestTargetId}`;
          if (
            (latestFullKey !== executed.fullKey || latestEdition !== executed.edition) &&
            activeIdentityByFile.get(latestFileKey) !== latestTargetId &&
            !failedSessionById.get(latestFullKey)?.permanent
          ) {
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
      const noted = editions.get(edition.episodeKey);
      remember(editions, edition.episodeKey, isSameEdition(noted, edition) ? noted : edition);
      consider(edition.episodeKey);
    },
    forget(episodeKey) {
      editions.delete(episodeKey);
      // A failure kept here would also keep v1 from the anchors when the edition is noted again.
      for (const settled of [activeIdentityByFile, failedSessionById]) {
        for (const key of [...settled.keys()]) if (key.startsWith(`${episodeKey}|`)) settled.delete(key);
      }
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

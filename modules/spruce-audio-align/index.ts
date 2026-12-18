import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

/**
 * One decoded window of a downloaded file: `dai-fp-v1` descriptors (ADR-049) at each phase. In
 * phase p of P, descriptor k sits at `startSec + (k + p / P) * 0.064` s in the file; each phase is
 * the descriptors' little-endian uint16 base64, the same form as the server's anchors.
 */
export interface FingerprintWindow {
  startSec: number;
  phases: string[];
  /** Per phase, one quiet bit a descriptor (RMS under -70 dBFS), least significant first, base64. */
  quiet?: string[];
  /** The audio track's length as the decoder measured it. */
  fileDurationSec: number;
}

export interface NativeAnchorScanHit {
  p: number;
  r: number;
  errors: number;
}

export interface LoadTrackReferenceParams {
  jobId: string;
  wordsBase64: string;
  quietBase64: string;
  activeBase64: string;
  eligibleBase64: string;
  wordCount: number;
}

export interface ScanTrackAnchorParams {
  handleId: string;
  jobId: string;
  probePhasesBase64: string[];
  probeQuietBase64: string[];
  firstR: number;
  lastR: number;
  veto: boolean;
  hintR: number;
  deadlineMs: number;
}

export interface VetoTrackGapParams {
  handleId: string;
  jobId: string;
  gapPhasesBase64: string[];
  gapQuietBase64: string[];
  gapWordCount: number;
  deadlineMs: number;
}

interface SpruceAudioAlignNativeModule {
  fingerprintWindow(
    fileUri: string,
    startSec: number,
    durationSec: number,
    phases: number,
    deadlineMs: number,
    jobId?: string | null
  ): Promise<unknown>;
  loadTrackReference?(options: LoadTrackReferenceParams): Promise<string>;
  releaseTrackReference?(handleId: string): void;
  scanTrackAnchor?(options: ScanTrackAnchorParams): Promise<unknown>;
  vetoTrackGap?(options: VetoTrackGapParams): Promise<unknown>;
  fileContentHash(fileUri: string): Promise<string>;
  cancelJob?(jobId: string): void;
  cancelAll(): void;
  releaseCaches(): void;
}

const nativeModule =
  Platform.OS === 'ios' || Platform.OS === 'android'
    ? requireOptionalNativeModule<SpruceAudioAlignNativeModule>('SpruceAudioAlign')
    : null;

/** The longest window one call decodes, and the most phases. */
export const MAX_WINDOW_SEC = 300;
export const MAX_PHASES = 4;

/** False in Expo Go, on the web and in tests: alignment then never runs. */
export function isAudioAlignAvailable(): boolean {
  return nativeModule !== null;
}

/** True when this native build includes the A2 native Hamming anchor scanner. */
export function isNativeAnchorScanAvailable(): boolean {
  return (
    nativeModule !== null &&
    typeof nativeModule.loadTrackReference === 'function' &&
    typeof nativeModule.releaseTrackReference === 'function' &&
    typeof nativeModule.scanTrackAnchor === 'function'
  );
}

/** True when this native build includes the native 31-word pigeonhole interior show veto. */
export function isNativeGapVetoAvailable(): boolean {
  return isNativeAnchorScanAvailable() && typeof nativeModule?.vetoTrackGap === 'function';
}

function toWindow(raw: unknown): FingerprintWindow {
  const w = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const { startSec, phases, quiet, fileDurationSec } = w;
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((p) => typeof p === 'string');
  if (typeof startSec !== 'number' || !strings(phases) || (quiet !== undefined && !strings(quiet)) || typeof fileDurationSec !== 'number') {
    throw new Error('The audio decoder returned an unexpected window.');
  }
  return { startSec, phases, ...(quiet !== undefined ? { quiet } : {}), fileDurationSec };
}

function toScanHit(raw: unknown): NativeAnchorScanHit | null {
  if (raw === null || raw === undefined) return null;
  const h = (typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const { p, r, errors } = h;
  if (
    typeof p !== 'number' || !Number.isInteger(p) || p < 0 ||
    typeof r !== 'number' || !Number.isInteger(r) || r < 0 ||
    typeof errors !== 'number' || !Number.isInteger(errors) || errors < 0
  ) {
    throw new Error('The anchor scanner returned an unexpected hit.');
  }
  return { p, r, errors };
}

/**
 * Decodes `durationSec` (at most 300 s) of a downloaded file from `startSec` and fingerprints
 * it at `phases` phases (1 to 4). `fileUri` is a `file://` URI or an absolute path. Optional
 * `jobId` scopes cancellation via `cancelJob(jobId)` without disturbing `fileContentHash`.
 */
export async function fingerprintWindow(
  fileUri: string,
  startSec: number,
  durationSec: number,
  phases: number,
  deadlineMs: number,
  jobId?: string
): Promise<FingerprintWindow> {
  if (!nativeModule) throw new Error('The audio decoder is not in this build.');
  const phaseCount = Math.min(MAX_PHASES, Math.max(1, Math.round(phases)));
  const deadline = Math.max(0, Math.round(deadlineMs));
  return toWindow(
    await nativeModule.fingerprintWindow(
      fileUri,
      startSec,
      Math.min(MAX_WINDOW_SEC, durationSec),
      phaseCount,
      deadline,
      jobId ?? null
    )
  );
}

/** Loads a validated reference track into native memory once per job; returns its handle ID. */
export async function loadTrackReference(params: LoadTrackReferenceParams): Promise<string> {
  if (!nativeModule?.loadTrackReference) throw new Error('The native anchor scanner is not in this build.');
  const handle = await nativeModule.loadTrackReference({
    jobId: params.jobId,
    wordsBase64: params.wordsBase64,
    quietBase64: params.quietBase64,
    activeBase64: params.activeBase64,
    eligibleBase64: params.eligibleBase64,
    wordCount: Math.round(params.wordCount),
  });
  if (typeof handle !== 'string' || !handle) throw new Error('The native anchor scanner returned no handle.');
  return handle;
}

/** Frees a loaded native track reference handle. */
export function releaseTrackReference(handleId: string): void {
  nativeModule?.releaseTrackReference?.(handleId);
}

/** Runs one native Hamming anchor scan against a loaded reference handle on a background thread. */
export async function scanTrackAnchor(params: ScanTrackAnchorParams): Promise<NativeAnchorScanHit | null> {
  if (!nativeModule?.scanTrackAnchor) throw new Error('The native anchor scanner is not in this build.');
  const raw = await nativeModule.scanTrackAnchor({
    handleId: params.handleId,
    jobId: params.jobId,
    probePhasesBase64: params.probePhasesBase64,
    probeQuietBase64: params.probeQuietBase64,
    firstR: Math.round(params.firstR),
    lastR: Math.round(params.lastR),
    veto: params.veto,
    hintR: Math.round(params.hintR),
    deadlineMs: Math.max(0, Math.round(params.deadlineMs)),
  });
  return toScanHit(raw);
}

/** Runs an exact 31-word pigeonhole interior show veto over a candidate gap on a background thread. */
export async function vetoTrackGap(params: VetoTrackGapParams): Promise<boolean> {
  if (!nativeModule?.vetoTrackGap) throw new Error('The native gap veto scanner is not in this build.');
  const raw = await nativeModule.vetoTrackGap({
    handleId: params.handleId,
    jobId: params.jobId,
    gapPhasesBase64: params.gapPhasesBase64,
    gapQuietBase64: params.gapQuietBase64,
    gapWordCount: Math.round(params.gapWordCount),
    deadlineMs: Math.max(0, Math.round(params.deadlineMs)),
  });
  if (typeof raw !== 'boolean') throw new Error('The native gap veto scanner returned an unexpected result.');
  return raw;
}

/**
 * SHA-256 of every byte of a downloaded file, as 64 lowercase hex digits: the file's identity for
 * its alignment. Kept per file while its size, change time and inode stay the same.
 */
export async function fileContentHash(fileUri: string): Promise<string> {
  if (!nativeModule) throw new Error('The audio decoder is not in this build.');
  const hash = await nativeModule.fileContentHash(fileUri);
  if (typeof hash !== 'string') throw new Error('The audio decoder returned no hash.');
  return hash;
}

/** Stops one alignment job (decodes + scans + frees its track handle) without cancelling `fileContentHash`. */
export function cancelJob(jobId: string): void {
  if (!jobId) return;
  if (nativeModule?.cancelJob) {
    nativeModule.cancelJob(jobId);
  }
}

/** Stops every decode, scan and hash in flight (used on app suspend) and frees track handles. */
export function cancelFingerprinting(): void {
  nativeModule?.cancelAll();
}

/** Frees what the decoder kept for the last file (an asset, an MP3 frame index, track handles). */
export function releaseDecoder(): void {
  nativeModule?.releaseCaches();
}

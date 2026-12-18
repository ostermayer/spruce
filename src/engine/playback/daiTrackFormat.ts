/**
 * `dai-track-v1` binary track parser, serializer and validator (Revision 2 / ADR-051).
 * Pure TypeScript (zero Node/RN imports) so app runtime and Node tests share one implementation.
 *
 * Layout (all integers little-endian; bitsets LSB-first with zero trailing padding bits):
 *   [0..3]   magic "SPRT"
 *   [4]      format version = 1
 *   [5]      dspVersion = 1 (`dai-fp-v1`)
 *   [6]      phase = 0
 *   [7]      stride = 1
 *   [8..11]  sampleRate = 8000 (u32)
 *   [12..13] frameSize = 1024 (u16)
 *   [14..15] hopSize = 512 (u16)
 *   [16..23] sampleCount (u64 LE; trackDurationSec = sampleCount / 8000)
 *   [24..27] measuredDurationMs (u32 LE)
 *   [28..31] wordCount N (u32 LE)
 *   [32..35] flags (u32 LE; 0x03 = HAS_QUIET_MASK | HAS_ACTIVE_MASK)
 *   [36..47] reserved (12 zero bytes)
 *   [48..79] timelineDigest (32 raw SHA-256 bytes)
 *   [80..]   words (2*N B LE uint16), quietMask (ceil(N/8) B), activeMask (ceil(N/8) B)
 */

import { sha256BytesHex, sha256Hex } from '../notes/notesModel';
import { DAI_ANCHOR_WORDS } from './daiAnchors';
import { DAI_FP_FRAME_SIZE, DAI_FP_HOP_SIZE, DAI_FP_SAMPLE_RATE, DAI_FP_VERSION } from './daiFingerprint';
import type { Span } from './daiTrackReader';

export const DAI_TRACK_VERSION = 1;
export const DAI_TRACK_HEADER_BYTES = 80;
export const DAI_TRACK_MAX_SEC = 5 * 3600;
export const DAI_TRACK_MAX_SAMPLES = DAI_TRACK_MAX_SEC * DAI_FP_SAMPLE_RATE;
export const DAI_TRACK_MAX_WORDS = Math.ceil(DAI_TRACK_MAX_SEC / (DAI_FP_HOP_SIZE / DAI_FP_SAMPLE_RATE));
export const DAI_TRACK_MAX_BYTES = 700_000;
export const DAI_TRACK_MAX_CLOCK_GAP_MS = 1000;
export const DAI_TRACK_FLAG_QUIET = 0x01;
export const DAI_TRACK_FLAG_ACTIVE = 0x02;
export const DAI_TRACK_REQUIRED_FLAGS = DAI_TRACK_FLAG_QUIET | DAI_TRACK_FLAG_ACTIVE;

const MAGIC = [0x53, 0x50, 0x52, 0x54] as const; // "SPRT"
const HEX64_RE = /^[0-9a-f]{64}$/;

export interface DaiTrackDescriptor {
  v: 1;
  sha256: string;
  words: number;
  bytes: number;
  timelineDigest: string;
}

export interface DecodedDaiTrack {
  v: 1;
  sampleCount: number;
  trackDurationSec: number;
  measuredDurationMs: number;
  measuredDurationSec: number;
  wordCount: number;
  flags: number;
  timelineDigest: string;
  words: Uint16Array;
  quiet: Uint8Array;
  active: Uint8Array;
  sha256: string;
}

function canonicalSpans(spans: readonly Span[] | undefined, maxMs: number): [number, number][] {
  if (!Array.isArray(spans) || spans.length === 0) return [];
  const out: [number, number][] = [];
  for (const s of spans) {
    if (!s || typeof s.startSec !== 'number' || typeof s.endSec !== 'number') continue;
    if (!Number.isFinite(s.startSec) || !Number.isFinite(s.endSec)) continue;
    const startMs = Math.max(0, Math.min(maxMs, Math.round(s.startSec * 1000)));
    const endMs = Math.max(0, Math.min(maxMs, Math.round(s.endSec * 1000)));
    if (endMs > startMs) out.push([startMs, endMs]);
  }
  out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return out;
}

/** Canonical SHA-256 hex digest binding a track to its final's measured length and ad spans. */
export function canonicalTimelineDigest(input: {
  measuredDurationSec: number;
  adSegments?: readonly Span[];
  possibleAdSegments?: readonly Span[];
}): string {
  const measuredDurationMs = Math.max(0, Math.round(input.measuredDurationSec * 1000));
  const payload = JSON.stringify({
    v: DAI_TRACK_VERSION,
    measuredDurationMs,
    ads: canonicalSpans(input.adSegments, measuredDurationMs),
    possibleAds: canonicalSpans(input.possibleAdSegments, measuredDurationMs),
  });
  return sha256Hex(payload);
}

/** Validates a lookup/stored `daiTrack` descriptor, returning null if malformed. */
export function parseDaiTrackDescriptor(raw: unknown): DaiTrackDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== DAI_TRACK_VERSION) return null;
  if (typeof r.sha256 !== 'string' || !HEX64_RE.test(r.sha256)) return null;
  if (typeof r.timelineDigest !== 'string' || !HEX64_RE.test(r.timelineDigest)) return null;
  if (typeof r.words !== 'number' || !Number.isInteger(r.words) || r.words < DAI_ANCHOR_WORDS || r.words > DAI_TRACK_MAX_WORDS) {
    return null;
  }
  const expectedBytes = expectedDaiTrackBytes(r.words);
  if (typeof r.bytes !== 'number' || r.bytes !== expectedBytes || r.bytes > DAI_TRACK_MAX_BYTES) return null;
  return {
    v: 1,
    sha256: r.sha256,
    words: r.words,
    bytes: r.bytes,
    timelineDigest: r.timelineDigest,
  };
}

export function expectedDaiTrackBytes(wordCount: number): number {
  return DAI_TRACK_HEADER_BYTES + wordCount * 2 + 2 * Math.ceil(wordCount / 8);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!HEX64_RE.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function unpackMask(bytes: Uint8Array, offset: number, wordCount: number): Uint8Array | null {
  const byteLen = Math.ceil(wordCount / 8);
  const rem = wordCount & 7;
  if (rem !== 0) {
    const trailingMask = 0xff << rem;
    if ((bytes[offset + byteLen - 1] & trailingMask) !== 0) return null;
  }
  const out = new Uint8Array(wordCount);
  for (let k = 0; k < wordCount; k += 1) {
    out[k] = (bytes[offset + (k >> 3)] >> (k & 7)) & 1;
  }
  return out;
}

function packMask(bits: Uint8Array, target: Uint8Array, offset: number): void {
  for (let k = 0; k < bits.length; k += 1) {
    if (bits[k]) target[offset + (k >> 3)] |= 1 << (k & 7);
  }
}

/** Encodes a `dai-track-v1` binary payload (used by parity tests and offline tooling). */
export function encodeDaiTrack(input: {
  sampleCount: number;
  measuredDurationSec: number;
  words: Uint16Array;
  quiet: Uint8Array;
  active: Uint8Array;
  adSegments?: readonly Span[];
  possibleAdSegments?: readonly Span[];
}): { bytes: Uint8Array; descriptor: DaiTrackDescriptor } {
  const { sampleCount, measuredDurationSec, words, quiet, active } = input;
  const wordCount = words.length;
  const expectedWords = Math.floor(sampleCount / DAI_FP_HOP_SIZE) - 2;
  const measuredDurationMs = Math.round(measuredDurationSec * 1000);
  const trackDurationMs = (sampleCount / DAI_FP_SAMPLE_RATE) * 1000;
  if (
    !Number.isInteger(sampleCount) ||
    sampleCount < DAI_FP_FRAME_SIZE ||
    sampleCount > DAI_TRACK_MAX_SAMPLES ||
    wordCount < DAI_ANCHOR_WORDS ||
    wordCount > DAI_TRACK_MAX_WORDS ||
    wordCount !== expectedWords ||
    quiet.length !== wordCount ||
    active.length !== wordCount ||
    !Number.isFinite(measuredDurationSec) ||
    measuredDurationMs <= 0 ||
    Math.abs(trackDurationMs - measuredDurationMs) > DAI_TRACK_MAX_CLOCK_GAP_MS
  ) {
    throw new Error('Invalid DAI track parameters.');
  }
  const totalBytes = expectedDaiTrackBytes(wordCount);
  if (totalBytes > DAI_TRACK_MAX_BYTES) throw new Error('DAI track exceeds max byte cap.');

  const digestHex = canonicalTimelineDigest({
    measuredDurationSec,
    adSegments: input.adSegments,
    possibleAdSegments: input.possibleAdSegments,
  });
  const digestBytes = hexToBytes(digestHex)!;

  const bytes = new Uint8Array(totalBytes);
  const view = new DataView(bytes.buffer);
  bytes.set(MAGIC, 0);
  bytes[4] = DAI_TRACK_VERSION;
  bytes[5] = DAI_FP_VERSION;
  bytes[6] = 0; // phase 0
  bytes[7] = 1; // stride 1
  view.setUint32(8, DAI_FP_SAMPLE_RATE, true);
  view.setUint16(12, DAI_FP_FRAME_SIZE, true);
  view.setUint16(14, DAI_FP_HOP_SIZE, true);
  view.setUint32(16, sampleCount >>> 0, true);
  view.setUint32(20, Math.floor(sampleCount / 0x100000000), true);
  view.setUint32(24, measuredDurationMs >>> 0, true);
  view.setUint32(28, wordCount >>> 0, true);
  view.setUint32(32, DAI_TRACK_REQUIRED_FLAGS, true);
  // [36..47] reserved zeros already initialized
  bytes.set(digestBytes, 48);

  let cursor = DAI_TRACK_HEADER_BYTES;
  for (let i = 0; i < wordCount; i += 1) {
    view.setUint16(cursor + i * 2, words[i], true);
  }
  cursor += wordCount * 2;
  const maskBytes = Math.ceil(wordCount / 8);
  packMask(quiet, bytes, cursor);
  cursor += maskBytes;
  packMask(active, bytes, cursor);

  const sha256 = sha256BytesHex(bytes);
  return {
    bytes,
    descriptor: {
      v: 1,
      sha256,
      words: wordCount,
      bytes: totalBytes,
      timelineDigest: digestHex,
    },
  };
}

/**
 * Strictly parses and verifies a `dai-track-v1` binary payload.
 * Returns null if any byte, header field, padding bit, SHA-256 or timeline digest fails.
 */
export function decodeDaiTrack(
  bytes: Uint8Array,
  expected?: { sha256?: string; timelineDigest?: string }
): DecodedDaiTrack | null {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.byteLength < DAI_TRACK_HEADER_BYTES || bytes.byteLength > DAI_TRACK_MAX_BYTES) return null;
  for (let i = 0; i < 4; i += 1) if (bytes[i] !== MAGIC[i]) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[4] !== DAI_TRACK_VERSION) return null;
  if (bytes[5] !== DAI_FP_VERSION) return null;
  if (bytes[6] !== 0 || bytes[7] !== 1) return null;
  if (view.getUint32(8, true) !== DAI_FP_SAMPLE_RATE) return null;
  if (view.getUint16(12, true) !== DAI_FP_FRAME_SIZE) return null;
  if (view.getUint16(14, true) !== DAI_FP_HOP_SIZE) return null;

  const sampleLo = view.getUint32(16, true);
  const sampleHi = view.getUint32(20, true);
  if (sampleHi > 0x001fffff) return null;
  const sampleCount = sampleHi * 0x100000000 + sampleLo;
  if (sampleCount < DAI_FP_FRAME_SIZE || sampleCount > DAI_TRACK_MAX_SAMPLES) return null;

  const measuredDurationMs = view.getUint32(24, true);
  const wordCount = view.getUint32(28, true);
  const flags = view.getUint32(32, true);
  if (measuredDurationMs === 0) return null;
  if (wordCount < DAI_ANCHOR_WORDS || wordCount > DAI_TRACK_MAX_WORDS) return null;
  if (wordCount !== Math.floor(sampleCount / DAI_FP_HOP_SIZE) - 2) return null;
  if (flags !== DAI_TRACK_REQUIRED_FLAGS) return null;
  for (let i = 36; i < 48; i += 1) if (bytes[i] !== 0) return null;

  const trackDurationSec = sampleCount / DAI_FP_SAMPLE_RATE;
  const measuredDurationSec = measuredDurationMs / 1000;
  if (Math.abs(trackDurationSec * 1000 - measuredDurationMs) > DAI_TRACK_MAX_CLOCK_GAP_MS) return null;
  if (bytes.byteLength !== expectedDaiTrackBytes(wordCount)) return null;

  const timelineDigest = bytesToHex(bytes.subarray(48, 80));
  if (expected?.timelineDigest && timelineDigest !== expected.timelineDigest) return null;

  const sha256 = sha256BytesHex(bytes);
  if (expected?.sha256 && sha256 !== expected.sha256) return null;

  let cursor = DAI_TRACK_HEADER_BYTES;
  const words = new Uint16Array(wordCount);
  for (let i = 0; i < wordCount; i += 1) words[i] = view.getUint16(cursor + i * 2, true);
  cursor += wordCount * 2;
  const maskBytes = Math.ceil(wordCount / 8);
  const quiet = unpackMask(bytes, cursor, wordCount);
  if (!quiet) return null;
  cursor += maskBytes;
  const active = unpackMask(bytes, cursor, wordCount);
  if (!active) return null;

  return {
    v: 1,
    sampleCount,
    trackDurationSec,
    measuredDurationMs,
    measuredDurationSec,
    wordCount,
    flags,
    timelineDigest,
    words,
    quiet,
    active,
    sha256,
  };
}

/**
 * Tier B confirmed-ad library (`dai-ads-v1`) parser, serializer, validator, and hardened
 * listener-only insertion verifier (Revision 2 / ADR-051).
 *
 * Pure TypeScript (zero Node/RN/Expo imports).
 *
 * Binary layout (`dai-ads-v1`, little-endian, LSB-first bitsets with zero trailing padding):
 *   Header (48 B):
 *     [0..3]   magic "SPRA" (53 50 52 41)
 *     [4]      u8  v = 1
 *     [5]      u8  dspVersion = 1 (`dai-fp-v1`)
 *     [6..7]   u16 spotCount (0..64)
 *     [8..11]  u32 flags (reserved, MUST be 0)
 *     [12..15] 4 B reserved (MUST be 0)
 *     [16..47] 32 B bucketId (raw bytes)
 *   Per-spot record (repeated `spotCount` times, strictly sorted ascending by `spotId`):
 *     [0..15]  16 B spotId (first 16 B of SHA-256(words || quietMask || activeMask))
 *     [16..17] u16 wordCount W (140..1875, ~9.0 s to 120.0 s)
 *     [18]     u8  spotFlags (bit 0 = CROSS_SHOW; bits 1..7 MUST be 0)
 *     [19]     u8  episodeSightings (>= 2, capped 255)
 *     words      2 * W bytes (LE uint16)
 *     quietMask  ceil(W / 8) bytes (-70 dBFS, LSB-first)
 *     activeMask ceil(W / 8) bytes (-45 dBFS, LSB-first)
 */

import { sha256BytesHex } from '../notes/notesModel';
import { DAI_ANCHOR_WORDS } from './daiAnchors';
import { DAI_MAX_AUTO_AD_SEC, DAI_MIN_AD_SEC } from './daiAds';
import { DAI_FP_HOP_SEC as H, DAI_FP_VERSION } from './daiFingerprint';
import {
  DAI_AD_LIBRARY_HEADER_BYTES,
  DAI_AD_LIBRARY_MAX_BYTES,
  DAI_AD_LIBRARY_MAX_SPOTS,
  DAI_AD_LIBRARY_VERSION,
  DaiAdLibraryDescriptor,
} from './daiTrackDescriptors';
import type { InsertionEvidenceInput, ReferenceTrack, Span } from './daiTrackReader';

const MAGIC = [0x53, 0x50, 0x52, 0x41] as const; // "SPRA"
const HEX64_RE = /^[0-9a-f]{64}$/;

export const DAI_AD_SPOT_HEADER_BYTES = 20;
export const DAI_AD_SPOT_MIN_WORDS = 140;
export const DAI_AD_SPOT_MAX_WORDS = 1875;
export const DAI_AD_SPOT_FLAG_CROSS_SHOW = 0x01;
export const DAI_AD_SPOT_MIN_SIGHTINGS = 2;

/** Matching & bridging invariants frozen in Revision 2 §2. */
export const DAI_TIER_B_MIN_OVERLAP_RATIO = 0.9;
export const DAI_TIER_B_MAX_BER = 0.26;
export const DAI_TIER_B_REF_SHOW_VETO_BER = 0.30;
export const DAI_TIER_B_TRIM_SEC = 0.5;
export const DAI_TIER_B_MAX_GAP_SEC = 2.0;
export const DAI_TIER_B_MAX_QUIET_GAP_SEC = 3.0;
export const DAI_TIER_B_MAX_TOTAL_BRIDGED_SEC = 4.0;

const PREFILTER_WORDS = 40;
const PREFILTER_MAX_BER = 0.34;
const MIN_COMPARED_SHARE = 0.6;
const MIN_COMPARED_WORDS = 80;
const QUIET_GAP_MIN_SHARE = 0.8;
const TENTHS = 10;

// 256-byte L1-resident popcount table.
const POP8 = new Uint8Array(256);
for (let i = 1; i < 256; i += 1) POP8[i] = POP8[i >> 1] + (i & 1);
const pop16 = (x: number) => POP8[x & 0xff] + POP8[(x >>> 8) & 0xff];

export interface DaiAdSpot {
  spotIdHex: string;
  wordCount: number;
  crossShow: boolean;
  episodeSightings: number;
  words: Uint16Array;
  quiet: Uint8Array;
  active: Uint8Array;
}

export interface DecodedDaiAdLibrary {
  v: 1;
  bucketId: string;
  spotCount: number;
  spots: DaiAdSpot[];
  sha256: string;
}

export interface EncodeDaiAdSpotInput {
  words: Uint16Array;
  quiet: Uint8Array;
  active: Uint8Array;
  crossShow?: boolean;
  episodeSightings: number;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function packMask(bits: Uint8Array, target: Uint8Array, offset: number): void {
  for (let k = 0; k < bits.length; k += 1) {
    if (bits[k]) target[offset + (k >> 3)] |= 1 << (k & 7);
  }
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

/** Computes canonical 32-hex (16-byte) spotId from `words (LE) || quietMask || activeMask`. */
export function computeDaiAdSpotIdHex(words: Uint16Array, quiet: Uint8Array, active: Uint8Array): string {
  const w = words.length;
  const maskBytes = Math.ceil(w / 8);
  const payload = new Uint8Array(w * 2 + maskBytes * 2);
  const view = new DataView(payload.buffer);
  for (let i = 0; i < w; i += 1) view.setUint16(i * 2, words[i], true);
  packMask(quiet, payload, w * 2);
  packMask(active, payload, w * 2 + maskBytes);
  return sha256BytesHex(payload).slice(0, 32);
}

/** Encodes a `dai-ads-v1` binary payload (sorted ascending by `spotId`). */
export function encodeDaiAdLibrary(input: {
  bucketId: string;
  spots: readonly EncodeDaiAdSpotInput[];
}): { bytes: Uint8Array; descriptor: DaiAdLibraryDescriptor } {
  const bucketBytes = HEX64_RE.test(input.bucketId) ? hexToBytes(input.bucketId) : null;
  if (!bucketBytes || bucketBytes.length !== 32) {
    throw new RangeError('Invalid dai-ads-v1 bucketId');
  }
  if (input.spots.length > DAI_AD_LIBRARY_MAX_SPOTS) {
    throw new RangeError('Too many spots for dai-ads-v1');
  }

  const prepared = input.spots.map((s) => {
    const w = s.words.length;
    if (
      w < DAI_AD_SPOT_MIN_WORDS ||
      w > DAI_AD_SPOT_MAX_WORDS ||
      s.quiet.length !== w ||
      s.active.length !== w
    ) {
      throw new RangeError('Invalid dai-ads-v1 spot length');
    }
    if (!Number.isInteger(s.episodeSightings) || s.episodeSightings < DAI_AD_SPOT_MIN_SIGHTINGS) {
      throw new RangeError('episodeSightings must be >= 2');
    }
    const maskBytes = Math.ceil(w / 8);
    const payload = new Uint8Array(w * 2 + maskBytes * 2);
    const view = new DataView(payload.buffer);
    for (let i = 0; i < w; i += 1) view.setUint16(i * 2, s.words[i], true);
    packMask(s.quiet, payload, w * 2);
    packMask(s.active, payload, w * 2 + maskBytes);
    const spotIdHex = sha256BytesHex(payload).slice(0, 32);
    const spotIdBytes = hexToBytes(spotIdHex)!;
    return {
      spotIdHex,
      spotIdBytes,
      wordCount: w,
      spotFlags: s.crossShow ? DAI_AD_SPOT_FLAG_CROSS_SHOW : 0,
      episodeSightings: Math.min(255, s.episodeSightings),
      payload,
    };
  });

  prepared.sort((a, b) => (a.spotIdHex < b.spotIdHex ? -1 : a.spotIdHex > b.spotIdHex ? 1 : 0));
  for (let i = 1; i < prepared.length; i += 1) {
    if (prepared[i].spotIdHex === prepared[i - 1].spotIdHex) {
      throw new RangeError('Duplicate spotId in dai-ads-v1');
    }
  }

  const totalBytes =
    DAI_AD_LIBRARY_HEADER_BYTES +
    prepared.reduce((sum, s) => sum + DAI_AD_SPOT_HEADER_BYTES + s.payload.byteLength, 0);
  if (totalBytes > DAI_AD_LIBRARY_MAX_BYTES) {
    throw new RangeError('dai-ads-v1 exceeds 128 KiB cap');
  }

  const bytes = new Uint8Array(totalBytes);
  const view = new DataView(bytes.buffer);
  bytes[0] = MAGIC[0];
  bytes[1] = MAGIC[1];
  bytes[2] = MAGIC[2];
  bytes[3] = MAGIC[3];
  bytes[4] = DAI_AD_LIBRARY_VERSION;
  bytes[5] = DAI_FP_VERSION;
  view.setUint16(6, prepared.length, true);
  view.setUint32(8, 0, true);
  // [12..15] reserved zeros
  bytes.set(bucketBytes, 16);

  let offset = DAI_AD_LIBRARY_HEADER_BYTES;
  for (const s of prepared) {
    bytes.set(s.spotIdBytes, offset);
    view.setUint16(offset + 16, s.wordCount, true);
    bytes[offset + 18] = s.spotFlags;
    bytes[offset + 19] = s.episodeSightings;
    bytes.set(s.payload, offset + DAI_AD_SPOT_HEADER_BYTES);
    offset += DAI_AD_SPOT_HEADER_BYTES + s.payload.byteLength;
  }

  const sha256 = sha256BytesHex(bytes);
  return {
    bytes,
    descriptor: {
      v: 1,
      bucketId: input.bucketId,
      sha256,
      spots: prepared.length,
      bytes: totalBytes,
    },
  };
}

/** Strictly parses and validates a `dai-ads-v1` binary payload, returning null on any defect. */
export function decodeDaiAdLibrary(
  bytes: Uint8Array,
  expected?: { bucketId?: string; sha256?: string }
): DecodedDaiAdLibrary | null {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.byteLength < DAI_AD_LIBRARY_HEADER_BYTES || bytes.byteLength > DAI_AD_LIBRARY_MAX_BYTES) {
    return null;
  }
  for (let i = 0; i < 4; i += 1) {
    if (bytes[i] !== MAGIC[i]) return null;
  }
  if (bytes[4] !== DAI_AD_LIBRARY_VERSION || bytes[5] !== DAI_FP_VERSION) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const spotCount = view.getUint16(6, true);
  if (spotCount > DAI_AD_LIBRARY_MAX_SPOTS) return null;
  if (view.getUint32(8, true) !== 0) return null;
  for (let i = 12; i < 16; i += 1) {
    if (bytes[i] !== 0) return null;
  }

  const bucketId = bytesToHex(bytes.subarray(16, 48));
  if (expected?.bucketId && expected.bucketId !== bucketId) return null;

  const sha256 = sha256BytesHex(bytes);
  if (expected?.sha256 && expected.sha256 !== sha256) return null;

  const spots: DaiAdSpot[] = [];
  let offset = DAI_AD_LIBRARY_HEADER_BYTES;
  let prevSpotId = '';

  for (let s = 0; s < spotCount; s += 1) {
    if (offset + DAI_AD_SPOT_HEADER_BYTES > bytes.byteLength) return null;
    const spotIdHex = bytesToHex(bytes.subarray(offset, offset + 16));
    if (prevSpotId && spotIdHex <= prevSpotId) return null;
    prevSpotId = spotIdHex;

    const wordCount = view.getUint16(offset + 16, true);
    if (wordCount < DAI_AD_SPOT_MIN_WORDS || wordCount > DAI_AD_SPOT_MAX_WORDS) return null;

    const spotFlags = bytes[offset + 18];
    if ((spotFlags & ~DAI_AD_SPOT_FLAG_CROSS_SHOW) !== 0) return null;
    const episodeSightings = bytes[offset + 19];
    if (episodeSightings < DAI_AD_SPOT_MIN_SIGHTINGS) return null;

    const maskBytes = Math.ceil(wordCount / 8);
    const payloadBytes = wordCount * 2 + maskBytes * 2;
    const payloadStart = offset + DAI_AD_SPOT_HEADER_BYTES;
    if (payloadStart + payloadBytes > bytes.byteLength) return null;

    const expectedSpotId = sha256BytesHex(bytes.subarray(payloadStart, payloadStart + payloadBytes)).slice(0, 32);
    if (expectedSpotId !== spotIdHex) return null;

    const quiet = unpackMask(bytes, payloadStart + wordCount * 2, wordCount);
    const active = unpackMask(bytes, payloadStart + wordCount * 2 + maskBytes, wordCount);
    if (!quiet || !active) return null;

    const words = new Uint16Array(wordCount);
    for (let i = 0; i < wordCount; i += 1) {
      words[i] = view.getUint16(payloadStart + i * 2, true);
    }

    spots.push({
      spotIdHex,
      wordCount,
      crossShow: (spotFlags & DAI_AD_SPOT_FLAG_CROSS_SHOW) !== 0,
      episodeSightings,
      words,
      quiet,
      active,
    });
    offset = payloadStart + payloadBytes;
  }

  if (offset !== bytes.byteLength) return null;

  return {
    v: 1,
    bucketId,
    spotCount,
    spots,
    sha256,
  };
}

// ---------------------------------------------------------------------------
// Hardened Tier B insertion matching (Revision 2 §2)
// ---------------------------------------------------------------------------

/** Picks up to 3 non-overlapping 40-word prefilter probes inside a spot (pigeonhole-sound). */
function prefilterOffsets(wordCount: number): number[] {
  const usable = wordCount - PREFILTER_WORDS;
  if (usable <= 0) return [0];
  if (wordCount < PREFILTER_WORDS * 3) return [Math.floor(usable / 2)];
  const step = Math.floor((wordCount - PREFILTER_WORDS) / 2);
  return [0, Math.floor(step), wordCount - PREFILTER_WORDS];
}

function probePassesPrefilter(
  spot: DaiAdSpot,
  spotOffset: number,
  phase: Uint16Array,
  phaseQuiet: Uint8Array,
  listenerStart: number
): boolean {
  let compared = 0;
  let errors = 0;
  const maxAllowed = Math.floor(PREFILTER_WORDS * 16 * PREFILTER_MAX_BER);
  for (let i = 0; i < PREFILTER_WORDS; i += 1) {
    const si = spotOffset + i;
    const li = listenerStart + i;
    if (spot.quiet[si] && phaseQuiet[li]) continue;
    compared += 1;
    errors += pop16(spot.words[si] ^ phase[li]);
    if (errors > maxAllowed) return false;
  }
  if (compared < 16) return true; // Too quiet to reject safely via prefilter -> defer to full check.
  return errors / (compared * 16) <= PREFILTER_MAX_BER;
}

/**
 * Checks if `spot` matches ANY non-ad show audio in the server reference track (`BER <= 0.30`
 * over a 124-word anchor). If it ever matches show, this spot is strictly vetoed.
 */
function spotMatchesReferenceShow(
  spot: DaiAdSpot,
  ref: ReferenceTrack,
  refEligible: Uint8Array
): boolean {
  const anchorLen = Math.min(DAI_ANCHOR_WORDS, spot.wordCount);
  // Pick the most active 124-word window inside the spot to test against reference show.
  let bestStart = Math.max(0, Math.floor((spot.wordCount - anchorLen) / 2));
  let bestActive = -1;
  let curActive = 0;
  for (let i = 0; i < spot.wordCount; i += 1) {
    curActive += spot.active[i] && !spot.quiet[i] ? 1 : 0;
    if (i >= anchorLen) curActive -= spot.active[i - anchorLen] && !spot.quiet[i - anchorLen] ? 1 : 0;
    if (i >= anchorLen - 1 && curActive > bestActive) {
      bestActive = curActive;
      bestStart = i - anchorLen + 1;
    }
  }

  const maxR = ref.words.length - anchorLen;
  if (maxR < 0) return false;
  const worstErrors = Math.floor(anchorLen * 16 * DAI_TIER_B_REF_SHOW_VETO_BER);
  for (let r = 0; r <= maxR; r += 1) {
    if (!refEligible[r]) continue;
    let compared = 0;
    let errors = 0;
    for (let i = 0; i < anchorLen; i += 1) {
      const si = bestStart + i;
      if (spot.quiet[si] && ref.quiet[r + i]) continue;
      compared += 1;
      errors += pop16(spot.words[si] ^ ref.words[r + i]);
      if (errors > worstErrors) break;
    }
    if (compared >= MIN_COMPARED_WORDS && errors / (compared * 16) <= DAI_TIER_B_REF_SHOW_VETO_BER) {
      return true;
    }
  }
  return false;
}

interface MatchedSpotSpan {
  startSec: number;
  endSec: number;
  ber: number;
  spotIdHex: string;
}

function findSpotMatchesInInsertion(
  spot: DaiAdSpot,
  input: InsertionEvidenceInput,
  insStartW: number,
  insEndW: number
): MatchedSpotSpan[] {
  const { reader, raw } = input;
  const w = spot.wordCount;
  const minOverlap = Math.max(125, Math.ceil(w * DAI_TIER_B_MIN_OVERLAP_RATIO));
  if (insEndW - insStartW < minOverlap) return [];

  const maxTrim = w - minOverlap;
  const kMin = Math.max(0, insStartW - maxTrim);
  const kMax = Math.min(reader.ready.length - minOverlap, insEndW - minOverlap);
  const probes = prefilterOffsets(w);
  const hits: MatchedSpotSpan[] = [];

  for (let p = 0; p < reader.phases.length; p += 1) {
    const phase = reader.phases[p];
    const phaseQuiet = reader.quiet[p];
    if (!phase || !phaseQuiet) continue;
    const phaseShiftSec = (p * H) / 2;

    for (let k = kMin; k <= kMax; k += 1) {
      const ovStart = Math.max(insStartW, k);
      const ovEnd = Math.min(insEndW, k + w, phase.length);
      const ovLen = ovEnd - ovStart;
      if (ovLen < minOverlap) continue;

      // Fast prefilter: at least one 40-word probe contained in the overlap must pass.
      let passedAny = false;
      let checkedAny = false;
      for (const offset of probes) {
        if (k + offset >= ovStart && k + offset + PREFILTER_WORDS <= ovEnd) {
          checkedAny = true;
          if (probePassesPrefilter(spot, offset, phase, phaseQuiet, k + offset)) {
            passedAny = true;
            break;
          }
        }
      }
      if (checkedAny && !passedAny) continue;

      // Full-spot verification across entire overlap.
      let compared = 0;
      let errors = 0;
      let unread = false;
      const maxErrors = Math.floor(ovLen * 16 * DAI_TIER_B_MAX_BER);
      for (let li = ovStart; li < ovEnd; li += 1) {
        if (!reader.ready[li]) {
          unread = true;
          break;
        }
        const si = li - k;
        if (spot.quiet[si] && phaseQuiet[li]) continue;
        compared += 1;
        errors += pop16(spot.words[si] ^ phase[li]);
        if (errors > maxErrors) break;
      }
      if (unread) continue;
      if (compared < Math.max(MIN_COMPARED_WORDS, Math.ceil(ovLen * MIN_COMPARED_SHARE))) continue;
      const ber = errors / (compared * 16);
      if (ber > DAI_TIER_B_MAX_BER) continue;

      const startSec = Math.max(raw.startSec, ovStart * H + phaseShiftSec + reader.clockOffset(ovStart));
      const endSec = Math.min(raw.endSec, ovEnd * H + phaseShiftSec + reader.clockOffset(Math.max(ovStart, ovEnd - 1)));
      if (endSec > startSec) {
        hits.push({ startSec, endSec, ber, spotIdHex: spot.spotIdHex });
      }
    }
  }

  // Greedy non-overlapping selection per spot (lowest BER first).
  hits.sort((a, b) => a.ber - b.ber);
  const kept: MatchedSpotSpan[] = [];
  for (const h of hits) {
    if (kept.some((k) => Math.max(k.startSec, h.startSec) < Math.min(k.endSec, h.endSec))) continue;
    kept.push(h);
  }
  return kept;
}

function isQuietGap(input: InsertionEvidenceInput, startSec: number, endSec: number): boolean {
  const { reader } = input;
  const q = reader.quiet[0];
  if (!q) return false;
  const from = Math.max(0, Math.floor(startSec / H));
  const to = Math.min(q.length, Math.ceil(endSec / H));
  if (to <= from) return false;
  let quietCount = 0;
  for (let i = from; i < to; i += 1) {
    if (!reader.ready[i]) return false;
    if (q[i]) quietCount += 1;
  }
  return quietCount / (to - from) >= QUIET_GAP_MIN_SHARE;
}

/**
 * Creates a per-episode Tier B verifier bound to one validated `dai-ads-v1` library.
 * Caches reference-show veto results per spot across multiple listener-only breaks in one episode.
 */
export function createInsertionAdVerifier(
  library: DecodedDaiAdLibrary
): (input: InsertionEvidenceInput) => Promise<Span[]> {
  const refShowCache = new Map<string, boolean>();

  return async (input: InsertionEvidenceInput): Promise<Span[]> => {
    if (library.spots.length === 0) return [];
    const { reader, raw, trimmed } = input;
    const insStartW = Math.max(0, Math.floor(raw.startSec / H));
    const insEndW = Math.min(reader.ready.length, Math.ceil(raw.endSec / H));
    if (insEndW - insStartW < 125) return [];

    const allMatches: MatchedSpotSpan[] = [];
    for (const spot of library.spots) {
      const candidateHits = findSpotMatchesInInsertion(spot, input, insStartW, insEndW);
      if (candidateHits.length === 0) continue;

      let matchesShow = refShowCache.get(spot.spotIdHex);
      if (matchesShow === undefined) {
        matchesShow = spotMatchesReferenceShow(spot, reader.ref, reader.refEligible);
        refShowCache.set(spot.spotIdHex, matchesShow);
      }
      if (matchesShow) continue; // Strict reference-show veto.
      allMatches.push(...candidateHits);
    }

    if (allMatches.length === 0) return [];

    // Sort ascending and merge only directly overlapping/touching matched spots first.
    allMatches.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
    const merged: Span[] = [];
    for (const m of allMatches) {
      const prev = merged[merged.length - 1];
      if (prev && m.startSec <= prev.endSec) {
        prev.endSec = Math.max(prev.endSec, m.endSec);
      } else {
        merged.push({ startSec: m.startSec, endSec: m.endSec });
      }
    }

    // Bridge interior gaps strictly within Revision 2 §2 bounds:
    // <= 2.0 s non-quiet OR <= 3.0 s quiet, AND total bridged <= 4.0 s per run.
    const runs: Span[] = [];
    let current: Span | null = null;
    let totalBridged = 0;

    for (const seg of merged) {
      if (!current) {
        current = { ...seg };
        totalBridged = 0;
        continue;
      }
      const gap = seg.startSec - current.endSec;
      const canBridge =
        gap <= 0 ||
        (totalBridged + gap <= DAI_TIER_B_MAX_TOTAL_BRIDGED_SEC + 1e-6 &&
          (gap <= DAI_TIER_B_MAX_GAP_SEC + 1e-6 ||
            (gap <= DAI_TIER_B_MAX_QUIET_GAP_SEC + 1e-6 && isQuietGap(input, current.endSec, seg.startSec))));
      if (canBridge) {
        if (gap > 0) totalBridged += gap;
        current.endSec = Math.max(current.endSec, seg.endSec);
      } else {
        runs.push(current);
        current = { ...seg };
        totalBridged = 0;
      }
    }
    if (current) runs.push(current);

    // Apply strict 0.5 s outer inward trim to every verified run and clamp inside `trimmed`.
    const out: Span[] = [];
    for (const r of runs) {
      const s = Math.ceil(Math.max(trimmed.startSec, r.startSec + DAI_TIER_B_TRIM_SEC) * TENTHS) / TENTHS;
      const e = Math.floor(Math.min(trimmed.endSec, r.endSec - DAI_TIER_B_TRIM_SEC) * TENTHS) / TENTHS;
      if (e - s >= DAI_MIN_AD_SEC && e - s <= DAI_MAX_AUTO_AD_SEC) {
        out.push({ startSec: s, endSec: e });
      }
    }
    return out;
  };
}

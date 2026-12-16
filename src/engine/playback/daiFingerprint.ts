/**
 * `dai-fp-v1`: the audio fingerprint the server stores at the edges of each content block of its
 * cut, and that the phone finds again in its own download (ADR-047). Pure, so Node tests, the
 * eval script and the app share one definition; the native decoders (`modules/spruce-audio-align`)
 * compute the same frames on the device.
 *
 * Definition, frozen for `v: 1`:
 * - 8,000 Hz mono PCM in [-1, 1]; FFT frames of 1,024 samples, periodic Hann window, hop 512 (64 ms).
 * - 17 bands over FFT bins `DAI_FP_BAND_EDGES` (297 to 3,203 Hz); L(t, b) = ln(energy + 1e-12),
 *   energy summed over |X(k)|^2 of the unscaled DFT.
 * - Descriptor k compares FFT frames k and k + 1: bit m (m = 0..15) is set when
 *   (L(k+1, m) - L(k+1, m+1)) - (L(k, m) - L(k, m+1)) > 0. Little-endian uint16 on the wire.
 * - Descriptor k of audio decoded from time T is stamped T + k * 0.064 s, on both sides.
 */

export const DAI_FP_VERSION = 1;
export const DAI_FP_SAMPLE_RATE = 8000;
export const DAI_FP_FRAME_SIZE = 1024;
export const DAI_FP_HOP_SIZE = 512;
export const DAI_FP_HOP_SEC = DAI_FP_HOP_SIZE / DAI_FP_SAMPLE_RATE;
export const DAI_FP_BITS_PER_FRAME = 16;
/**
 * FFT bin edges of the 17 bands, frozen as listed (bins 38 to 409, 297 to 3,203 Hz). The list is
 * the contract: the log formula the 2026-12-14 plan gives next to it yields other edges from
 * bin 117 on, and both earlier branches (server and app) used this list.
 */
export const DAI_FP_BAND_EDGES: readonly number[] = [
  38, 44, 51, 58, 67, 77, 89, 102, 118, 135, 156, 179, 206, 237, 273, 314, 361, 410,
];

/** A match must differ in at most this share of bits... */
export const DAI_MATCH_MAX_BER = 0.32;
/** ...and the best other place, more than 2 s away, must be at least this much worse. */
export const DAI_MATCH_MIN_MARGIN = 0.06;
export const DAI_MATCH_EXCLUDE_SEC = 2;
/**
 * First stage: the anchor's first 32 frames (2 s) at a loose 0.45. Bits are time differences, so
 * a place one hop off reads as unrelated (see the tests): the cheap stage cuts bits, never hops.
 */
const PREFIX_FRAMES = 32;
const PREFIX_MAX_BER = 0.45;
const LOG_FLOOR = 1e-12;

const POPCOUNT_8 = new Uint8Array(256);
for (let i = 1; i < 256; i += 1) POPCOUNT_8[i] = POPCOUNT_8[i >> 1] + (i & 1);

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_VALUES = new Int8Array(128).fill(-1);
for (let i = 0; i < B64_CHARS.length; i += 1) B64_VALUES[B64_CHARS.charCodeAt(i)] = i;
const PAD = 61; // '='

function b64Value(code: number): number {
  return code < 128 ? B64_VALUES[code] : -1;
}

/** Strict base64 (standard alphabet, padded), without `Buffer` or `atob`; null when malformed. */
export function decodeBase64(text: string): Uint8Array | null {
  if (typeof text !== 'string' || text.length === 0 || text.length % 4 !== 0) return null;
  const pad = text.charCodeAt(text.length - 1) === PAD ? (text.charCodeAt(text.length - 2) === PAD ? 2 : 1) : 0;
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    const last = i + 4 === text.length;
    const v0 = b64Value(text.charCodeAt(i));
    const v1 = b64Value(text.charCodeAt(i + 1));
    const v2 = last && pad === 2 ? 0 : b64Value(text.charCodeAt(i + 2));
    const v3 = last && pad >= 1 ? 0 : b64Value(text.charCodeAt(i + 3));
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[o++] = triple >> 16;
    if (o < out.length) out[o++] = (triple >> 8) & 0xff;
    if (o < out.length) out[o++] = triple & 0xff;
  }
  return out;
}

/** Descriptors from their little-endian base64 form (the anchors' `fp`, the native windows). */
export function decodeFrames(text: string): Uint16Array | null {
  const bytes = decodeBase64(text);
  if (!bytes || bytes.length % 2 !== 0) return null;
  const frames = new Uint16Array(bytes.length / 2);
  for (let i = 0; i < frames.length; i += 1) frames[i] = bytes[2 * i] | (bytes[2 * i + 1] << 8);
  return frames;
}

/** The wire form of descriptors (tests and the eval script build anchors with it). */
export function encodeFrames(frames: Uint16Array): string {
  let out = '';
  const byteAt = (i: number) => (i % 2 === 0 ? frames[i >> 1] & 0xff : frames[i >> 1] >> 8);
  const length = frames.length * 2;
  for (let i = 0; i < length; i += 3) {
    const n = (byteAt(i) << 16) | ((i + 1 < length ? byteAt(i + 1) : 0) << 8) | (i + 2 < length ? byteAt(i + 2) : 0);
    out += B64_CHARS[n >> 18] + B64_CHARS[(n >> 12) & 63];
    out += i + 1 < length ? B64_CHARS[(n >> 6) & 63] : '=';
    out += i + 2 < length ? B64_CHARS[n & 63] : '=';
  }
  return out;
}

const HANN = new Float64Array(DAI_FP_FRAME_SIZE);
for (let n = 0; n < DAI_FP_FRAME_SIZE; n += 1) HANN[n] = 0.5 * (1 - Math.cos((2 * Math.PI * n) / DAI_FP_FRAME_SIZE));

const BIT_REVERSED = new Uint16Array(DAI_FP_FRAME_SIZE);
for (let i = 0, j = 0; i < DAI_FP_FRAME_SIZE; i += 1) {
  BIT_REVERSED[i] = j;
  let bit = DAI_FP_FRAME_SIZE >> 1;
  for (; j & bit; bit >>= 1) j ^= bit;
  j |= bit;
}

/** In-place radix-2 FFT of one frame. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = DAI_FP_FRAME_SIZE;
  for (let i = 0; i < n; i += 1) {
    const j = BIT_REVERSED[i];
    if (j > i) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    for (let k = 0; k < half; k += 1) {
      const angle = (-2 * Math.PI * k) / size;
      const wr = Math.cos(angle);
      const wi = Math.sin(angle);
      for (let a = k; a < n; a += size) {
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

/** The band differences L(b) - L(b + 1) of the frame starting at `offset`. */
function bandDifferences(samples: ArrayLike<number>, offset: number, re: Float64Array, im: Float64Array, out: Float64Array): void {
  for (let i = 0; i < DAI_FP_FRAME_SIZE; i += 1) {
    re[i] = samples[offset + i] * HANN[i];
    im[i] = 0;
  }
  fft(re, im);
  let previous = 0;
  for (let b = 0; b + 1 < DAI_FP_BAND_EDGES.length; b += 1) {
    let energy = 0;
    for (let k = DAI_FP_BAND_EDGES[b]; k < DAI_FP_BAND_EDGES[b + 1]; k += 1) energy += re[k] * re[k] + im[k] * im[k];
    const level = Math.log(energy + LOG_FLOOR);
    if (b > 0) out[b - 1] = previous - level;
    previous = level;
  }
}

/** The reference `dai-fp-v1` descriptors of 8 kHz mono PCM (Node tests, eval and parity). */
export function fingerprintPcm(samples: ArrayLike<number>): Uint16Array {
  const fftFrames = samples.length < DAI_FP_FRAME_SIZE ? 0 : Math.floor((samples.length - DAI_FP_FRAME_SIZE) / DAI_FP_HOP_SIZE) + 1;
  const out = new Uint16Array(Math.max(0, fftFrames - 1));
  const re = new Float64Array(DAI_FP_FRAME_SIZE);
  const im = new Float64Array(DAI_FP_FRAME_SIZE);
  let previous = new Float64Array(DAI_FP_BITS_PER_FRAME);
  let current = new Float64Array(DAI_FP_BITS_PER_FRAME);
  for (let f = 0; f < fftFrames; f += 1) {
    bandDifferences(samples, f * DAI_FP_HOP_SIZE, re, im, current);
    if (f > 0) {
      let word = 0;
      for (let m = 0; m < DAI_FP_BITS_PER_FRAME; m += 1) if (current[m] - previous[m] > 0) word |= 1 << m;
      out[f - 1] = word;
    }
    [previous, current] = [current, previous];
  }
  return out;
}

/** Bits that differ between `anchor[from..to)` and `frames` at `at`, stopping once past `cap`. */
function bitErrors(anchor: Uint16Array, frames: Uint16Array, at: number, from: number, to: number, cap: number): number {
  let errors = 0;
  for (let i = from; i < to; i += 1) {
    const x = anchor[i] ^ frames[at + i];
    errors += POPCOUNT_8[x & 0xff] + POPCOUNT_8[x >> 8];
    if (errors > cap) return errors;
  }
  return errors;
}

/** A place an anchor may sit, with its bit errors (only places within the margin cap are kept). */
export interface AnchorCandidate {
  sec: number;
  errors: number;
}

/**
 * Every place in `frames` (stamped `startSec + k * hop`) where the anchor may start, for starts in
 * [`fromSec`, `toSec`], whose errors stay within the best allowed plus the margin: the only places
 * that can be a match or spoil one (`decideAnchorMatch`).
 */
export function anchorCandidates(
  anchor: Uint16Array,
  frames: Uint16Array,
  startSec: number,
  fromSec: number,
  toSec: number
): AnchorCandidate[] {
  const n = anchor.length;
  const bits = n * DAI_FP_BITS_PER_FRAME;
  const cap = Math.floor(DAI_MATCH_MAX_BER * bits) + Math.ceil(DAI_MATCH_MIN_MARGIN * bits);
  const prefix = Math.min(PREFIX_FRAMES, n);
  const prefixCap = Math.floor(PREFIX_MAX_BER * prefix * DAI_FP_BITS_PER_FRAME);
  const first = Math.max(0, Math.ceil((fromSec - startSec) / DAI_FP_HOP_SEC - 1e-9));
  const last = Math.min(frames.length - n, Math.floor((toSec - startSec) / DAI_FP_HOP_SEC + 1e-9));
  const out: AnchorCandidate[] = [];
  for (let at = first; at <= last; at += 1) {
    const head = bitErrors(anchor, frames, at, 0, prefix, prefixCap);
    if (head > prefixCap) continue;
    const errors = head + bitErrors(anchor, frames, at, prefix, n, cap - head);
    if (errors <= cap) out.push({ sec: startSec + at * DAI_FP_HOP_SEC, errors });
  }
  return out;
}

export interface AnchorMatch {
  sec: number;
  ber: number;
}

/**
 * The anchor's match among all candidates of its search: the best place, if its BER is at most
 * 0.32 and every place more than 2 s away is at least 0.06 worse (a repeated jingle or a silence
 * matches in more than one place, so it is no anchor). Null otherwise.
 */
export function decideAnchorMatch(candidates: readonly AnchorCandidate[], anchorFrames: number): AnchorMatch | null {
  if (candidates.length === 0) return null;
  const bits = anchorFrames * DAI_FP_BITS_PER_FRAME;
  let best = candidates[0];
  for (const c of candidates) if (c.errors < best.errors) best = c;
  if (best.errors > Math.floor(DAI_MATCH_MAX_BER * bits)) return null;
  const marginBits = Math.ceil(DAI_MATCH_MIN_MARGIN * bits);
  for (const c of candidates) {
    if (Math.abs(c.sec - best.sec) > DAI_MATCH_EXCLUDE_SEC && c.errors - best.errors < marginBits) return null;
  }
  return { sec: best.sec, ber: best.errors / bits };
}

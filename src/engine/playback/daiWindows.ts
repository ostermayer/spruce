/**
 * Decoded windows of the listener's file (ADR-047): what the native decoder returns for one window
 * and how the search reads words out of the windows a run has decoded. Pure.
 */

import { DAI_FP_BITS_PER_FRAME, DAI_FP_HOP_SEC, DAI_MATCH_MAX_BER, decodeFrames, decodeQuietMask, FingerprintWords, wordErrors } from './daiFingerprint';

/** What the native decoder returns for one window of the file. */
export interface DecodedWindow {
  /** File time of the first decoded sample. */
  startSec: number;
  /**
   * Descriptors per phase: in phase p of P, descriptor k is at `startSec + (k + p / P) * 0.064`.
   * Phase 0 is the window's own grid; one phase is a valid window too.
   */
  phases: Uint16Array[];
  /** Per phase, 1 for a quiet word (master silence, dither): its bits are noise. */
  quiet?: Uint8Array[];
  /** The audio track's length as the decoder measured it. */
  fileDurationSec: number;
}

/** A run of the listener's words, with which of them are quiet. */
export interface WordRun {
  words: Uint16Array;
  quiet: Uint8Array;
}

/** The listener's words just before and just after an anchor, read from one window. */
export interface EdgeRuns {
  before: WordRun;
  after: WordRun;
}

/** How far from where it was found an anchor is looked for again in the window its edge words come from. */
export const LOCATE_SEC = 1;

export const phaseStep = (w: DecodedWindow) => DAI_FP_HOP_SEC / w.phases.length;

/** The last anchor start a window covers whole, on its phase 0. */
export function lastStartIn(w: DecodedWindow, anchorFrames: number): number {
  return w.startSec + (w.phases[0].length - anchorFrames) * DAI_FP_HOP_SEC;
}

export function isWindow(raw: DecodedWindow): boolean {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    Array.isArray(raw.phases) &&
    raw.phases.length > 0 &&
    raw.phases.every((p) => p instanceof Uint16Array) &&
    Number.isFinite(raw.startSec) &&
    raw.startSec >= 0 &&
    Number.isFinite(raw.fileDurationSec) &&
    raw.fileDurationSec > 0
  );
}

/** Phase p's quiet mask: the window's own, else the one its reference words carry, else none quiet. */
function quietOf(w: DecodedWindow, p: number): Uint8Array {
  const mask = w.quiet?.[p] ?? (w.phases[p] as FingerprintWords).quiet;
  return mask && mask.length === w.phases[p].length ? mask : new Uint8Array(w.phases[p].length);
}

/** Bits that differ between the anchor and `frames` at `k`. */
function errorsAt(anchor: Uint16Array, frames: Uint16Array, k: number): number {
  let errors = 0;
  for (let i = 0; i < anchor.length; i += 1) errors += wordErrors(anchor[i], frames[k + i]);
  return errors;
}

/**
 * The words around an anchor in one window: the anchor is found again in it within 1 s of
 * `anchorSec` (a window's clock may sit a little off another's: the gate's per-window decoder
 * drifted up to 0.9 s), and the runs are read from that place, so the edge words and the anchor
 * always share one clock. `before` and `after` are counts; `partialAfter` allows fewer after it
 * (the window reached the file's end). Null when the window does not hold them or the anchor.
 */
export function runsAround(
  w: DecodedWindow,
  anchor: Uint16Array,
  anchorSec: number,
  before: number,
  after: number,
  partialAfter = false
): EdgeRuns | null {
  const reach = Math.round(LOCATE_SEC / DAI_FP_HOP_SEC);
  let best: { p: number; k: number; errors: number } | undefined;
  w.phases.forEach((frames, p) => {
    const k0 = Math.round((anchorSec - (w.startSec + p * phaseStep(w))) / DAI_FP_HOP_SEC);
    for (let k = k0 - reach; k <= k0 + reach; k += 1) {
      const room = frames.length - k - anchor.length;
      if (k - before < 0 || room < (partialAfter ? 0 : after)) continue;
      const errors = errorsAt(anchor, frames, k);
      if (!best || errors < best.errors) best = { p, k, errors };
    }
  });
  if (!best || best.errors > Math.floor(DAI_MATCH_MAX_BER * anchor.length * DAI_FP_BITS_PER_FRAME)) return null;
  const { p, k } = best;
  const frames = w.phases[p];
  const quiet = quietOf(w, p);
  const end = Math.min(frames.length, k + anchor.length + after);
  return {
    before: { words: frames.subarray(k - before, k), quiet: quiet.subarray(k - before, k) },
    after: { words: frames.subarray(k + anchor.length, end), quiet: quiet.subarray(k + anchor.length, end) },
  };
}

/** A native window (`modules/spruce-audio-align`) as a decoded window; throws when malformed. */
export function decodedWindowFrom(raw: { startSec: number; phases: string[]; quiet?: string[]; fileDurationSec: number }): DecodedWindow {
  const phases = raw.phases.map((text) => (text === '' ? new Uint16Array(0) : decodeFrames(text)));
  if (phases.length === 0 || phases.some((p) => p === null)) throw new Error('Malformed fingerprint window.');
  const words = phases as Uint16Array[];
  const quiet = raw.quiet?.map((text, p) => decodeQuietMask(text, words[p]?.length ?? -1));
  if (quiet && (quiet.length !== words.length || quiet.some((q) => q === null))) throw new Error('Malformed quiet mask.');
  return { startSec: raw.startSec, phases: words, ...(quiet ? { quiet: quiet as Uint8Array[] } : {}), fileDurationSec: raw.fileDurationSec };
}

/**
 * Finds anchors in the listener's file one search window at a time, decoding only what a search
 * needs (ADR-047): the file is read in tiles of at most 120 s through the native decoder, each
 * tile once per run. A search reads its whole window before it decides (review: a match accepted
 * at the first tile missed an equally good place in a later one, which the margin rule must see),
 * but for a block's start anchor (`firstPlace`): it may stop at the first acceptable place once
 * every place before it and 2 s after it was read. A start anchor bounds the ad before it, so a
 * later rival can only mean the block starts later than taken: the ad is skipped short, never show
 * (the block's other anchors then find their places, or the block does not count). An end, `both`
 * or checkpoint anchor bounds what comes after it, so a rival anywhere in its window counts.
 * Each tile is fingerprinted at two phases, 32 ms apart: a DAI splice lands anywhere inside a
 * 64 ms hop, and half a hop off the server's grid an anchor reads at a bit error rate near the
 * 0.32 limit (a second phase brings the worst case to about 0.21; the server's ADR-047).
 *
 * Budgets: every decode reserves its window plus the decoder's warm-up against 900 s of audio
 * before it starts; the wall clock (3 s) goes to the decoder as its deadline, a decode that does
 * not answer by then is abandoned, and the clock and the caller's stop are checked again after
 * every decode. Pure: the decoder, the clock and the stop are injected.
 */

import {
  AnchorCandidate,
  AnchorMatch,
  anchorCandidates,
  DAI_FP_FRAME_SIZE,
  DAI_FP_HOP_SEC,
  DAI_FP_SAMPLE_RATE,
  DAI_MATCH_EXCLUDE_SEC,
  decideAnchorMatch,
  decodeFrames,
} from './daiFingerprint';

export const DAI_MAX_DECODED_SEC = 900;
export const DAI_MAX_WALL_MS = 3000;
export const DAI_TILE_SEC = 120;
/** Phases each window is fingerprinted at: 0 and 32 ms. */
export const DAI_SEARCH_PHASES = 2;
/** Audio a decoder reads before a window so its codec and filter settle (Android: 300 ms). */
export const DAI_DECODER_WARMUP_SEC = 0.3;
/** How long past its deadline a decode may take before the run stops waiting for it. */
const ABANDON_AFTER_MS = 250;

/** What the native decoder returns for one window of the file. */
export interface DecodedWindow {
  /** File time of the first decoded sample. */
  startSec: number;
  /**
   * Descriptors per phase: in phase p of P, descriptor k is at `startSec + (k + p / P) * 0.064`.
   * Phase 0 is the window's own grid; one phase is a valid window too.
   */
  phases: Uint16Array[];
  /** The audio track's length as the decoder measured it. */
  fileDurationSec: number;
}

/** Decodes `durationSec` from `startSec`, giving up after `deadlineMs`. */
export type DecodeWindow = (startSec: number, durationSec: number, deadlineMs: number) => Promise<DecodedWindow>;

export type DaiFailReason = 'decode' | 'budget' | 'timeout' | 'cancelled';

/** Ends a run early; the run then changes nothing (the 1.0.3 rule stays). */
export class DaiAlignStop extends Error {
  constructor(readonly reason: DaiFailReason) {
    super(`DAI alignment stopped: ${reason}`);
  }
}

export interface DaiSearchDeps {
  decode: DecodeWindow;
  now: () => number;
  /** True once the run must stop (cancelled): checked before and after every decode. */
  shouldStop?: () => boolean;
  maxDecodedSec?: number;
  maxWallMs?: number;
}

/** The last anchor start a window's search may reach: a number, or one known once the file's length is. */
export type SearchUpper = number | ((fileSec: number) => number);

export interface DaiWindowSearch {
  /**
   * The anchor's match for starts in [fromSec, upper], or null. `firstPlace`: may settle at the
   * first acceptable place with everything before it read (a start anchor). Throws `DaiAlignStop`.
   */
  find(anchor: Uint16Array, fromSec: number, upper: SearchUpper, firstPlace?: boolean): Promise<AnchorMatch | null>;
  /**
   * `count` descriptors from `sec` (edge words), on the grid of a window already read nearest to
   * it, else from one more decode; fewer at the file's end, none once the decode budget is spent.
   */
  wordsAt(sec: number, count: number): Promise<Uint16Array>;
  /** Throws when the run must stop or ran out of time: checked before a result is kept. */
  checkpoint(): void;
  /** The audio's length, once the first window was decoded (0 before). */
  fileDurationSec(): number;
  decodedSec(): number;
  elapsedMs(): number;
}

const EPSILON = 1e-6;
/** A window of D seconds holds D / 0.064 - 2 descriptors: each tile asks for this much more. */
const TILE_PAD_SEC = (2 * DAI_FP_FRAME_SIZE) / DAI_FP_SAMPLE_RATE;

/** The last anchor start a window covers whole, on its phase 0. */
function lastStartIn(w: DecodedWindow, anchorFrames: number): number {
  return w.startSec + (w.phases[0].length - anchorFrames) * DAI_FP_HOP_SEC;
}

const phaseStep = (w: DecodedWindow) => DAI_FP_HOP_SEC / w.phases.length;

function isWindow(raw: DecodedWindow): boolean {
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

/** The decode, or a timeout once it ran `ms` without answering (it is then left behind). */
function withinMs<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DaiAlignStop('timeout')), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export function createWindowSearch(deps: DaiSearchDeps): DaiWindowSearch {
  const maxDecodedSec = deps.maxDecodedSec ?? DAI_MAX_DECODED_SEC;
  const maxWallMs = deps.maxWallMs ?? DAI_MAX_WALL_MS;
  const startedAt = deps.now();
  const windows: DecodedWindow[] = [];
  let decodedSec = 0;
  let fileSec = 0;

  const leftMs = () => maxWallMs - (deps.now() - startedAt);
  const checkpoint = () => {
    if (deps.shouldStop?.()) throw new DaiAlignStop('cancelled');
    if (leftMs() < 0) throw new DaiAlignStop('timeout');
  };

  const decodeTile = async (fromSec: number, untilSec: number): Promise<DecodedWindow> => {
    checkpoint();
    // On the hop grid, so every tile's frames share one phase.
    const startSec = Math.floor(fromSec / DAI_FP_HOP_SEC + EPSILON) * DAI_FP_HOP_SEC;
    const endSec = Math.min(untilSec + TILE_PAD_SEC, startSec + DAI_TILE_SEC + TILE_PAD_SEC, fileSec > 0 ? fileSec : Infinity);
    const durationSec = Math.max(endSec - startSec, DAI_FP_HOP_SEC);
    // Reserved whole before it starts: the window and the decoder's warm-up.
    const cost = durationSec + DAI_DECODER_WARMUP_SEC;
    if (decodedSec + cost > maxDecodedSec) throw new DaiAlignStop('budget');
    decodedSec += cost;
    const deadlineMs = leftMs();
    let w: DecodedWindow;
    try {
      w = await withinMs(deps.decode(startSec, durationSec, deadlineMs), deadlineMs + ABANDON_AFTER_MS);
    } catch (err) {
      throw err instanceof DaiAlignStop ? err : new DaiAlignStop('decode');
    }
    checkpoint();
    if (!isWindow(w) || Math.abs(w.startSec - startSec) > 1) throw new DaiAlignStop('decode');
    fileSec = w.fileDurationSec;
    windows.push(w);
    return w;
  };

  const cachedWindowFor = (startSec: number, anchorFrames: number): DecodedWindow | undefined =>
    windows.find((w) => w.startSec <= startSec + EPSILON && lastStartIn(w, anchorFrames) >= startSec - EPSILON);

  const find = async (anchor: Uint16Array, fromSec: number, upper: SearchUpper, firstPlace = false): Promise<AnchorMatch | null> => {
    const n = anchor.length;
    const anchorSec = n * DAI_FP_HOP_SEC;
    const candidates: AnchorCandidate[] = [];
    let cursor = Math.max(0, fromSec);
    for (;;) {
      const toSec = typeof upper === 'number' ? upper : upper(fileSec);
      const lastStart = fileSec > 0 ? Math.min(toSec, fileSec - anchorSec) : toSec;
      if (cursor > lastStart + EPSILON) break;
      const w = cachedWindowFor(cursor, n) ?? (await decodeTile(cursor, lastStart + anchorSec));
      const coveredTo = lastStartIn(w, n);
      if (w.startSec > cursor + DAI_FP_HOP_SEC) throw new DaiAlignStop('decode');
      // A window that starts in place but ends short met the file's real end (a decoder's
      // length can be an estimate): the range ends there.
      if (coveredTo < cursor - EPSILON) break;
      const step = phaseStep(w);
      w.phases.forEach((frames, p) => {
        const phaseStart = w.startSec + p * step;
        candidates.push(...anchorCandidates(anchor, frames, phaseStart, cursor, Math.min(lastStart, coveredTo + p * step)));
      });
      // The next tile starts where this one's phase 0 ended: its later phases' places follow on.
      cursor = coveredTo + step;
      // Every place before it and within 2 s after it read: a later rival is more than 2 s on.
      const settled = firstPlace ? decideAnchorMatch(candidates, n) : null;
      if (settled && settled.sec < coveredTo - DAI_MATCH_EXCLUDE_SEC) break;
    }
    checkpoint();
    return decideAnchorMatch(candidates, n);
  };

  /** The held run of `count` words nearest `sec`'s grid (`partial`: fewer at a window's end too). */
  const heldWords = (sec: number, count: number, partial: boolean): Uint16Array | undefined => {
    let best: Uint16Array | undefined;
    let bestOffset = Infinity;
    for (const w of windows) {
      w.phases.forEach((frames, p) => {
        const phaseStart = w.startSec + p * phaseStep(w);
        const k = Math.round((sec - phaseStart) / DAI_FP_HOP_SEC);
        const offset = Math.abs(phaseStart + k * DAI_FP_HOP_SEC - sec);
        const n = Math.min(count, frames.length - k);
        if (k < 0 || n <= 0 || (n < count && !partial) || offset >= bestOffset) return;
        best = frames.subarray(k, k + n);
        bestOffset = offset;
      });
    }
    return best;
  };

  const wordsAt = async (sec: number, count: number): Promise<Uint16Array> => {
    const held = heldWords(sec, count, false);
    if (held) return held;
    try {
      await decodeTile(Math.max(0, sec - DAI_FP_HOP_SEC), sec + (count + 1) * DAI_FP_HOP_SEC);
    } catch (err) {
      // Out of decode budget: the edge keeps its margin rule; any other stop ends the run.
      if (err instanceof DaiAlignStop && err.reason === 'budget') return new Uint16Array(0);
      throw err;
    }
    return heldWords(sec, count, false) ?? heldWords(sec, count, true) ?? new Uint16Array(0);
  };

  return {
    find,
    wordsAt,
    checkpoint,
    fileDurationSec: () => fileSec,
    decodedSec: () => decodedSec,
    elapsedMs: () => deps.now() - startedAt,
  };
}

/** A native window (`modules/spruce-audio-align`) as a decoded window; throws when malformed. */
export function decodedWindowFrom(raw: { startSec: number; phases: string[]; fileDurationSec: number }): DecodedWindow {
  const phases = raw.phases.map((text) => (text === '' ? new Uint16Array(0) : decodeFrames(text)));
  if (phases.length === 0 || phases.some((p) => p === null)) throw new Error('Malformed fingerprint window.');
  return { startSec: raw.startSec, phases: phases as Uint16Array[], fileDurationSec: raw.fileDurationSec };
}

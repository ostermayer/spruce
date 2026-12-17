/**
 * Finds anchors in the listener's file one search window at a time, decoding only what a search
 * needs (ADR-049): the file is read in tiles through the native decoder, each tile once per run.
 * A search reads its whole window before it decides (review: a match accepted at the first tile
 * missed an equally good place in a later one, which the margin rule must see), but for a block's
 * start anchor (`firstPlace`): it may stop at the first acceptable place once every place before it
 * and 2 s after it was read. A start anchor bounds the ad before it, so a later rival can only
 * mean the block starts later than taken: the ad is skipped short, never show (the block's other
 * anchors then find their places, or the block does not count). An end, `both` or checkpoint
 * anchor bounds what comes after it, so a rival anywhere in its window counts.
 *
 * Tiles: a whole-window search reads tiles of up to 240 s. A start anchor's search starts with a
 * tile that reaches where the server's own cut puts it (`hintSec`: the listener's break as long as
 * the server's) and 20 s more, at least 120 s, then reads 120 s tiles: a 2.5-minute pod costs about
 * its own length, not two tiles past it (the real-cuts gate: Omny/Triton pods ran out of the 900 s
 * budget), and a break much longer than the server's costs no more than before. Each
 * tile is fingerprinted at two phases, 32 ms apart: a DAI splice lands anywhere inside a 64 ms hop.
 *
 * Budgets: every decode reserves its window plus the decoder's warm-up against 900 s of audio
 * before it starts; the wall clock (3 s) goes to the decoder as its deadline, a decode that does
 * not answer by then is abandoned (and the native work cancelled), and the clock and the caller's
 * stop are checked again after every decode. A native timeout or cancel stays one. Pure: the
 * decoder, the clock and the stop are injected.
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
} from './daiFingerprint';
import { DecodedWindow, EdgeRuns, isWindow, lastStartIn, LOCATE_SEC, phaseStep, runsAround } from './daiWindows';

export { decodedWindowFrom } from './daiWindows';
export type { DecodedWindow, EdgeRuns, WordRun } from './daiWindows';

export const DAI_MAX_DECODED_SEC = 900;
export const DAI_MAX_WALL_MS = 3000;
/** The longest tile (a whole-window search's), and a start anchor's tiles after its first. */
export const DAI_MAX_TILE_SEC = 240;
export const DAI_TILE_SEC = 120;
/** A start anchor's first tile reaches this far past where the server's cut puts it. */
const HINT_SLACK_SEC = 20;
/** Phases each window is fingerprinted at: 0 and 32 ms. */
export const DAI_SEARCH_PHASES = 2;
/**
 * Audio a decoder reads before a window so its codec and filter settle (Android: 300 ms from the
 * MP3 frame that holds that point, so up to one frame, 36 ms, more).
 */
export const DAI_DECODER_WARMUP_SEC = 0.34;
/** How long past its deadline a decode may take before the run stops waiting for it. */
const ABANDON_AFTER_MS = 250;
/** The native module's error codes for a window it stopped (`modules/spruce-audio-align`). */
const NATIVE_STOP_REASONS: Record<string, DaiFailReason> = {
  ERR_AUDIO_WINDOW_TIMEOUT: 'timeout',
  ERR_AUDIO_WINDOW_CANCELLED: 'cancelled',
};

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
  /** A decode was abandoned past its deadline: stop the native work it left running. */
  abandon?: () => void;
  maxDecodedSec?: number;
  maxWallMs?: number;
}

/** The last anchor start a window's search may reach: a number, or one known once the file's length is. */
export type SearchUpper = number | ((fileSec: number) => number);

export interface FindOptions {
  /** May settle at the first acceptable place with everything before it read (a start anchor). */
  firstPlace?: boolean;
  /** Where the server's own cut puts the anchor: sizes a start anchor's first tile. */
  hintSec?: number;
  /** Read this much more past the window's last anchor (its edge words), in the same tile. */
  tailSec?: number;
}

export interface DaiWindowSearch {
  /** The anchor's match for starts in [fromSec, upper], or null. Throws `DaiAlignStop`. */
  find(anchor: Uint16Array, fromSec: number, upper: SearchUpper, options?: FindOptions): Promise<AnchorMatch | null>;
  /**
   * The listener's `before` words before an anchor found at `anchorSec` and `after` words after it
   * (edge words), from one window that holds the anchor too: one already read, else one more
   * decode. Fewer after it only at the file's end; null when they cannot be read (the decode
   * budget is spent, or the anchor is not in that window).
   */
  edgeRuns(anchor: Uint16Array, anchorSec: number, before: number, after: number): Promise<EdgeRuns | null>;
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

/** The decode, or a timeout once it ran `ms` without answering (it is then left behind, observed). */
function withinMs<T>(work: Promise<T>, ms: number, onAbandon?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => {});
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onAbandon?.();
      reject(new DaiAlignStop('timeout'));
    }, ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** A failed decode's reason: a native stop stays a stop; anything else is a decode error. */
function stopReason(err: unknown): DaiFailReason {
  if (err instanceof DaiAlignStop) return err.reason;
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return (typeof code === 'string' && NATIVE_STOP_REASONS[code]) || 'decode';
}

/** A start anchor's first tile: to where the server's cut puts it and HINT_SLACK_SEC more, 120 s at least. */
function firstTileSec(cursor: number, anchorSec: number, options: FindOptions): number {
  if (!options.firstPlace || options.hintSec === undefined) return DAI_MAX_TILE_SEC;
  const reach = options.hintSec + anchorSec + DAI_MATCH_EXCLUDE_SEC + HINT_SLACK_SEC - cursor;
  return Math.min(DAI_MAX_TILE_SEC, Math.max(DAI_TILE_SEC, reach));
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

  const decodeTile = async (fromSec: number, untilSec: number, tileSec: number): Promise<DecodedWindow> => {
    checkpoint();
    // On the hop grid, so every tile's frames share one phase.
    const startSec = Math.floor(fromSec / DAI_FP_HOP_SEC + EPSILON) * DAI_FP_HOP_SEC;
    const endSec = Math.min(untilSec + TILE_PAD_SEC, startSec + tileSec + TILE_PAD_SEC, fileSec > 0 ? fileSec : Infinity);
    const durationSec = Math.max(endSec - startSec, DAI_FP_HOP_SEC);
    // Reserved whole before it starts: the window and the decoder's warm-up.
    const cost = durationSec + DAI_DECODER_WARMUP_SEC;
    if (decodedSec + cost > maxDecodedSec) throw new DaiAlignStop('budget');
    decodedSec += cost;
    const deadlineMs = leftMs();
    let w: DecodedWindow;
    try {
      w = await withinMs(deps.decode(startSec, durationSec, deadlineMs), deadlineMs + ABANDON_AFTER_MS, deps.abandon);
    } catch (err) {
      // A stop or the clock first: a native error the stop caused is the stop.
      checkpoint();
      throw new DaiAlignStop(stopReason(err));
    }
    checkpoint();
    if (!isWindow(w) || Math.abs(w.startSec - startSec) > 1) throw new DaiAlignStop('decode');
    fileSec = w.fileDurationSec;
    windows.push(w);
    return w;
  };

  const cachedWindowFor = (startSec: number, anchorFrames: number): DecodedWindow | undefined =>
    windows.find((w) => w.startSec <= startSec + EPSILON && lastStartIn(w, anchorFrames) >= startSec - EPSILON);

  const find = async (anchor: Uint16Array, fromSec: number, upper: SearchUpper, options: FindOptions = {}): Promise<AnchorMatch | null> => {
    const n = anchor.length;
    const anchorSec = n * DAI_FP_HOP_SEC;
    const candidates: AnchorCandidate[] = [];
    let cursor = Math.max(0, fromSec);
    let tileSec = firstTileSec(cursor, anchorSec, options);
    for (;;) {
      const toSec = typeof upper === 'number' ? upper : upper(fileSec);
      const lastStart = fileSec > 0 ? Math.min(toSec, fileSec - anchorSec) : toSec;
      if (cursor > lastStart + EPSILON) break;
      let w = cachedWindowFor(cursor, n);
      if (!w) {
        w = await decodeTile(cursor, lastStart + anchorSec + (options.tailSec ?? 0), tileSec);
        if (options.firstPlace) tileSec = DAI_TILE_SEC;
      }
      const coveredTo = lastStartIn(w, n);
      if (w.startSec > cursor + DAI_FP_HOP_SEC) throw new DaiAlignStop('decode');
      // A window that starts in place but ends short met the file's real end (a decoder's
      // length can be an estimate): the range ends there.
      if (coveredTo < cursor - EPSILON) break;
      const step = phaseStep(w);
      const window = w;
      window.phases.forEach((frames, p) => {
        const phaseStart = window.startSec + p * step;
        candidates.push(...anchorCandidates(anchor, frames, phaseStart, cursor, Math.min(lastStart, coveredTo + p * step)));
      });
      // The next tile starts where this one's phase 0 ended: its later phases' places follow on.
      cursor = coveredTo + step;
      // Every place before it and within 2 s after it read: a later rival is more than 2 s on.
      const settled = options.firstPlace ? decideAnchorMatch(candidates, n) : null;
      if (settled && settled.sec < coveredTo - DAI_MATCH_EXCLUDE_SEC) break;
    }
    checkpoint();
    return decideAnchorMatch(candidates, n);
  };

  const edgeRuns = async (anchor: Uint16Array, anchorSec: number, before: number, after: number): Promise<EdgeRuns | null> => {
    for (const w of windows) {
      // A window that reaches the file's end holds all the words there are after the anchor.
      const atFileEnd = w.startSec + (w.phases[0].length + 3) * DAI_FP_HOP_SEC >= fileSec;
      const held = runsAround(w, anchor, anchorSec, before, after, atFileEnd);
      if (held) return held;
    }
    const fromSec = Math.max(0, anchorSec - before * DAI_FP_HOP_SEC - LOCATE_SEC);
    const untilSec = anchorSec + (anchor.length + after) * DAI_FP_HOP_SEC + LOCATE_SEC;
    let w: DecodedWindow;
    try {
      w = await decodeTile(fromSec, untilSec, DAI_MAX_TILE_SEC);
    } catch (err) {
      // Out of decode budget: no words, so the edge stays unsure; any other stop ends the run.
      if (err instanceof DaiAlignStop && err.reason === 'budget') return null;
      throw err;
    }
    // A window that ends short of what was asked met the file's end: fewer words after the anchor.
    const reachedEnd = w.startSec + (w.phases[0].length + 2) * DAI_FP_HOP_SEC < untilSec - LOCATE_SEC;
    return runsAround(w, anchor, anchorSec, before, after, reachedEnd);
  };

  return {
    find,
    edgeRuns,
    checkpoint,
    fileDurationSec: () => fileSec,
    decodedSec: () => decodedSec,
    elapsedMs: () => deps.now() - startedAt,
  };
}

/**
 * Finds anchors in the listener's file one search window at a time, decoding only what a search
 * needs (ADR-047): the file is read in tiles of at most 60 s through the native decoder, each tile
 * once per run, and a search stops at the first tile that settles the match. Each tile is
 * fingerprinted at two phases, 32 ms apart: a DAI splice lands anywhere inside a 64 ms hop, and
 * half a hop off the server's grid an anchor reads at a bit error rate near the 0.32 limit (a
 * second phase brings the worst case to about 0.21; the server's ADR-047). Every decode counts
 * against the run's budgets (900 s of audio, 3 s of wall clock); the run stops when the caller
 * says so (the file deleted, the app suspended). Pure: the decoder and the clock are injected.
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
export const DAI_TILE_SEC = 60;
/** Phases each window is fingerprinted at: 0 and 32 ms. */
export const DAI_SEARCH_PHASES = 2;

/** What the native decoder returns for one window of the file. */
export interface DecodedWindow {
  /** File time of the first decoded sample. */
  startSec: number;
  /**
   * Descriptors per phase: in phase p of P, descriptor k is at `startSec + (k + p / P) * 0.064`.
   * Phase 0 is the window's own grid; one phase is a valid window too.
   */
  phases: Uint16Array[];
  /** The whole file's length as the decoder measured it. */
  fileDurationSec: number;
}

export type DecodeWindow = (startSec: number, durationSec: number) => Promise<DecodedWindow>;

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
  /** True once the run must stop (cancelled): checked before every decode. */
  shouldStop?: () => boolean;
  maxDecodedSec?: number;
  maxWallMs?: number;
}

export interface DaiWindowSearch {
  /** The anchor's match for starts in [fromSec, toSec], or null. Throws `DaiAlignStop`. */
  find(anchor: Uint16Array, fromSec: number, toSec: number): Promise<AnchorMatch | null>;
  /** The file's length, once the first window was decoded (0 before). */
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

export function createWindowSearch(deps: DaiSearchDeps): DaiWindowSearch {
  const maxDecodedSec = deps.maxDecodedSec ?? DAI_MAX_DECODED_SEC;
  const maxWallMs = deps.maxWallMs ?? DAI_MAX_WALL_MS;
  const startedAt = deps.now();
  const windows: DecodedWindow[] = [];
  let decodedSec = 0;
  let fileSec = 0;

  const checkClock = () => {
    if (deps.now() - startedAt > maxWallMs) throw new DaiAlignStop('timeout');
  };

  const decodeTile = async (fromSec: number, untilSec: number): Promise<DecodedWindow> => {
    if (deps.shouldStop?.()) throw new DaiAlignStop('cancelled');
    checkClock();
    // On the hop grid, so every tile's frames share one phase.
    const startSec = Math.floor(fromSec / DAI_FP_HOP_SEC + EPSILON) * DAI_FP_HOP_SEC;
    const endSec = Math.min(untilSec + TILE_PAD_SEC, startSec + DAI_TILE_SEC + TILE_PAD_SEC, fileSec > 0 ? fileSec : Infinity);
    const durationSec = Math.max(endSec - startSec, DAI_FP_HOP_SEC);
    if (decodedSec + durationSec > maxDecodedSec) throw new DaiAlignStop('budget');
    let w: DecodedWindow;
    try {
      w = await deps.decode(startSec, durationSec);
    } catch {
      throw new DaiAlignStop('decode');
    }
    if (!isWindow(w) || Math.abs(w.startSec - startSec) > 1) throw new DaiAlignStop('decode');
    decodedSec += w.phases[0].length * DAI_FP_HOP_SEC;
    fileSec = w.fileDurationSec;
    windows.push(w);
    return w;
  };

  const cachedWindowFor = (startSec: number, anchorFrames: number): DecodedWindow | undefined =>
    windows.find((w) => w.startSec <= startSec + EPSILON && lastStartIn(w, anchorFrames) >= startSec - EPSILON);

  const find = async (anchor: Uint16Array, fromSec: number, toSec: number): Promise<AnchorMatch | null> => {
    const n = anchor.length;
    const anchorSec = n * DAI_FP_HOP_SEC;
    const candidates: AnchorCandidate[] = [];
    let cursor = Math.max(0, fromSec);
    for (;;) {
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
      checkClock();
      const match = decideAnchorMatch(candidates, n);
      // Settled when the best place cannot have a better neighbour in the next tile.
      if (match && match.sec < coveredTo - DAI_MATCH_EXCLUDE_SEC) return match;
      // The next tile starts where this one's phase 0 ended: its later phases' places follow on.
      cursor = coveredTo + step;
    }
    return decideAnchorMatch(candidates, n);
  };

  return {
    find,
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

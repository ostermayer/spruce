/** A run owns its scratch space. A cancelled or failed run can publish no partial verdict. */
import { DAI_ANCHOR_WORDS } from './daiAnchors';
import { DAI_FP_HOP_SEC as H } from './daiFingerprint';
import { DaiAlignStop, DAI_DECODER_WARMUP_SEC, DecodeWindow } from './daiSearch';
import { DecodedWindow, isWindow } from './daiWindows';

export interface Span { startSec: number; endSec: number }

export interface ServerAdSpan extends Span {
  sponsor?: string;
}

export interface ReferenceTrack {
  words: Uint16Array;
  quiet: Uint8Array;
  active: Uint8Array;
  /** The server's measured ad-timeline length (clock for `ads` and `possibleAds`). */
  durationSec: number;
  /** Exact decoded fingerprint track length (`sampleCount / 8000`); defaults to `durationSec`. */
  trackDurationSec?: number;
  ads: readonly ServerAdSpan[];
  possibleAds: readonly Span[];
}

export interface InsertionEvidenceInput {
  reader: TrackReader;
  raw: Readonly<Span>;
  trimmed: Readonly<Span>;
}

export interface TrackAnchorScanRequest {
  k: number;
  probePhases: readonly Uint16Array[];
  probeQuiet: readonly Uint8Array[];
  firstR: number;
  lastR: number;
  veto: boolean;
  hintR: number;
  deadlineMs: number;
}

export interface TrackAnchorScanHit {
  p: number;
  r: number;
  errors: number;
}

export interface TrackGapVetoRequest {
  gapPhases: readonly Uint16Array[];
  gapQuiet: readonly Uint8Array[];
  deadlineMs: number;
}

export interface TrackAnchorScanner {
  scan(req: TrackAnchorScanRequest): Promise<TrackAnchorScanHit | null>;
  vetoGap?(req: TrackGapVetoRequest): Promise<boolean>;
  release(): void;
}

export interface TrackInput {
  reference: ReferenceTrack;
  decode: DecodeWindow;
  maxDecodedSec: number;
  maxWallMs: number;
  now: () => number;
  shouldStop: () => boolean;
  abandon?: () => void;
  /** A scheduler may yield to playback between batches of candidate starts. */
  yieldTurn?: () => Promise<void>;
  /** Optional native Hamming scanner opened once per job (pure-TS fallback when absent). */
  openScanner?: (ref: ReferenceTrack, refEligible: Uint8Array) => Promise<TrackAnchorScanner | null>;
  /** Minimum scan width in words before dispatching to `openScanner` (default 256). */
  nativeScanMinRange?: number;
  /** Legacy/test boolean hook for Tier B; receives the untrimmed reliable insertion. */
  adEvidence?: (insertion: Readonly<Span>) => boolean;
  /** Tier B async verifier: returns confirmed auto-skip sub-spans strictly inside `trimmed`. */
  verifyInsertionAds?: (input: InsertionEvidenceInput) => Promise<Span[]>;
}

export const DAI_EDGE_SNAP_SEC = 0.5;
export const DAI_MAX_CLOCK_GAP_SEC = 1;
const MAX_REFERENCE_SEC = 5 * 3600;
const MAX_LISTENER_SEC = 6 * 3600;
/** ~76.8 s per contiguous fresh tile: covers an entire 60 s refined interval + anchor in one decode call. */
const TILE_WORDS = 1200;
const MAX_SINGLE_TILE_WORDS = 1600;
const TURN_MS = 3;
/** Grace past native deadline before JS abandons the decode (matches `daiSearch.ts`). */
const ABANDON_AFTER_MS = 250;
/** Max tolerated native seek offset from requested `startSec` (covers MP3/AAC packet framing). */
const MAX_START_DRIFT_SEC = 0.5;
const DRIFT_LEAD_WORDS = Math.ceil(MAX_START_DRIFT_SEC / H);
const DURATION_EPSILON_SEC = 0.05;
// Two extra hops for the FFT, half a hop for phase one and headroom for decoder rounding.
const PAD_HOPS = 5;
const EPSILON = 1e-6;
const ACTIVE_SHARE = 0.6;
const MIN_REF_DISTINCT = 32;

function validSpans(spans: readonly Span[], duration: number) {
  return Array.isArray(spans) && spans.every(({ startSec, endSec }, i) =>
    Number.isFinite(startSec) && Number.isFinite(endSec) &&
    startSec >= 0 && endSec > startSec && endSec <= duration + DAI_EDGE_SNAP_SEC + EPSILON &&
    (!i || spans[i - 1].startSec <= startSec)
  );
}

/**
 * Normalizes server confirmed ad slots to `[0, durationSec]`: clamps whole-second rounding
 * (`sanitizeAdSegments` rounds to nearest second), snaps outer residues within `DAI_EDGE_SNAP_SEC`
 * (`daiAnchors.mjs`), and joins touching/overlapping spots without absorbing any positive island.
 */
function confirmedSlots(ads: readonly ServerAdSpan[], durationSec: number): ServerAdSpan[] {
  const slots: ServerAdSpan[] = [];
  for (const raw of ads) {
    let startSec = Math.max(0, raw.startSec);
    let endSec = Math.min(durationSec, raw.endSec);
    if (endSec <= startSec) continue;
    if (startSec <= DAI_EDGE_SNAP_SEC) startSec = 0;
    if (endSec >= durationSec - DAI_EDGE_SNAP_SEC) endSec = durationSec;
    const previous = slots[slots.length - 1];
    if (previous && previous.endSec >= startSec) {
      previous.endSec = Math.max(previous.endSec, endSec);
      if (previous.sponsor !== raw.sponsor) delete previous.sponsor;
    } else {
      slots.push({ startSec, endSec, ...(raw.sponsor ? { sponsor: raw.sponsor } : {}) });
    }
  }
  return slots;
}

function clampPossible(spans: readonly Span[], durationSec: number): Span[] {
  const out: Span[] = [];
  for (const s of spans) {
    const startSec = Math.max(0, s.startSec);
    const endSec = Math.min(durationSec, s.endSec);
    if (endSec > startSec) out.push({ startSec, endSec });
  }
  return out;
}

function validate(input: TrackInput) {
  const { words, active, quiet, durationSec, trackDurationSec, ads, possibleAds } = input.reference;
  const trackSec = trackDurationSec ?? durationSec;
  const limits = [durationSec, trackSec, input.maxWallMs, input.maxDecodedSec];
  const expectedWords = Math.floor(trackSec / H + EPSILON);
  if (!limits.every(n => Number.isFinite(n) && n > 0) ||
      durationSec > MAX_REFERENCE_SEC || trackSec > MAX_REFERENCE_SEC ||
      Math.abs(trackSec - durationSec) > DAI_MAX_CLOCK_GAP_SEC + EPSILON ||
      !(words instanceof Uint16Array) || !(active instanceof Uint8Array) || !(quiet instanceof Uint8Array) ||
      words.length < DAI_ANCHOR_WORDS ||
      active.length !== words.length || quiet.length !== words.length ||
      words.length < expectedWords - 3 || words.length > expectedWords + 2 ||
      !validSpans(ads, durationSec) || !validSpans(possibleAds, durationSec)) {
    throw new DaiAlignStop('decode');
  }
}

function checkWindow(w: DecodedWindow, at: number, count: number, duration: number) {
  if (!isWindow(w) || w.fileDurationSec > MAX_LISTENER_SEC ||
      (duration && Math.abs(w.fileDurationSec - duration) > DURATION_EPSILON_SEC) ||
      Math.abs(w.startSec - at * H) > MAX_START_DRIFT_SEC ||
      w.phases.length !== 2 || w.quiet?.length !== 2) {
    throw new DaiAlignStop('decode');
  }
  const actualAt = Math.max(0, Math.round(w.startSec / H));
  // Fixed-end decoders whose start drifts late lose up to `actualAt - at` leading words on the
  // initial unpadded read; allow `tile()` to catch the drift and run its padded retry (Round 2, Astra F12).
  const lateWords = Math.max(0, actualAt - at);
  const minCount = Math.max(0, count - lateWords);
  const needed = Math.min(minCount, Math.floor(w.fileDurationSec / H) - actualAt - PAD_HOPS);
  for (const [p, phase] of w.phases.entries()) {
    const mask = w.quiet[p];
    if (phase.length < needed || !(mask instanceof Uint8Array) || mask.length !== phase.length) {
      throw new DaiAlignStop('decode');
    }
  }
}

async function timedDecode(input: TrackInput, start: number, length: number, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = input.decode(start, length, ms);
  work.catch(() => {});
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      input.abandon?.();
      reject(new DaiAlignStop('timeout'));
    }, ms + ABANDON_AFTER_MS);
  });
  try {
    return await Promise.race([work, expired]);
  } catch (error) {
    if (error instanceof DaiAlignStop) throw error;
    const code = (error as { code?: string })?.code;
    if (code === 'ERR_AUDIO_WINDOW_TIMEOUT') throw new DaiAlignStop('timeout');
    if (code === 'ERR_AUDIO_WINDOW_CANCELLED') throw new DaiAlignStop('cancelled');
    throw new DaiAlignStop('decode');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Precomputes which reference anchor starts are non-ad, >= 60% active, and hold >= 32 distinct
 * active words (O(N), once per run). Pre-filtering distinctness here eliminates periodic-waveform
 * blowups in both TS and native interior veto scans (Round 2, Astra F14).
 */
export function buildRefEligible(ref: ReferenceTrack): Uint8Array {
  const n = ref.words.length;
  const maxStart = n - DAI_ANCHOR_WORDS;
  const out = new Uint8Array(n);
  if (maxStart < 0) return out;
  const blocked = new Uint8Array(n);
  for (const span of [...ref.ads, ...ref.possibleAds]) {
    const first = Math.max(0, Math.floor(span.startSec / H) - DAI_ANCHOR_WORDS + 1);
    const last = Math.min(maxStart, Math.ceil(span.endSec / H));
    if (first <= last) blocked.fill(1, first, last + 1);
  }
  const minActive = ACTIVE_SHARE * DAI_ANCHOR_WORDS;
  const counts = new Int32Array(65536);
  let activeInWin = 0;
  let distinct = 0;
  for (let i = 0; i < n; i += 1) {
    if (ref.active[i] === 1 && !ref.quiet[i]) {
      activeInWin += 1;
      const w = ref.words[i];
      if (counts[w] === 0) distinct += 1;
      counts[w] += 1;
    }
    const r = i - DAI_ANCHOR_WORDS + 1;
    if (r >= 0) {
      if (!blocked[r] && activeInWin >= minActive && distinct >= MIN_REF_DISTINCT) {
        out[r] = 1;
      }
      if (ref.active[r] === 1 && !ref.quiet[r]) {
        activeInWin -= 1;
        const wOut = ref.words[r];
        counts[wOut] -= 1;
        if (counts[wOut] === 0) distinct -= 1;
      }
    }
  }
  return out;
}

export class TrackReader {
  readonly ref: ReferenceTrack;
  refEligible: Uint8Array = new Uint8Array(0);
  scanner: TrackAnchorScanner | null = null;
  private readonly started: number;
  private turnStart: number;
  private nextTileId = 1;
  private driftLead = 0;
  private driftTrail = 0;
  /** First readable word index at `t = 0` when decoder priming shifts the initial buffer slightly > 0 (Neon F5). */
  firstReadyWord = 0;
  fileSec = 0;
  decodedSec = 0;
  // Sparse positions stay on one grid. A missing word must never look like digital silence.
  phases: Uint16Array[] = [];
  quiet: Uint8Array[] = [];
  ready = new Uint8Array(0);
  tileIds = new Uint16Array(0);
  // Match in hops, but date the splice on the clock of the tile containing it.
  private offsets = new Float32Array(0);

  clockOffset(k: number) {
    return this.offsets[Math.max(0, Math.min(k, this.offsets.length - 1))] ?? 0;
  }

  constructor(readonly input: TrackInput) {
    this.ref = { ...input.reference };
    this.started = this.turnStart = input.now();
  }

  get elapsedMs() { return this.input.now() - this.started; }
  get lastStart() { return this.ready.length - DAI_ANCHOR_WORDS; }

  checkpoint() {
    if (this.input.shouldStop()) throw new DaiAlignStop('cancelled');
    const left = this.input.maxWallMs - this.elapsedMs;
    if (!(left > 0)) throw new DaiAlignStop('timeout');
    return left;
  }

  async turn() {
    this.checkpoint();
    if (this.input.now() - this.turnStart < TURN_MS) return;
    if (this.input.yieldTurn) await this.input.yieldTurn();
    else await new Promise<void>(resolve => setTimeout(resolve, 0));
    this.turnStart = this.input.now();
    this.checkpoint();
  }

  private allocate(duration: number) {
    this.fileSec = duration;
    const length = Math.max(0, Math.floor(duration / H) - PAD_HOPS);
    this.ready = new Uint8Array(length);
    this.tileIds = new Uint16Array(length);
    this.offsets = new Float32Array(length);
    this.phases = [new Uint16Array(length), new Uint16Array(length)];
    this.quiet = [new Uint8Array(length), new Uint8Array(length)];
  }

  private async tileOnce(reqAt: number, reqCount: number): Promise<{ actualAt: number; take: number }> {
    const ms = this.checkpoint();
    const length = (reqCount + PAD_HOPS) * H;
    const cost = length + DAI_DECODER_WARMUP_SEC;
    if (this.decodedSec + cost > this.input.maxDecodedSec) throw new DaiAlignStop('budget');
    this.decodedSec += cost;
    const w = await timedDecode(this.input, reqAt * H, length, ms);
    this.checkpoint();
    checkWindow(w, reqAt, reqCount, this.fileSec);
    if (!this.fileSec) this.allocate(w.fileDurationSec);
    const actualAt = Math.max(0, Math.min(this.ready.length, Math.round(w.startSec / H)));
    if (reqAt === 0 && actualAt > 0 && actualAt <= DRIFT_LEAD_WORDS) {
      this.firstReadyWord = Math.max(this.firstReadyWord, actualAt);
    }
    const avail = Math.min(w.phases[0].length, w.phases[1].length);
    const take = Math.min(this.ready.length - actualAt, avail);
    if (take <= 0) return { actualAt, take: 0 };
    const id = this.nextTileId++;
    for (const [p, phase] of w.phases.entries()) {
      this.phases[p].set(phase.subarray(0, take), actualAt);
      this.quiet[p].set(w.quiet![p].subarray(0, take), actualAt);
    }
    this.ready.fill(1, actualAt, actualAt + take);
    this.tileIds.fill(id & 0xffff || 1, actualAt, actualAt + take);
    this.offsets.fill(w.startSec - actualAt * H, actualAt, actualAt + take);
    return { actualAt, take };
  }

  /**
   * Decodes a fresh contiguous tile covering `[at, at + n)`. Adapts lead/trail padding if the
   * native decoder exhibits start-time seek drift (`|w.startSec - at * H| <= 0.5 s`) and retries
   * once with full drift padding when the first drifted call leaves an uncovered edge (Carbon F1 /
   * Neon F5 / Carbon F2). Allows trailing drift headroom past `ready.length - reqAt` at EOF so
   * negative seek drift still fills `ready` to the end of the file.
   */
  private async tile(at: number, n: number) {
    const lead = at > 0 ? Math.min(at, this.driftLead) : 0;
    const trail = this.fileSec > 0 ? this.driftTrail : 0;
    const reqAt = at - lead;
    const maxWords = this.fileSec > 0
      ? Math.max(0, this.ready.length - reqAt + trail)
      : n + lead + trail;
    const reqCount = Math.min(maxWords, n + lead + trail);
    if (reqCount <= 0) return;
    const { actualAt, take } = await this.tileOnce(reqAt, reqCount);
    if (actualAt > reqAt) {
      this.driftLead = Math.min(DRIFT_LEAD_WORDS, Math.max(this.driftLead, actualAt - reqAt + 1));
    }
    if (actualAt < reqAt) {
      this.driftTrail = Math.min(DRIFT_LEAD_WORDS, Math.max(this.driftTrail, reqAt - actualAt + 1));
    }
    const targetEnd = Math.min(this.ready.length, at + n);
    const missingStart = actualAt > at && at > 0;
    const missingEnd = actualAt + take < targetEnd;
    if (missingStart || missingEnd) {
      const retryLead = at > 0 ? Math.min(at, Math.max(this.driftLead, DRIFT_LEAD_WORDS)) : 0;
      const retryAt = at - retryLead;
      const retryMaxWords = Math.max(0, this.ready.length - retryAt + DRIFT_LEAD_WORDS);
      const retryCount = Math.min(retryMaxWords, n + retryLead + DRIFT_LEAD_WORDS);
      if (retryCount > 0) await this.tileOnce(retryAt, retryCount);
    }
  }

  /** True when every word in `[from, until)` was decoded in one contiguous native tile. */
  isContiguous(from: number, until: number): boolean {
    const lo = Math.max(0, from);
    const hi = Math.min(this.ready.length, until);
    if (lo >= hi || !this.ready[lo]) return false;
    const id = this.tileIds[lo];
    for (let k = lo; k < hi; k += 1) {
      if (!this.ready[k] || this.tileIds[k] !== id) return false;
    }
    return true;
  }

  /** Guarantees `[from, until)` shares one native tile clock (for edge refinement); no-op if already contiguous. */
  async ensureContiguous(from: number, until: number): Promise<void> {
    const lo = Math.max(0, from);
    const hi = Math.min(this.ready.length, until);
    if (lo >= hi || this.isContiguous(lo, hi)) return;
    const count = Math.min(MAX_SINGLE_TILE_WORDS, hi - lo);
    await this.tile(lo, count);
    await this.turn();
  }

  /** Reads fresh contiguous tiles covering `[at, until)` (preserves Revision 1 §3 fresh-tiles rule). */
  async read(at: number, until: number) {
    const lo = Math.max(0, at);
    const hi = this.fileSec > 0 ? Math.min(this.ready.length, until) : until;
    for (let k = lo; k < hi; k += TILE_WORDS) {
      await this.tile(k, Math.min(TILE_WORDS, hi - k));
      await this.turn();
    }
  }

  /** Dispatches one anchor scan to the loaded native handle with deadline/cancel enforcement. */
  async scanAnchor(req: Omit<TrackAnchorScanRequest, 'deadlineMs'>): Promise<TrackAnchorScanHit | null> {
    if (!this.scanner) return null;
    const ms = this.checkpoint();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = this.scanner.scan({ ...req, deadlineMs: ms });
    work.catch(() => {});
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.input.abandon?.();
        reject(new DaiAlignStop('timeout'));
      }, ms + ABANDON_AFTER_MS);
    });
    try {
      const hit = await Promise.race([work, expired]);
      this.checkpoint();
      return hit;
    } catch (error) {
      if (error instanceof DaiAlignStop) throw error;
      const code = (error as { code?: string })?.code;
      if (code === 'ERR_AUDIO_WINDOW_TIMEOUT') throw new DaiAlignStop('timeout');
      if (code === 'ERR_AUDIO_WINDOW_CANCELLED') throw new DaiAlignStop('cancelled');
      throw new DaiAlignStop('decode');
    } finally {
      clearTimeout(timer);
    }
  }

  /** Dispatches a whole-gap 31-word pigeonhole interior show veto to the loaded native handle (Round 2, Astra F14 / Neon F2 / GLM F2 / DeepSeek F3). */
  async vetoGapNative(gapPhases: readonly Uint16Array[], gapQuiet: readonly Uint8Array[]): Promise<boolean | null> {
    if (!this.scanner?.vetoGap) return null;
    const ms = this.checkpoint();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = this.scanner.vetoGap({ gapPhases, gapQuiet, deadlineMs: ms });
    work.catch(() => {});
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.input.abandon?.();
        reject(new DaiAlignStop('timeout'));
      }, ms + ABANDON_AFTER_MS);
    });
    try {
      const matched = await Promise.race([work, expired]);
      this.checkpoint();
      return matched;
    } catch (error) {
      if (error instanceof DaiAlignStop) throw error;
      const code = (error as { code?: string })?.code;
      if (code === 'ERR_AUDIO_WINDOW_TIMEOUT') throw new DaiAlignStop('timeout');
      if (code === 'ERR_AUDIO_WINDOW_CANCELLED') throw new DaiAlignStop('cancelled');
      throw new DaiAlignStop('decode');
    } finally {
      clearTimeout(timer);
    }
  }

  async open() {
    validate(this.input);
    this.ref.ads = confirmedSlots(this.ref.ads, this.ref.durationSec);
    this.ref.possibleAds = clampPossible(this.ref.possibleAds, this.ref.durationSec);
    this.refEligible = buildRefEligible(this.ref);
    if (this.input.openScanner) {
      this.scanner = await this.input.openScanner(this.ref, this.refEligible).catch(() => null);
    }
    await this.read(0, DAI_ANCHOR_WORDS);
  }

  /** Frees any native reference track handle held for this run (idempotent). */
  close() {
    const active = this.scanner;
    this.scanner = null;
    if (active) {
      try {
        active.release();
      } catch {
        // Non-fatal cleanup
      }
    }
  }
}

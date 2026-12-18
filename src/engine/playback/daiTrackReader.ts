/** A run owns its scratch space. A cancelled or failed run can publish no partial verdict. */
import { DAI_ANCHOR_WORDS } from './daiAnchors';
import { DAI_FP_HOP_SEC as H } from './daiFingerprint';
import { DaiAlignStop, DAI_DECODER_WARMUP_SEC, DecodeWindow } from './daiSearch';
import { DecodedWindow, isWindow } from './daiWindows';

export interface Span { startSec: number; endSec: number }

export interface ReferenceTrack {
  words: Uint16Array;
  quiet: Uint8Array;
  active: Uint8Array;
  durationSec: number;
  ads: readonly Span[];
  possibleAds: readonly Span[];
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
  /** Reserved for Tier B. Receives the untrimmed insertion, never an uncertain stretch. */
  adEvidence?: (insertion: Readonly<Span>) => boolean;
}

const MAX_REFERENCE_SEC = 5 * 3600;
const MAX_LISTENER_SEC = 6 * 3600;
const TILE_WORDS = 240;
const TURN_MS = 3;
// Two extra hops for the FFT, half a hop for phase one and headroom for decoder rounding.
const PAD_HOPS = 5;
const EPSILON = 1e-6;

function validSpans(spans: readonly Span[], duration: number) {
  return Array.isArray(spans) && spans.every(({ startSec, endSec }, i) => startSec >= 0 && endSec > startSec && endSec <= duration &&
    (!i || spans[i - 1].startSec <= startSec));
}

/** The server may label each spot separately. No rounding here, even a subsecond
 * interval of speech between two confirmed spots must stay outside both slots. */
function confirmedSlots(ads: readonly Span[]) {
  const slots: Span[] = [];
  for (const spot of ads) {
    const previous = slots[slots.length - 1];
    if (previous && previous.endSec >= spot.startSec) previous.endSec = Math.max(previous.endSec, spot.endSec);
    else slots.push({ ...spot });
  }
  return slots;
}

function validate(input: TrackInput) {
  const { words, active, quiet, durationSec, ads, possibleAds } = input.reference;
  const limits = [durationSec, input.maxWallMs, input.maxDecodedSec];
  if (!limits.every(n => Number.isFinite(n) && n > 0) || durationSec > MAX_REFERENCE_SEC ||
      !(words instanceof Uint16Array) || !(active instanceof Uint8Array) || !(quiet instanceof Uint8Array) ||
      active.length !== words.length || quiet.length !== words.length ||
      Math.abs(words.length - Math.floor(durationSec / H + EPSILON)) > 2 ||
      !validSpans(ads, durationSec) || !validSpans(possibleAds, durationSec)) throw new DaiAlignStop('decode');
}

function checkWindow(w: DecodedWindow, at: number, count: number, duration: number) {
  if (!isWindow(w) || w.fileDurationSec > MAX_LISTENER_SEC || (duration && w.fileDurationSec !== duration) ||
      Math.abs(w.startSec - at * H) > H / 4 || w.phases.length !== 2 || w.quiet?.length !== 2) {
    throw new DaiAlignStop('decode');
  }
  const needed = Math.min(count, Math.floor(w.fileDurationSec / H) - at - PAD_HOPS);
  for (const [p, phase] of w.phases.entries()) {
    const mask = w.quiet[p];
    if (phase.length < needed || !(mask instanceof Uint8Array) || mask.length !== phase.length) {
      throw new DaiAlignStop('decode');
    }
  }
}

async function timedDecode(input: TrackInput, start: number, length: number, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new DaiAlignStop('timeout'));
      input.abandon?.();
    }, ms);
  });
  try {
    return await Promise.race([input.decode(start, length, ms), expired]);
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

export class TrackReader {
  readonly ref: ReferenceTrack;
  private readonly started: number;
  private turnStart: number;
  fileSec = 0;
  decodedSec = 0;
  // Sparse positions stay on one grid. A missing word must never look like digital silence.
  phases: Uint16Array[] = [];
  quiet: Uint8Array[] = [];
  ready = new Uint8Array(0);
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
    this.offsets = new Float32Array(length);
    this.phases = [new Uint16Array(length), new Uint16Array(length)];
    this.quiet = [new Uint8Array(length), new Uint8Array(length)];
  }

  private async tile(at: number, n: number) {
    const ms = this.checkpoint();
    const length = (n + PAD_HOPS) * H;
    const cost = length + DAI_DECODER_WARMUP_SEC;
    if (this.decodedSec + cost > this.input.maxDecodedSec) throw new DaiAlignStop('budget');
    this.decodedSec += cost;
    const w = await timedDecode(this.input, at * H, length, ms);
    this.checkpoint();
    checkWindow(w, at, n, this.fileSec);
    if (!this.fileSec) this.allocate(w.fileDurationSec);
    const take = Math.min(this.ready.length - at, n);
    for (const [p, phase] of w.phases.entries()) {
      this.phases[p].set(phase.subarray(0, take), at);
      this.quiet[p].set(w.quiet![p].subarray(0, take), at);
    }
    this.ready.fill(1, at, at + take);
    this.offsets.fill(w.startSec - at * H, at, at + take);
  }

  async read(at: number, until: number) {
    for (let k = at; k < until; k += TILE_WORDS) {
      await this.tile(k, Math.min(TILE_WORDS, until - k));
      await this.turn();
    }
  }

  async open() {
    validate(this.input);
    this.ref.ads = confirmedSlots(this.ref.ads);
    await this.read(0, DAI_ANCHOR_WORDS);
  }
}

/** A truncated prefix, a long quiet plateau or a second plausible change point cannot certify an edge. */
import { DAI_ANCHOR_WORDS as N } from './daiAnchors';
import { DAI_EDGE_DOUBT_SEC } from './daiEdges';
import { DAI_FP_BITS_PER_FRAME as BITS, DAI_FP_HOP_SEC as H, wordErrors } from './daiFingerprint';
import { Group, Hit, shift } from './daiTrackProbes';
import { TrackReader } from './daiTrackReader';

export interface Splice {
  listenerSec: number;
  referenceSec: number;
  earliestSec: number;
  latestSec: number;
  reliable: boolean;
}

export interface ShowRun {
  start: Splice;
  end: Splice;
  probes: number;
  /** True physical anchor shift `(listener - reference)` from matched probes (not boundary-snapped; Round 2, Astra F11 / Neon F4 / Carbon F3). */
  anchorShiftSec?: number;
  /** Drift between first and last matched probe shifts in this run. */
  anchorShiftDriftSec?: number;
}

const CONTEXT = 14;
const ACTIVE_CONTEXT = 10;
const AGREE = 0.28;
const DISAGREE = 0.4;
const RANDOM_BER = 0.5;
const MAX_BASELINE = 0.2;
const PEAK_SLOP = 0.32;
/** Widened quiet boundary reach matching ADR-049 (`daiEdges.ts`). */
const QUIET_REACH_WORDS = 2;
/**
 * Stitchers commonly pad splices with 0.2–1.0 s of digital silence (plus 2-word widening on each
 * side = up to ~20 words). Up to ~1.5 s (24 words) is tolerated while expanding the edge's
 * uncertainty interval past the silence; longer quiet plateaus remain unreliable.
 */
const MAX_EDGE_SILENCE = 24;
const MAX_PLATEAU = 24;
const REACH = 6 * H;
const PAST_CUE = 1;
/** Early server cue tolerance (seconds of show labeled as ad by whole-second/LLM cue; X2). */
const EARLY_CUE_MAX_SEC = 2;
/** Read far enough past a known boundary to prove disagreement even after 1.5 s early cue or splice silence. */
const SCAN_PAST_CUE = EARLY_CUE_MAX_SEC + (CONTEXT + MAX_EDGE_SILENCE) * H;
const MAX_SCAN = Math.ceil(60 / H) + N;
const MID = N / 2;
const RADIUS = 2 * H;

interface Sample { error: number; active: boolean; silent: boolean }
interface Side {
  hit: Hit;
  dir: 1 | -1;
  boundary: number;
  outer: boolean;
}

function sideOf(reader: TrackReader, hit: Hit, dir: 1 | -1): Side {
  const center = (hit.r + MID) * H;
  const end = dir > 0 ? reader.ref.durationSec : 0;
  let boundary = end;
  // Only confirmed server ads bound show runs; possibleAds stay inside unbroken runs.
  for (const ad of reader.ref.ads) {
    if (dir > 0 && ad.startSec >= center) boundary = Math.min(boundary, ad.startSec);
    if (dir < 0 && ad.endSec <= center) boundary = Math.max(boundary, ad.endSec);
  }
  return { hit, dir, boundary, outer: boundary === end };
}

function widened(bits: Uint8Array): Uint8Array {
  const count = bits.length;
  const out = new Uint8Array(count);
  for (let j = 0; j < count; j += 1) {
    if (!bits[j]) continue;
    out.fill(1, Math.max(0, j - QUIET_REACH_WORDS), Math.min(count, j + QUIET_REACH_WORDS + 1));
  }
  return out;
}

function samples(reader: TrackReader, { hit, dir, boundary }: Side) {
  const { ref, phases, quiet, ready } = reader;
  const rawErrors: number[] = [];
  const rawActive: boolean[] = [];
  const refQuietRaw: number[] = [];
  const locQuietRaw: number[] = [];

  for (let i = MID; rawErrors.length < MAX_SCAN; i += dir) {
    const r = hit.r + i;
    const k = hit.k + i;
    if (r < 0 || r >= ref.words.length || k < 0 || k >= ready.length || !ready[k]) break;
    if (dir * (r * H - boundary) > SCAN_PAST_CUE) break;
    const rq = ref.quiet[r] ? 1 : 0;
    const lq = quiet[hit.p][k] ? 1 : 0;
    rawErrors.push(wordErrors(ref.words[r], phases[hit.p][k]) / BITS);
    rawActive.push(Boolean(ref.active[r] && !rq && !lq));
    refQuietRaw.push(rq);
    locQuietRaw.push(lq);
  }

  const refWide = widened(Uint8Array.from(refQuietRaw));
  const locWide = widened(Uint8Array.from(locQuietRaw));
  const out: Sample[] = rawErrors.map((error, idx) => ({
    error,
    active: rawActive[idx],
    // Neutral only where BOTH cuts are quiet (widened by QUIET_REACH_WORDS, Carbon F1).
    silent: Boolean(refWide[idx] && locWide[idx]),
  }));

  // A later return to the same offset must not pull the first change point across a replacement.
  for (let i = CONTEXT; i + CONTEXT <= out.length; i += 1) {
    let nonSilent = 0;
    let errSum = 0;
    for (let j = i; j < i + CONTEXT; j += 1) {
      if (out[j].silent) continue;
      nonSilent += 1;
      errSum += out[j].error;
    }
    if (nonSilent >= ACTIVE_CONTEXT && errSum >= nonSilent * DISAGREE) {
      return out.slice(0, i + CONTEXT * 2);
    }
  }
  return out;
}

/** The peak estimates where agreement ends. Near ties expand uncertainty instead of moving it through silence. */
function peakOf(data: Sample[], hit: Hit) {
  const baseline = Math.min(MAX_BASELINE, hit.errors / (N * BITS));
  let score = 0;
  const scores = [0];
  for (const sample of data) {
    if (!sample.silent) score += (baseline + RANDOM_BER) / 2 - sample.error;
    scores.push(score);
  }
  const high = Math.max(...scores);
  const near = scores.map(v => v >= high - PEAK_SLOP);
  const peak = scores.indexOf(high);
  const radius = Math.max(peak - near.indexOf(true), near.lastIndexOf(true) - peak);
  return { peak, radius };
}

function supported(data: Sample[], peak: number, reached: boolean): { ok: boolean; silenceWords: number } {
  let beforeEnd = peak;
  while (beforeEnd > 0 && peak - beforeEnd < MAX_EDGE_SILENCE && data[beforeEnd - 1].silent) beforeEnd -= 1;
  const before = data.slice(Math.max(0, beforeEnd - CONTEXT), beforeEnd);
  if (before.filter(s => s.active).length < ACTIVE_CONTEXT) return { ok: false, silenceWords: 0 };
  const beforeNonSilent = before.filter(s => !s.silent);
  if (beforeNonSilent.length < ACTIVE_CONTEXT) return { ok: false, silenceWords: 0 };
  const beforeMean = beforeNonSilent.reduce((sum, s) => sum + s.error, 0) / beforeNonSilent.length;
  if (beforeMean > AGREE) return { ok: false, silenceWords: 0 };
  if (reached) return { ok: true, silenceWords: peak - beforeEnd };

  let afterStart = peak;
  while (afterStart < data.length && afterStart - peak < MAX_EDGE_SILENCE && data[afterStart].silent) afterStart += 1;
  const after = data.slice(afterStart, afterStart + CONTEXT);
  if (after.length < CONTEXT) return { ok: false, silenceWords: 0 };
  const afterNonSilent = after.filter(s => !s.silent);
  if (afterNonSilent.length < ACTIVE_CONTEXT) return { ok: false, silenceWords: 0 };
  const afterMean = afterNonSilent.reduce((sum, s) => sum + s.error, 0) / afterNonSilent.length;
  const ok = afterMean >= DISAGREE;
  return { ok, silenceWords: Math.max(afterStart - peak, peak - beforeEnd) };
}

/** Tight `[from, until)` on the listener grid covering the anchor and its splice plus support context. */
function tightEdgeRange(reader: TrackReader, { hit, dir }: Side, peak: number, radius: number): [number, number] {
  const need = Math.min(MAX_SCAN, peak + Math.min(radius, MAX_PLATEAU) + CONTEXT + MAX_EDGE_SILENCE + 4);
  if (dir > 0) {
    return [Math.max(0, hit.k), Math.min(reader.ready.length, hit.k + MID + need)];
  }
  return [Math.max(0, hit.k + MID - need), Math.min(reader.ready.length, hit.k + N)];
}

async function splice(reader: TrackReader, side: Side): Promise<Splice> {
  const { hit, dir, boundary, outer } = side;
  // First locate the approximate splice on already-decoded tiles; only re-decode a tight single
  // contiguous window if the anchor + splice + context spans two tiles or lacks support words.
  let data = samples(reader, side);
  let { peak, radius } = peakOf(data, hit);
  const [from, until] = tightEdgeRange(reader, side, peak, radius);
  if (!reader.isContiguous(from, until)) {
    await reader.ensureContiguous(from, until);
    data = samples(reader, side);
    ({ peak, radius } = peakOf(data, hit));
  }
  // Each descriptor straddles three hops. Date the change between the neighboring descriptor centres.
  const raw = (hit.r + MID + dir * peak + (dir > 0 ? 1 : 2)) * H;
  const remaining = dir * (boundary - raw);
  // Truly identical audio running all the way past the scan end: clamp to boundary + PAST_CUE safety.
  const reached = peak >= data.length - 1 && (outer ? remaining <= REACH : remaining <= -PAST_CUE + REACH);
  // For a known server ad boundary (!outer), a real change point up to EARLY_CUE_MAX_SEC past the
  // whole-second cue still recognizes that slot while placing listenerSec at the true splice (X2).
  const atBoundary =
    reached ||
    (outer
      ? Math.abs(remaining) <= DAI_EDGE_DOUBT_SEC
      : remaining <= DAI_EDGE_DOUBT_SEC && remaining >= -(EARLY_CUE_MAX_SEC + REACH));
  const referenceSec = atBoundary ? boundary : Math.max(0, Math.min(reader.ref.durationSec, raw));
  const correction = reader.clockOffset(hit.k + MID + dir * (peak - 1));
  const listenerSec = Math.max(0, Math.min(reader.fileSec, (reached ? boundary : raw) + shift(hit) + correction));
  const sup = supported(data, peak, reached);
  const effectiveRadius = Math.max(radius, sup.silenceWords);
  const uncertainty = RADIUS + effectiveRadius * H + (reached && !outer ? PAST_CUE : 0);
  return {
    listenerSec, referenceSec,
    earliestSec: Math.max(0, listenerSec - uncertainty),
    latestSec: Math.min(reader.fileSec, listenerSec + uncertainty),
    reliable: effectiveRadius < MAX_PLATEAU && sup.ok,
  };
}

export async function showRun(reader: TrackReader, group: Group): Promise<ShowRun> {
  const start = await splice(reader, sideOf(reader, group.first, -1));
  const end = await splice(reader, sideOf(reader, group.last, 1));
  const firstShift = shift(group.first) + reader.clockOffset(group.first.k);
  const lastShift = shift(group.last) + reader.clockOffset(group.last.k);
  return {
    start,
    end,
    probes: group.count,
    anchorShiftSec: (firstShift + lastShift) / 2,
    anchorShiftDriftSec: Math.abs(firstShift - lastShift),
  };
}

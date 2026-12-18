/** A truncated prefix, a quiet plateau or a second plausible change point cannot certify an edge. */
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
}

const CONTEXT = 14;
const ACTIVE_CONTEXT = 10;
const AGREE = 0.28;
const DISAGREE = 0.4;
const RANDOM_BER = 0.5;
const MAX_BASELINE = 0.2;
const PEAK_SLOP = 0.32;
const MAX_PLATEAU = 7;
const REACH = 6 * H;
const PAST_CUE = 1;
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
  for (const ad of [...reader.ref.ads, ...reader.ref.possibleAds]) {
    if (dir > 0 && ad.startSec >= center) boundary = Math.min(boundary, ad.startSec);
    if (dir < 0 && ad.endSec <= center) boundary = Math.max(boundary, ad.endSec);
  }
  return { hit, dir, boundary, outer: boundary === end };
}

function samples(reader: TrackReader, { hit, dir, boundary }: Side) {
  const { ref, phases, quiet, ready } = reader;
  const out: Sample[] = [];
  for (let i = MID; out.length < MAX_SCAN; i += dir) {
    const r = hit.r + i;
    const k = hit.k + i;
    if (r < 0 || r >= ref.words.length || !ready[k] || dir * (r * H - boundary) > PAST_CUE) break;
    const localQuiet = quiet[hit.p][k];
    out.push({
      error: wordErrors(ref.words[r], phases[hit.p][k]) / BITS,
      active: Boolean(ref.active[r] && !ref.quiet[r] && !localQuiet),
      silent: Boolean(ref.quiet[r] && localQuiet),
    });
  }
  // A later return to the same offset must not pull the first change point across a replacement.
  for (let i = CONTEXT; i + CONTEXT <= out.length; i++) {
    const next = out.slice(i, i + CONTEXT);
    if (next.every(s => !s.silent) && next.reduce((n, s) => n + s.error, 0) >= CONTEXT * DISAGREE) {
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

function supported(data: Sample[], peak: number, reached: boolean) {
  const before = data.slice(Math.max(0, peak - CONTEXT), peak);
  if (before.filter(s => s.active).length < ACTIVE_CONTEXT) return false;
  const mean = (samples: Sample[]) => samples.reduce((sum, s) => sum + s.error, 0) / samples.length;
  if (mean(before) > AGREE) return false;
  if (reached) return true;
  const after = data.slice(peak, peak + CONTEXT);
  return after.length === CONTEXT && after.every(s => !s.silent) && mean(after) >= DISAGREE;
}

function splice(reader: TrackReader, side: Side): Splice {
  const { hit, dir, boundary, outer } = side;
  const data = samples(reader, side);
  const { peak, radius } = peakOf(data, hit);
  // Each descriptor straddles three hops. Date the change between the neighboring descriptor centres.
  const raw = (hit.r + MID + dir * peak + (dir > 0 ? 1 : 2)) * H;
  const remaining = dir * (boundary - raw);
  const reached = peak >= data.length - 1 && (outer ? remaining <= REACH : remaining <= -PAST_CUE + REACH);
  const atBoundary = reached || Math.abs(remaining) <= DAI_EDGE_DOUBT_SEC;
  const referenceSec = atBoundary ? boundary : Math.max(0, Math.min(reader.ref.durationSec, raw));
  const correction = reader.clockOffset(hit.k + MID + dir * (peak - 1));
  const listenerSec = Math.max(0, Math.min(reader.fileSec, (reached ? boundary : raw) + shift(hit) + correction));
  const uncertainty = RADIUS + radius * H + (reached && !outer ? PAST_CUE : 0);
  return {
    listenerSec, referenceSec,
    earliestSec: Math.max(0, listenerSec - uncertainty),
    latestSec: Math.min(reader.fileSec, listenerSec + uncertainty),
    reliable: radius < MAX_PLATEAU && supported(data, peak, reached),
  };
}

export function showRun(reader: TrackReader, group: Group): ShowRun {
  return {
    start: splice(reader, sideOf(reader, group.first, -1)),
    end: splice(reader, sideOf(reader, group.last, 1)),
    probes: group.count,
  };
}

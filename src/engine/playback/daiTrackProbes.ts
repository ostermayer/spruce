/** Probes are provisional until both ends of their run survive a whole-reference search. */
import { DAI_ANCHOR_WORDS as N, DAI_ANCHOR_SPAN_SEC as SPAN } from './daiAnchors';
import { DAI_FP_BITS_PER_FRAME, DAI_FP_HOP_SEC as H, DAI_MATCH_MIN_MARGIN, wordErrors } from './daiFingerprint';
import { DAI_MAX_AUTO_AD_SEC } from './daiAds';
import { ReferenceTrack, Span, TrackAnchorScanHit, TrackReader } from './daiTrackReader';

export const MANUAL_SEC = 900;
export const NATIVE_SCAN_MIN_RANGE = 256;
const NEAR_SEC = 2;
const STRIDE = Math.floor(60 / H);
const FINE = Math.floor(N / 2);
const CHUNK = 2048;
const ACTIVE_SHARE = 0.6;
const MIN_DISTINCT = 32;
const MAX_BER = 0.24;
const MIN_MARGIN = Math.max(0.08, DAI_MATCH_MIN_MARGIN);
const BITS = N * DAI_FP_BITS_PER_FRAME;
const MAX_BEST_BITS = Math.floor(MAX_BER * BITS);
const MARGIN_BITS = Math.ceil(MIN_MARGIN * BITS);
const MAX_RIVAL_CAP = MAX_BEST_BITS + MARGIN_BITS;
const MAX_TOP = 16;
const BRIDGE_WORDS = 16;
const BRIDGE_BER = 0.28;
/** Integer half-hop units matching `1.5 * H` (3 half-hops = 96 ms), immune to float drift at large k. */
const SHIFT_SLOP_HALF_HOPS = 3;
/**
 * Short episodes (< ~7 min of show) use a tighter coarse stride (<= 15% of show) so two equal-offset
 * coarse probes cannot silently bridge a substituted 50 s middle (verification X1).
 */
const SHORT_SHOW_STRIDE_SHARE = 0.15;

// 256-byte L1-resident popcount table (avoids 64 KB cache thrashing on 3-hour scans).
const POP8 = new Uint8Array(256);
for (let i = 1; i < 256; i += 1) POP8[i] = POP8[i >> 1] + (i & 1);

export interface Hit {
  k: number; // listener word
  p: number; // listener phase
  r: number; // reference word
  errors: number;
}

export const shift = (h: Hit) => (h.k + h.p / 2 - h.r) * H;
export const sameOffset = (a: Hit, b: Hit) =>
  Math.abs(2 * (a.k - b.k) + (a.p - b.p) - 2 * (a.r - b.r)) <= SHIFT_SLOP_HALF_HOPS;
export const overlaps = (spans: readonly Span[], from: number, to: number) =>
  spans.some(s => s.startSec < to && s.endSec > from);

function eligible(reader: TrackReader, h: Hit) {
  if (!reader.refEligible[h.r]) return false;
  const ref = reader.ref;
  const values = new Set<number>();
  let active = 0;
  for (let i = 0; i < N; i += 1) {
    if (ref.active[h.r + i] !== 1 || ref.quiet[h.r + i] || reader.quiet[h.p][h.k + i]) continue;
    active += 1;
    values.add(ref.words[h.r + i]);
  }
  return active >= ACTIVE_SHARE * N && values.size >= MIN_DISTINCT;
}

function listenerProbeQuiet(reader: TrackReader, k: number): boolean {
  let quietCount = 0;
  const limit = Math.floor((1 - ACTIVE_SHARE) * N);
  const q0 = reader.quiet[0];
  const q1 = reader.quiet[1];
  for (let i = 0; i < N; i += 1) {
    if (q0[k + i] && q1[k + i]) {
      quietCount += 1;
      if (quietCount > limit) return true;
    }
  }
  return false;
}

/**
 * Order-independent top-K ranking collapsing candidates within `SHIFT_SLOP` (96 ms) on the
 * physical timeline so interleaved 32 ms phases at `r` and `r+1` never veto each other, while
 * any distinct peak beyond `SHIFT_SLOP` still acts as a rival.
 */
class Ranking {
  private readonly top: Hit[] = [];

  get cap(): number {
    if (this.top.length === 0 || this.top[0].errors > MAX_BEST_BITS) return MAX_RIVAL_CAP;
    return Math.min(MAX_RIVAL_CAP, this.top[0].errors + MARGIN_BITS - 1);
  }

  add(h: Hit) {
    for (let i = 0; i < this.top.length; i += 1) {
      if (this.top[i].r === h.r && this.top[i].p === h.p) {
        if (h.errors < this.top[i].errors) {
          this.top[i] = h;
          this.top.sort((a, b) => a.errors - b.errors);
        }
        return;
      }
    }
    if (this.top.length === MAX_TOP && h.errors >= this.top[MAX_TOP - 1].errors) return;
    let idx = this.top.length;
    while (idx > 0 && h.errors < this.top[idx - 1].errors) idx -= 1;
    this.top.splice(idx, 0, h);
    if (this.top.length > MAX_TOP) this.top.length = MAX_TOP;
  }

  unique(): Hit | undefined {
    const best = this.top[0];
    if (!best || best.errors > MAX_BEST_BITS) return undefined;
    for (let i = 1; i < this.top.length; i += 1) {
      const c = this.top[i];
      if (!sameOffset(best, c) && c.errors - best.errors < MARGIN_BITS) return undefined;
    }
    return best;
  }
}

function scoreAt(probe: Uint16Array, k: number, refWords: Uint16Array, r: number, cap: number): number {
  let errors = 0;
  for (let j = 0; j < N; j += 1) {
    const x = probe[k + j] ^ refWords[r + j];
    errors += POP8[x & 0xff] + POP8[x >> 8];
    if (errors > cap) return errors;
  }
  return errors;
}

/**
 * Pure synchronous TS reference implementation of the native `scanTrackAnchor` contract (A2).
 * Used as the golden reference for JS-level parity tests against Swift/Kotlin scanner logic.
 */
export function scanAnchorReference(params: {
  ref: Pick<ReferenceTrack, 'words' | 'quiet' | 'active'>;
  refEligible: Uint8Array;
  probePhases: readonly Uint16Array[];
  probeQuiet: readonly Uint8Array[];
  firstR: number;
  lastR: number;
  veto: boolean;
  hintR: number;
}): TrackAnchorScanHit | null {
  const { ref, refEligible, probePhases, probeQuiet, veto, hintR } = params;
  if (probePhases.length !== 2 || probeQuiet.length !== 2) return null;
  const limit = Math.floor((1 - ACTIVE_SHARE) * N);
  let quietCount = 0;
  for (let i = 0; i < N; i += 1) {
    if (probeQuiet[0][i] && probeQuiet[1][i]) {
      quietCount += 1;
      if (quietCount > limit) return null;
    }
  }
  const first = Math.max(0, params.firstR);
  const last = Math.min(ref.words.length - N, params.lastR);
  if (first > last) return null;

  const isEligible = (p: number, r: number): boolean => {
    if (!refEligible[r]) return false;
    const values = new Set<number>();
    let active = 0;
    const pq = probeQuiet[p];
    for (let i = 0; i < N; i += 1) {
      if (ref.active[r + i] !== 1 || ref.quiet[r + i] || pq[i]) continue;
      active += 1;
      values.add(ref.words[r + i]);
    }
    return active >= ACTIVE_SHARE * N && values.size >= MIN_DISTINCT;
  };

  if (veto) {
    for (let chunkStart = first; chunkStart <= last; chunkStart += CHUNK) {
      const chunkEnd = Math.min(last, chunkStart + CHUNK - 1);
      for (let p = 0; p < probePhases.length; p += 1) {
        const probe = probePhases[p];
        for (let r = chunkStart; r <= chunkEnd; r += 1) {
          if (!refEligible[r]) continue;
          const errors = scoreAt(probe, 0, ref.words, r, MAX_BEST_BITS);
          if (errors <= MAX_BEST_BITS && isEligible(p, r)) {
            return { p, r, errors };
          }
        }
      }
    }
    return null;
  }

  const ranking = new Ranking();
  if (hintR >= first && hintR <= last) {
    for (let p = 0; p < probePhases.length; p += 1) {
      const cap = ranking.cap;
      const errors = scoreAt(probePhases[p], 0, ref.words, hintR, cap);
      if (errors <= cap) ranking.add({ k: 0, p, r: hintR, errors });
    }
  }

  for (let chunkStart = first; chunkStart <= last; chunkStart += CHUNK) {
    const chunkEnd = Math.min(last, chunkStart + CHUNK - 1);
    for (let p = 0; p < probePhases.length; p += 1) {
      const probe = probePhases[p];
      let cap = ranking.cap;
      for (let r = chunkStart; r <= chunkEnd; r += 1) {
        const errors = scoreAt(probe, 0, ref.words, r, cap);
        if (errors <= cap) {
          ranking.add({ k: 0, p, r, errors });
          cap = ranking.cap;
        }
      }
    }
  }

  const best = ranking.unique();
  return best && isEligible(best.p, best.r) ? { p: best.p, r: best.r, errors: best.errors } : null;
}

async function search(reader: TrackReader, k: number, from: number, to: number, veto = false, hintR?: number) {
  if (listenerProbeQuiet(reader, k)) return undefined;
  const refWords = reader.ref.words;
  const refEligible = reader.refEligible;
  const phases = reader.phases;
  const first = Math.max(0, Math.floor(from / H));
  const last = Math.min(refWords.length - N, Math.ceil(to / H));
  if (first > last) return undefined;

  const minNativeRange = reader.input.nativeScanMinRange ?? NATIVE_SCAN_MIN_RANGE;
  if (reader.scanner && last - first + 1 >= minNativeRange) {
    const hit = await reader.scanAnchor({
      k,
      probePhases: [phases[0].subarray(k, k + N), phases[1].subarray(k, k + N)],
      probeQuiet: [reader.quiet[0].subarray(k, k + N), reader.quiet[1].subarray(k, k + N)],
      firstR: first,
      lastR: last,
      veto,
      hintR: !veto && hintR !== undefined && hintR >= first && hintR <= last ? hintR : -1,
    });
    return hit ? { k, p: hit.p, r: hit.r, errors: hit.errors } : undefined;
  }

  const ranking = new Ranking();

  // Seed dynamic rival cap from known provisional offset before scanning the whole reference.
  if (!veto && hintR !== undefined && hintR >= first && hintR <= last) {
    for (let p = 0; p < phases.length; p += 1) {
      const cap = ranking.cap;
      const errors = scoreAt(phases[p], k, refWords, hintR, cap);
      if (errors <= cap) ranking.add({ k, p, r: hintR, errors });
    }
  }

  for (let chunkStart = first; chunkStart <= last; chunkStart += CHUNK) {
    const chunkEnd = Math.min(last, chunkStart + CHUNK - 1);
    for (let p = 0; p < phases.length; p += 1) {
      const probe = phases[p];
      if (veto) {
        for (let r = chunkStart; r <= chunkEnd; r += 1) {
          if (!refEligible[r]) continue;
          const errors = scoreAt(probe, k, refWords, r, MAX_BEST_BITS);
          if (errors <= MAX_BEST_BITS) {
            const h = { k, p, r, errors };
            if (eligible(reader, h)) return h;
          }
        }
      } else {
        let cap = ranking.cap;
        for (let r = chunkStart; r <= chunkEnd; r += 1) {
          const errors = scoreAt(probe, k, refWords, r, cap);
          if (errors <= cap) {
            ranking.add({ k, p, r, errors });
            cap = ranking.cap;
          }
        }
      }
    }
    await reader.turn();
  }
  if (veto) return undefined;
  const h = ranking.unique();
  return h && eligible(reader, h) ? h : undefined;
}

async function locate(reader: TrackReader, k: number, prediction: number) {
  const s = k * H - prediction;
  const near = await search(reader, k, s - NEAR_SEC, s + NEAR_SEC);
  if (near) return near;
  return search(reader, k, s - MANUAL_SEC - NEAR_SEC, s + DAI_MAX_AUTO_AD_SEC + NEAR_SEC);
}

/** Do not steer later searches to a repeated clip on the strength of one observation. */
async function probeList(reader: TrackReader, starts: number[], sparse: boolean) {
  const hits = new Map<number, Hit>();
  let prediction = 0;
  let last: Hit | undefined;
  for (const k of starts) {
    if (sparse && k) await reader.read(k, k + N);
    let hit = await locate(reader, k, prediction);
    if (!hit && k === reader.lastStart) hit = await locate(reader, k, reader.fileSec - reader.ref.durationSec);
    if (!hit) continue;
    if (last && sameOffset(last, hit) && hit.r > last.r) prediction = shift(hit);
    hits.set(k, hit);
    last = hit;
  }
  return hits;
}

function inspect(reader: TrackReader, a?: Hit, b?: Hit) {
  if (!a || !b || !sameOffset(a, b)) return true;
  // Confirmed server ads split runs; possibleAds stay inside unbroken show runs (moved later).
  return overlaps(reader.ref.ads, a.r * H, b.r * H + SPAN);
}

/**
 * Fresh contiguous tiles around every transition, missed interval and known server slot
 * (keeping the whole gap decoded for `interiorVeto` and skipping only exact duplicate endpoint reads).
 */
async function refine(reader: TrackReader, coarse: number[], hits: Map<number, Hit>) {
  const starts = new Set(coarse);
  let readUntil = 0;
  for (let i = 0; i + 1 < coarse.length; i += 1) {
    const k = coarse[i];
    const end = coarse[i + 1];
    if (!inspect(reader, hits.get(k), hits.get(end))) continue;
    await reader.read(Math.max(k, readUntil), end + N);
    readUntil = end + N;
    for (let at = k + FINE; at < end; at += FINE) starts.add(at);
  }
  return [...starts].sort((a, b) => a - b);
}

export interface Group { first: Hit; last: Hit; count: number }

/** A rejected probe may be too quiet for identity. Only join it if the fresh tile
 * still follows the established offset throughout, with no missing or silent stretch. */
function follows(reader: TrackReader, a: Hit, b: Hit) {
  if (b.k - a.k > STRIDE || !sameOffset(a, b)) return false;
  for (let k = a.k + FINE; k < b.k + FINE; k += BRIDGE_WORDS) {
    let errors = 0;
    let compared = 0;
    for (let i = k; i < k + BRIDGE_WORDS; i += 1) {
      const r = a.r + i - a.k;
      if (!reader.ready[i] || r >= reader.ref.words.length) return false;
      if (reader.ref.quiet[r] && reader.quiet[a.p][i]) continue;
      errors += wordErrors(reader.ref.words[r], reader.phases[a.p][i]);
      compared += 1;
    }
    if (compared < BRIDGE_WORDS / 2 || errors > compared * DAI_FP_BITS_PER_FRAME * BRIDGE_BER) return false;
  }
  return true;
}

function groups(reader: TrackReader, starts: number[], hits: Map<number, Hit>) {
  const out: Group[] = [];
  for (const [i, k] of starts.entries()) {
    const hit = hits.get(k);
    if (!hit) continue;
    const group = out[out.length - 1];
    const prev = group?.last;
    const hole = prev && prev.k !== starts[i - 1] && k - prev.k > N;
    if (!prev || inspect(reader, prev, hit) || (hole && !follows(reader, prev, hit))) out.push({ first: hit, last: hit, count: 1 });
    else {
      group.last = hit;
      group.count += 1;
    }
  }
  return out;
}

async function verified(reader: TrackReader, group: Group) {
  if ((group.last.k - group.first.k) * H < SPAN) return false;
  for (const h of [group.first, group.last]) {
    const best = await search(reader, h.k, 0, reader.ref.durationSec, false, h.r);
    if (!best || !sameOffset(best, h)) return false;
  }
  return true;
}

/** Distant quotations can be excellent fingerprint matches. They must not reverse the timeline. */
function ordered(list: Group[]) {
  const score = list.map(g => g.last.k - g.first.k + N);
  const prev = list.map(() => -1);
  let best = -1;
  for (const [j, g] of list.entries()) {
    const weight = score[j];
    for (let i = 0; i < j; i += 1) {
      // A probe can straddle a change. Order its centre, then locate the precise splice on both sides.
      if (list[i].last.r >= g.first.r || list[i].last.k >= g.first.k) continue;
      if (score[i] + weight <= score[j]) continue;
      score[j] = score[i] + weight;
      prev[j] = i;
    }
    if (best < 0 || score[j] > score[best]) best = j;
  }
  const path: Group[] = [];
  for (let i = best; i >= 0; i = prev[i]) path.push(list[i]);
  return path.reverse();
}

function coarseStrideOf(reader: TrackReader): number {
  const adSec = reader.ref.ads.reduce((sum, s) => sum + (s.endSec - s.startSec), 0);
  const showSec = Math.max(0, reader.ref.durationSec - adSec);
  const adaptive = Math.floor((showSec * SHORT_SHOW_STRIDE_SHARE) / H);
  return Math.max(2 * N, Math.min(STRIDE, adaptive));
}

export async function findRuns(reader: TrackReader) {
  const step = coarseStrideOf(reader);
  const coarse: number[] = [];
  for (let k = 0; k < reader.lastStart; k += step) coarse.push(k);
  coarse.push(reader.lastStart);
  const initial = await probeList(reader, coarse, true);
  if (!initial.size) return [];
  const starts = await refine(reader, coarse, initial);
  const hits = await probeList(reader, starts, false);
  const valid: Group[] = [];
  for (const group of groups(reader, starts, hits)) {
    if (await verified(reader, group)) valid.push(group);
  }
  return ordered(valid);
}

/** Missing tiles or an out-of-order replay of the show both veto a proposed gap (whole gap required). */
export async function interiorVeto(reader: TrackReader, gap: Span): Promise<'unread' | 'showMatch' | undefined> {
  const first = Math.ceil(gap.startSec / H);
  const last = Math.min(reader.lastStart, Math.floor((gap.endSec - SPAN) / H));
  if (first > last) return undefined;
  if (reader.ready.subarray(first, last + N).includes(0)) return 'unread';
  for (let k = first; k <= last; k = Math.min(last, k + FINE)) {
    if (await search(reader, k, 0, reader.ref.durationSec, true)) return 'showMatch';
    if (k === last) break;
  }
  return undefined;
}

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
/**
 * Pigeonhole screen for `interiorVeto` (Astra F3): every 124-word (~8 s) replay at any offset
 * contains >= 3 disjoint 31-word blocks on a 31-word grid, so at least one block has errors <=
 * floor(MAX_BEST_BITS / 3) = 158 (<= 0.3185 BER, <1e-15 random hit rate) before exact 124-word verification.
 */
const VETO_SUB_WORDS = 31;
const VETO_SUB_MAX_BITS = Math.floor(MAX_BEST_BITS / 3);
const QUIET_PROBE_SHARE = 0.4;
const BRIDGE_WORDS = 16;
const BRIDGE_BER = 0.28;
/** Tolerate up to ~4.1 s (4 * 16 words) of matching BOTH-quiet conversational silence in `follows()`. */
const MAX_QUIET_BRIDGE_BLOCKS = 4;
const MIN_BRIDGE_COMPARED_SHARE = 0.25;
const SAME_WORDS = 32;
const SAME_STEP = SAME_WORDS / 2;
const SAME_MAX_BER = 0.28;
const SAME_MIN_COMPARED = SAME_WORDS / 4;
/** Windows in a row without proof: a silence of about 2 s between two spots. */
const SAME_MAX_UNPROVEN = 1;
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

/** Rounding only: tile clocks are kept as 32-bit floats. */
const SHIFT_EPSILON_SEC = 1e-6;

export interface Hit {
  k: number; // listener word
  p: number; // listener phase
  r: number; // reference word
  errors: number;
}

export const shift = (h: Hit) => (h.k + h.p / 2 - h.r) * H;
const halfWordOffset = (h: Hit) => 2 * (h.k - h.r) + h.p;
export const sameOffset = (a: Hit, b: Hit) => Math.abs(halfWordOffset(a) - halfWordOffset(b)) <= SHIFT_SLOP_HALF_HOPS;
/** The same distance between two shifts in seconds, each on the clock of its own decoded tile. */
export const sameShift = (a: number, b: number) => Math.abs(a - b) <= SHIFT_SLOP_HALF_HOPS * H / 2 + SHIFT_EPSILON_SEC;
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
  // Never scan across unread words (guards against native start drift holes, Carbon F1 / Neon F5).
  if (k < 0 || k + N > reader.ready.length || reader.ready.subarray(k, k + N).includes(0)) return undefined;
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

function remainingServerAdsSec(ads: readonly Span[], fromSec: number): number {
  let sum = 0;
  for (const ad of ads) {
    if (ad.endSec > fromSec) sum += ad.endSec - Math.max(fromSec, ad.startSec);
  }
  return sum;
}

async function locate(reader: TrackReader, k: number, prediction: number) {
  const s = k * H - prediction;
  const near = await search(reader, k, s - NEAR_SEC, s + NEAR_SEC);
  if (near) return near;
  // Symmetric >= MANUAL_SEC upper reach (plus any remaining server ad mass) so low-ad-fill
  // listener copies past long/multi-break server ad pods never falsely diverge (Carbon F2).
  const upperReach = Math.max(MANUAL_SEC, DAI_MAX_AUTO_AD_SEC, remainingServerAdsSec(reader.ref.ads, s));
  return search(reader, k, s - MANUAL_SEC - NEAR_SEC, s + upperReach + NEAR_SEC);
}

/** Do not steer later searches to a repeated clip or backward-jumping ad on the strength of one observation. */
async function probeList(reader: TrackReader, starts: number[], sparse: boolean, seed?: Map<number, Hit>) {
  const hits = new Map<number, Hit>();
  let prediction = 0;
  let last: Hit | undefined;
  let maxConfirmedR = 0;
  for (const k of starts) {
    let hit = seed?.get(k);
    if (!hit) {
      if (sparse && k) await reader.read(k, k + N);
      hit = await locate(reader, k, prediction);
      if (!hit && k === reader.lastStart) hit = await locate(reader, k, reader.fileSec - reader.ref.durationSec);
    }
    if (!hit) continue;
    // Never let a backward-jumping repeated ad (e.g. mid-roll matching pre-roll at r=0) hijack prediction.
    if (last && sameOffset(last, hit) && hit.r > last.r && hit.r >= maxConfirmedR) {
      prediction = shift(hit);
      maxConfirmedR = hit.r;
    }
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
async function refine(reader: TrackReader, coarse: number[], hits: Map<number, Hit>, step: number) {
  const starts = new Set(coarse);
  const hitIndices: number[] = [];
  for (let i = 0; i < coarse.length; i += 1) {
    if (hits.has(coarse[i])) hitIndices.push(i);
  }
  const maxDeadGapWords = Math.ceil(MANUAL_SEC / H) + 2 * step;
  const maxOuterDeadWords = Math.ceil(MANUAL_SEC / H) + step;
  let readUntil = 0;
  let nextPtr = 0;
  for (let i = 0; i + 1 < coarse.length; i += 1) {
    const k = coarse[i];
    const end = coarse[i + 1];
    const a = hits.get(k);
    const b = hits.get(end);
    if (!inspect(reader, a, b)) continue;
    // Skip interior double-miss dead zones (> MANUAL_SEC) so an unrelated long episode with a single
    // shared intro jingle returns `divergent` cleanly instead of exhausting the decode budget,
    // while keeping full-gap decoding intact for every plausible break/pre-roll/post-roll <= 900 s.
    if (!a && !b) {
      while (nextPtr < hitIndices.length && hitIndices[nextPtr] <= i + 1) nextPtr += 1;
      const prevIdx = nextPtr > 0 ? hitIndices[nextPtr - 1] : -1;
      const nextIdx = nextPtr < hitIndices.length ? hitIndices[nextPtr] : -1;
      const prevK = prevIdx >= 0 && prevIdx < i ? coarse[prevIdx] : undefined;
      const nextK = nextIdx >= 0 ? coarse[nextIdx] : undefined;
      const insideBreak = prevK !== undefined && nextK !== undefined && nextK - prevK <= maxDeadGapWords;
      const insidePreRoll = prevK === undefined && nextK !== undefined && nextK <= maxOuterDeadWords;
      const insidePostRoll = prevK !== undefined && nextK === undefined && reader.ready.length - prevK <= maxOuterDeadWords;
      if (!insideBreak && !insidePreRoll && !insidePostRoll) continue;
    }
    await reader.read(Math.max(k, readUntil), end + N);
    readUntil = end + N;
    for (let at = k + FINE; at < end; at += FINE) starts.add(at);
  }
  return [...starts].sort((a, b) => a - b);
}

export interface Group { first: Hit; last: Hit; count: number; hits: Hit[] }

/** A rejected probe may be too quiet for identity. Only join it if the fresh tile
 * still follows the established offset throughout, allowing brief matching BOTH-quiet
 * conversational pauses (<= ~4 s) while rejecting disagreement or one-sided silence. */
function follows(reader: TrackReader, a: Hit, b: Hit) {
  if (b.k - a.k > STRIDE || !sameOffset(a, b)) return false;
  let quietStreak = 0;
  let totalCompared = 0;
  let totalWords = 0;
  for (let k = a.k + FINE; k < b.k + FINE; k += BRIDGE_WORDS) {
    const blockEnd = Math.min(b.k + FINE, k + BRIDGE_WORDS);
    const blockTotal = blockEnd - k;
    let errors = 0;
    let compared = 0;
    for (let i = k; i < blockEnd; i += 1) {
      const r = a.r + i - a.k;
      if (!reader.ready[i] || r >= reader.ref.words.length) return false;
      if (reader.ref.quiet[r] && reader.quiet[a.p][i]) continue;
      errors += wordErrors(reader.ref.words[r], reader.phases[a.p][i]);
      compared += 1;
    }
    if (compared > 0 && errors > compared * DAI_FP_BITS_PER_FRAME * BRIDGE_BER) return false;
    if (compared < Math.ceil(blockTotal / 2)) {
      quietStreak += 1;
      if (quietStreak > MAX_QUIET_BRIDGE_BLOCKS) return false;
    } else {
      quietStreak = 0;
    }
    totalCompared += compared;
    totalWords += blockTotal;
  }
  return totalWords > 0 && totalCompared >= totalWords * MIN_BRIDGE_COMPARED_SHARE;
}

/**
 * The listener's audio is the server's over all of server words `[from, to)`, at the probe's offset.
 * Every two-second window must agree. Silence and drones prove nothing, so only a short one between
 * agreeing windows is let through. Audio that is not there or not decoded is never the same.
 */
export function sameThroughout(reader: TrackReader, hit: Hit, from: number, to: number): boolean {
  const { ref, phases, quiet, ready } = reader;
  const offset = hit.k - hit.r;
  if (from < 0 || to - from < SAME_WORDS || to > ref.words.length) return false;
  if (from + offset < 0 || to + offset > ready.length || ready.subarray(from + offset, to + offset).includes(0)) return false;
  let unproven = 0;
  for (let start = from; start < to; start += SAME_STEP) {
    const first = Math.min(start, to - SAME_WORDS);
    const values = new Set<number>();
    let errors = 0;
    let compared = 0;
    for (let r = first; r < first + SAME_WORDS; r += 1) {
      if (ref.quiet[r] && quiet[hit.p][r + offset]) continue;
      errors += wordErrors(ref.words[r], phases[hit.p][r + offset]);
      compared += 1;
      values.add(ref.words[r]);
    }
    if (compared >= SAME_MIN_COMPARED && errors > compared * DAI_FP_BITS_PER_FRAME * SAME_MAX_BER) return false;
    unproven = values.size >= SAME_MIN_COMPARED ? 0 : unproven + 1;
    if (unproven > SAME_MAX_UNPROVEN) return false;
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
    if (!prev || inspect(reader, prev, hit) || (hole && !follows(reader, prev, hit))) {
      out.push({ first: hit, last: hit, count: 1, hits: [hit] });
    } else {
      group.last = hit;
      group.count += 1;
      group.hits.push(hit);
    }
  }
  return out;
}

function nearSlotEdge(reader: TrackReader, h: Hit, dir: -1 | 1): boolean {
  const posSec = dir > 0 ? (h.r + N) * H : h.r * H;
  return reader.ref.ads.some(s =>
    dir > 0 ? Math.abs(s.startSec - posSec) <= SPAN * 2 : Math.abs(posSec - s.endSec) <= SPAN * 2
  );
}

/**
 * Verifies whole-reference uniqueness of both outermost flanks of a group.
 * A repeated flank adjacent to a confirmed server ad slot still rejects the group (preserving the
 * decision-flank rule), while an outer intro/outro jingle or unlabelled repeated bumper trims
 * inward to the outermost whole-reference-unique probe rather than discarding an entire show run.
 */
async function verified(reader: TrackReader, group: Group): Promise<Group | undefined> {
  const { hits } = group;
  let lo = 0;
  let hi = hits.length - 1;
  if ((hits[hi].k - hits[lo].k) * H < SPAN) return undefined;

  while (lo < hi && (hits[hi].k - hits[lo].k) * H >= SPAN) {
    const h = hits[lo];
    const best = await search(reader, h.k, 0, reader.ref.durationSec, false, h.r);
    if (best && sameOffset(best, h)) break;
    if (lo === 0 && nearSlotEdge(reader, h, -1)) return undefined;
    lo += 1;
  }
  if (lo >= hi || (hits[hi].k - hits[lo].k) * H < SPAN) return undefined;

  while (hi > lo && (hits[hi].k - hits[lo].k) * H >= SPAN) {
    const h = hits[hi];
    const best = await search(reader, h.k, 0, reader.ref.durationSec, false, h.r);
    if (best && sameOffset(best, h)) break;
    if (hi === hits.length - 1 && nearSlotEdge(reader, h, 1)) return undefined;
    hi -= 1;
  }
  if (hi <= lo || (hits[hi].k - hits[lo].k) * H < SPAN) return undefined;
  // When an outer repeated jingle flank was trimmed, ensure the skipped prefix/suffix is decoded
  // so `showRun()` can walk cleanly back to the real track boundary without hitting unread coarse gaps.
  if (lo > 0) await reader.read(hits[0].k, hits[lo].k + N);
  if (hi < hits.length - 1) await reader.read(hits[hi].k, hits[hits.length - 1].k + N);
  return { first: hits[lo], last: hits[hi], count: hi - lo + 1, hits: hits.slice(lo, hi + 1) };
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

/** The probe agrees where its neighbors say it lies. Quiet speech counts; silence and drones do not. */
function agreesAt(reader: TrackReader, k: number, near: Hit): Hit | undefined {
  const { ref, phases, quiet, ready } = reader;
  const r = near.r + k - near.k;
  if (r < 0 || r + N > ref.words.length || k + N > ready.length || ready.subarray(k, k + N).includes(0)) return undefined;
  const values = new Set<number>();
  let errors = 0;
  let compared = 0;
  for (let i = 0; i < N; i += 1) {
    if (ref.quiet[r + i] && quiet[near.p][k + i]) continue;
    errors += wordErrors(ref.words[r + i], phases[near.p][k + i]);
    compared += 1;
    values.add(ref.words[r + i]);
  }
  const agrees = compared >= ACTIVE_SHARE * N && values.size >= MIN_DISTINCT && errors <= MAX_BER * compared * DAI_FP_BITS_PER_FRAME;
  return agrees ? { k, p: near.p, r, errors } : undefined;
}

/**
 * A soft-spoken minute is too quiet to be found alone, but between two probes at one offset its
 * place is known. Confirming it there spares decoding the two minutes around it.
 */
function confirmBetween(reader: TrackReader, coarse: readonly number[], hits: Map<number, Hit>) {
  let left: Hit | undefined;
  let missed: number[] = [];
  for (const k of coarse) {
    const right = hits.get(k);
    if (!right) {
      missed.push(k);
      continue;
    }
    if (left && missed.length > 0 && !inspect(reader, left, right)) {
      // All or none: a partly confirmed stretch would end a run on a probe too quiet to verify.
      const found = missed.map(at => agreesAt(reader, at, left as Hit));
      if (found.every(hit => hit !== undefined)) for (const hit of found) hits.set(hit.k, hit);
    }
    left = right;
    missed = [];
  }
}

export async function findRuns(reader: TrackReader) {
  const step = coarseStrideOf(reader);
  const coarse: number[] = [];
  for (let k = 0; k < reader.lastStart; k += step) coarse.push(k);
  coarse.push(reader.lastStart);
  const initial = await probeList(reader, coarse, true);
  if (!initial.size) return [];
  confirmBetween(reader, coarse, initial);
  const starts = await refine(reader, coarse, initial, step);
  const hits = await probeList(reader, starts, false, initial);
  const valid: Group[] = [];
  for (const group of groups(reader, starts, hits)) {
    const kept = await verified(reader, group);
    if (kept) valid.push(kept);
  }
  return ordered(valid);
}

function scoreSubAt(probe: Uint16Array, k: number, refWords: Uint16Array, r: number, cap: number): number {
  let errors = 0;
  for (let j = 0; j < VETO_SUB_WORDS; j += 1) {
    const x = probe[k + j] ^ refWords[r + j];
    errors += POP8[x & 0xff] + POP8[x >> 8];
    if (errors > cap) return errors;
  }
  return errors;
}

/** O(R) mask of ref 31-word sub-block starts falling inside at least one eligible 124-word anchor. */
export function buildVetoSubEligible(refEligible: Uint8Array, refWordCount: number): Uint8Array {
  const maxRefSub = refWordCount - VETO_SUB_WORDS;
  if (maxRefSub < 0) return new Uint8Array(0);
  const maxAnchorR = refWordCount - N;
  const subElig = new Uint8Array(maxRefSub + 1);
  let activeWindow = 0;
  const maxShift = N - VETO_SUB_WORDS; // 93 words
  for (let r = 0; r <= maxRefSub; r += 1) {
    if (r <= maxAnchorR && refEligible[r]) activeWindow += 1;
    const leaving = r - maxShift - 1;
    if (leaving >= 0 && leaving <= maxAnchorR && refEligible[leaving]) activeWindow -= 1;
    if (activeWindow > 0) subElig[r] = 1;
  }
  return subElig;
}

/** O(G) sliding-window mask marking gap anchor starts where both phases are quiet on > 49/124 words. */
function buildGapQuietAnchors(gapQuiet: readonly Uint8Array[], gapWordCount: number): Uint8Array {
  const anchorCount = gapWordCount - N + 1;
  if (anchorCount <= 0) return new Uint8Array(0);
  const out = new Uint8Array(anchorCount);
  const q0 = gapQuiet[0];
  const q1 = gapQuiet[1];
  let quietCount = 0;
  for (let i = 0; i < gapWordCount; i += 1) {
    if (q0[i] && q1[i]) quietCount += 1;
    const k0 = i - N + 1;
    if (k0 >= 0) {
      if (quietCount > Math.floor(QUIET_PROBE_SHARE * N)) out[k0] = 1;
      if (q0[k0] && q1[k0]) quietCount -= 1;
    }
  }
  return out;
}

function isGapAnchorEligible(
  refWords: Uint16Array,
  refQuiet: Uint8Array,
  refActive: Uint8Array,
  refEligible: Uint8Array,
  gapQuietPhase: Uint8Array,
  k0: number,
  r0: number
): boolean {
  if (!refEligible[r0]) return false;
  let activeCount = 0;
  const seen = new Set<number>();
  for (let i = 0; i < N; i += 1) {
    if (refActive[r0 + i] !== 1 || refQuiet[r0 + i] || gapQuietPhase[k0 + i]) continue;
    activeCount += 1;
    if (seen.size < MIN_DISTINCT) seen.add(refWords[r0 + i]);
  }
  return activeCount >= Math.ceil(ACTIVE_SHARE * N) && seen.size >= MIN_DISTINCT;
}

/**
 * Pure synchronous reference implementation of the exact 31-word pigeonhole interior show veto.
 * Native Swift/Kotlin `vetoTrackGap` implements this exact algorithm bit for bit (parity tested).
 */
export function vetoTrackGapReference(input: {
  refWords: Uint16Array;
  refQuiet: Uint8Array;
  refActive: Uint8Array;
  refEligible: Uint8Array;
  gapPhases: readonly Uint16Array[];
  gapQuiet: readonly Uint8Array[];
}): boolean {
  const { refWords, refQuiet, refActive, refEligible, gapPhases, gapQuiet } = input;
  const gapWordCount = gapPhases[0]?.length ?? 0;
  if (gapWordCount < N || refWords.length < N || gapPhases.length !== 2 || gapQuiet.length !== 2) {
    return false;
  }
  const maxRefSub = refWords.length - VETO_SUB_WORDS;
  const maxAnchorR = refWords.length - N;
  const lastK = gapWordCount - N;
  const maxShift = N - VETO_SUB_WORDS;
  const subElig = buildVetoSubEligible(refEligible, refWords.length);
  const gapQuietAnchors = buildGapQuietAnchors(gapQuiet, gapWordCount);

  for (let kb = 0; kb + VETO_SUB_WORDS <= gapWordCount; kb += VETO_SUB_WORDS) {
    for (let chunkStart = 0; chunkStart <= maxRefSub; chunkStart += CHUNK) {
      const chunkEnd = Math.min(maxRefSub, chunkStart + CHUNK - 1);
      for (let p = 0; p < 2; p += 1) {
        const probe = gapPhases[p];
        const lq = gapQuiet[p];
        for (let rb = chunkStart; rb <= chunkEnd; rb += 1) {
          if (!subElig[rb]) continue;
          if (scoreSubAt(probe, kb, refWords, rb, VETO_SUB_MAX_BITS) > VETO_SUB_MAX_BITS) continue;
          const minOff = Math.max(-maxShift, -kb, -rb);
          const maxOff = Math.min(0, lastK - kb, maxAnchorR - rb);
          for (let off = minOff; off <= maxOff; off += 1) {
            const k0 = kb + off;
            const r0 = rb + off;
            if (!refEligible[r0] || gapQuietAnchors[k0]) continue;
            const errors = scoreAt(probe, k0, refWords, r0, MAX_BEST_BITS);
            if (errors <= MAX_BEST_BITS && isGapAnchorEligible(refWords, refQuiet, refActive, refEligible, lq, k0, r0)) {
              return true;
            }
          }
        }
      }
    }
  }
  return false;
}

const VETO_VERIFY_YIELD_INTERVAL = 256;

/**
 * Missing tiles or an out-of-order replay of the show both veto a proposed gap (whole gap required).
 * Uses an exact pigeonhole 31-word screen (3 disjoint blocks inside every 124-word window) followed
 * by exact 124-word verification so qualifying 8 s show replays are caught at every insertion offset
 * (Round 1 Astra F3). Dispatches to the native `TrackAnchorScanner.vetoGap` when available; pure-TS
 * remains the reference and automatic fallback with bounded yields (Round 2: Astra F14, Neon F2, GLM F2, DeepSeek F3).
 */
export async function interiorVeto(reader: TrackReader, gap: Span): Promise<'unread' | 'showMatch' | undefined> {
  let first = Math.ceil(gap.startSec / H);
  // Leading decoder priming silence at t = 0 shifts word 0 by <= DRIFT_LEAD_WORDS (Neon F5).
  if (gap.startSec === 0 && reader.firstReadyWord > 0 && first < reader.firstReadyWord) {
    first = reader.firstReadyWord;
  }
  const last = Math.min(reader.lastStart, Math.floor((gap.endSec - SPAN) / H));
  if (first > last) return undefined;
  const gapEnd = last + N;
  if (reader.ready.subarray(first, gapEnd).includes(0)) return 'unread';

  const gapPhases = reader.phases.map(p => p.subarray(first, gapEnd));
  const gapQuiet = reader.quiet.map(q => q.subarray(first, gapEnd));
  const nativeMatch = await reader.vetoGapNative(gapPhases, gapQuiet);
  if (nativeMatch !== null) return nativeMatch ? 'showMatch' : undefined;

  const refWords = reader.ref.words;
  const refQuiet = reader.ref.quiet;
  const refActive = reader.ref.active;
  const refEligible = reader.refEligible;
  const gapWordCount = gapEnd - first;
  const maxRefSub = refWords.length - VETO_SUB_WORDS;
  if (maxRefSub < 0) return undefined;

  const maxAnchorR = refWords.length - N;
  const lastK = gapWordCount - N;
  const maxShift = N - VETO_SUB_WORDS; // 93 words
  const subElig = buildVetoSubEligible(refEligible, refWords.length);
  const gapQuietAnchors = buildGapQuietAnchors(gapQuiet, gapWordCount);

  let verificationsSinceYield = 0;
  for (let kb = 0; kb + VETO_SUB_WORDS <= gapWordCount; kb += VETO_SUB_WORDS) {
    for (let chunkStart = 0; chunkStart <= maxRefSub; chunkStart += CHUNK) {
      const chunkEnd = Math.min(maxRefSub, chunkStart + CHUNK - 1);
      for (let p = 0; p < gapPhases.length; p += 1) {
        const probe = gapPhases[p];
        const lq = gapQuiet[p];
        for (let rb = chunkStart; rb <= chunkEnd; rb += 1) {
          if (!subElig[rb]) continue;
          if (scoreSubAt(probe, kb, refWords, rb, VETO_SUB_MAX_BITS) > VETO_SUB_MAX_BITS) continue;
          const minOff = Math.max(-maxShift, -kb, -rb);
          const maxOff = Math.min(0, lastK - kb, maxAnchorR - rb);
          for (let off = minOff; off <= maxOff; off += 1) {
            if (++verificationsSinceYield >= VETO_VERIFY_YIELD_INTERVAL) {
              verificationsSinceYield = 0;
              await reader.turn();
            }
            const k0 = kb + off;
            const r0 = rb + off;
            if (!refEligible[r0] || gapQuietAnchors[k0]) continue;
            const errors = scoreAt(probe, k0, refWords, r0, MAX_BEST_BITS);
            if (errors <= MAX_BEST_BITS && isGapAnchorEligible(refWords, refQuiet, refActive, refEligible, lq, k0, r0)) {
              return 'showMatch';
            }
          }
        }
      }
      verificationsSinceYield = 0;
      await reader.turn();
    }
  }
  return undefined;
}

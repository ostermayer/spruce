/** Probes are provisional until both ends of their run survive a whole-reference search. */
import { DAI_ANCHOR_WORDS as N, DAI_ANCHOR_SPAN_SEC as SPAN } from './daiAnchors';
import { anchorCandidates, DAI_FP_BITS_PER_FRAME, DAI_FP_HOP_SEC as H, DAI_MATCH_MIN_MARGIN, wordErrors } from './daiFingerprint';
import { DAI_MAX_AUTO_AD_SEC } from './daiAds';
import { Span, TrackReader } from './daiTrackReader';

export const MANUAL_SEC = 900;
const NEAR_SEC = 2;
const STRIDE = Math.floor(60 / H);
const FINE = Math.floor(N / 2);
const CHUNK = 256;
const ACTIVE_SHARE = 0.6;
const MIN_DISTINCT = 32;
const MAX_BER = 0.24;
const MIN_MARGIN = Math.max(0.08, DAI_MATCH_MIN_MARGIN);
const BITS = N * DAI_FP_BITS_PER_FRAME;
const BRIDGE_WORDS = 16;
const BRIDGE_BER = 0.28;
const SHIFT_SLOP = 1.5 * H;

export interface Hit {
  k: number; // listener word
  p: number; // listener phase
  r: number; // reference word
  errors: number;
}

export const shift = (h: Hit) => (h.k + h.p / 2 - h.r) * H;
export const sameOffset = (a: Hit, b: Hit) => Math.abs(shift(a) - shift(b)) <= SHIFT_SLOP;
export const overlaps = (spans: readonly Span[], from: number, to: number) =>
  spans.some(s => s.startSec < to && s.endSec > from);

function eligible(reader: TrackReader, h: Hit) {
  const ref = reader.ref;
  const start = h.r * H;
  if (overlaps(ref.ads, start, start + SPAN) || overlaps(ref.possibleAds, start, start + SPAN)) return false;
  const values = new Set<number>();
  let active = 0;
  for (let i = 0; i < N; i++) {
    if (ref.active[h.r + i] !== 1 || ref.quiet[h.r + i] || reader.quiet[h.p][h.k + i]) continue;
    active++;
    values.add(ref.words[h.r + i]);
  }
  return active >= ACTIVE_SHARE * N && values.size >= MIN_DISTINCT;
}

// A rival a second away can change a splice. Collapse only the two phases at the same word.
class Ranking {
  best?: Hit;
  rival?: Hit;

  add(h: Hit) {
    if (!this.best || h.errors < this.best.errors) {
      if (this.best?.r !== h.r) this.rival = this.best;
      this.best = h;
    } else if (h.r !== this.best.r && (!this.rival || h.errors < this.rival.errors)) {
      this.rival = h;
    }
  }

  unique() {
    const h = this.best;
    if (!h || h.errors > MAX_BER * BITS || (this.rival && this.rival.errors - h.errors < MIN_MARGIN * BITS)) return;
    return h;
  }
}

async function search(reader: TrackReader, k: number, from: number, to: number, veto = false) {
  const { words } = reader.ref;
  const last = Math.min(words.length - N, Math.ceil(to / H));
  const ranking = new Ranking();
  for (let i = Math.max(0, Math.floor(from / H)); i <= last; i += CHUNK) {
    const end = Math.min(last, i + CHUNK - 1);
    for (const [p, phase] of reader.phases.entries()) {
      const found = anchorCandidates(phase.subarray(k, k + N), words, 0, i * H, end * H);
      for (const c of found) {
        const h = { k, p, r: Math.round(c.sec / H), errors: c.errors };
        if (veto && h.errors <= MAX_BER * BITS && eligible(reader, h)) return h;
        ranking.add(h);
      }
    }
    await reader.turn();
  }
  const h = ranking.unique();
  return !veto && h && eligible(reader, h) ? h : undefined;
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
  return overlaps(reader.ref.ads, a.r * H, b.r * H + SPAN) ||
    overlaps(reader.ref.possibleAds, a.r * H, b.r * H + SPAN);
}

/** Fresh reads around every transition, even an identical replacement in a known slot. */
async function refine(reader: TrackReader, coarse: number[], hits: Map<number, Hit>) {
  const starts = new Set(coarse);
  let readUntil = 0;
  for (const [i, k] of coarse.entries()) {
    const end = coarse[i + 1];
    if (end === undefined || !inspect(reader, hits.get(k), hits.get(end))) continue;
    await reader.read(Math.max(k, readUntil), end + N);
    readUntil = end + N;
    for (let at = k + FINE; at < end; at += FINE) starts.add(at);
  }
  // Both outside boundaries also need fresh evidence on a single unbroken edition.
  await reader.read(0, N);
  await reader.read(reader.lastStart, reader.lastStart + N);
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
    for (let i = k; i < k + BRIDGE_WORDS; i++) {
      const r = a.r + i - a.k;
      if (!reader.ready[i] || r >= reader.ref.words.length) return false;
      if (reader.ref.quiet[r] && reader.quiet[a.p][i]) continue;
      errors += wordErrors(reader.ref.words[r], reader.phases[a.p][i]);
      compared++;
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
      group.count++;
    }
  }
  return out;
}

async function verified(reader: TrackReader, group: Group) {
  if ((group.last.k - group.first.k) * H < SPAN) return false;
  for (const h of [group.first, group.last]) {
    const best = await search(reader, h.k, 0, reader.ref.durationSec);
    if (!best || best.r !== h.r) return false;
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
    for (let i = 0; i < j; i++) {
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

export async function findRuns(reader: TrackReader) {
  const coarse: number[] = [];
  for (let k = 0; k < reader.lastStart; k += STRIDE) coarse.push(k);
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

/** Missing tiles or an out-of-order replay of the show both veto a proposed gap. */
export async function interiorVeto(reader: TrackReader, gap: Span): Promise<'unread' | 'showMatch' | undefined> {
  const first = Math.ceil(gap.startSec / H);
  const last = Math.floor((gap.endSec - SPAN) / H);
  if (reader.ready.subarray(first, last + N).includes(0)) return 'unread';
  for (let k = first; k <= last; k = Math.min(last, k + FINE)) {
    if (await search(reader, k, 0, reader.ref.durationSec, true)) return 'showMatch';
    if (k === last) break;
  }
}

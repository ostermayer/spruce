/** Tier A aligns a download to one edition. Only an actual shared slot authorizes an automatic skip. */
import { DAI_ANCHOR_WORDS } from './daiAnchors';
import { DAI_EDGE_SAFETY_SEC, DAI_MAX_AUTO_AD_SEC, DAI_MIN_AD_SEC } from './daiAds';
import { DAI_COVERAGE_MIN } from './daiAlignment';
import { DAI_SPLICE_MARGIN_SEC } from './daiEdges';
import { DAI_FP_BITS_PER_FRAME as BITS, DAI_FP_HOP_SEC as H, wordErrors } from './daiFingerprint';
import { DaiAlignStop, DaiFailReason } from './daiSearch';
import { ShowRun, showRun } from './daiTrackEdges';
import { tailRun } from './daiTrackTail';
import { findRuns, Hit, interiorVeto, MANUAL_SEC, overlaps, sameShift, sameThroughout, shift } from './daiTrackProbes';
import { ReferenceTrack, ServerAdSpan, Span, TrackInput, TrackReader } from './daiTrackReader';

export type { TrackInput, ReferenceTrack, ServerAdSpan, InsertionEvidenceInput } from './daiTrackReader';
export type { ShowRun, Splice } from './daiTrackEdges';

export interface TrackGap extends Span {
  kind: 'knownSlotAd' | 'listenerOnlyInsertion' | 'serverPossibleAd' | 'uncertain';
  action: 'auto' | 'button' | 'none';
  /** The raw gap and its reference projection survive even when no action is safe. */
  raw: Span;
  withheld?: 'edge' | 'short' | 'long' | 'unread' | 'showMatch' | 'referenceEdit';
  reference: Span;
  /** Sponsor carried only on auto-skipped known slots whose length matches the server's (±3 s). */
  sponsor?: string;
}

export interface TrackResult {
  status: 'aligned' | 'divergent' | 'failed';
  reason?: DaiFailReason;
  runs: ShowRun[];
  gaps: TrackGap[];
  coverage: number;
  decodedSec: number;
  elapsedMs: number;
}

/**
 * Single per-slot length slack `S` for unmatched audio inside a confirmed server ad slot
 * (Round 2 owner-rule decision, replacing ADR-049's 15 s outer tolerance in v2 Tier A).
 * Applied AT MOST ONCE per server slot (both per unmatched piece and across the slot's total
 * unmatched audio) to cover whole-second server cue rounding (±0.5 s × 2) and splice jitter (~1 s).
 */
export const DAI_V2_SLOT_SLACK_SEC = 2.0;
/**
 * Audio both cuts share at a cue, beside a spot that differs, is taken for a shared ad from this
 * length on: as show, the cue would be this wrong. Not a proof: a cue that wrong, or a smaller cue
 * error in front of a real shared ad, still skips show (ADR-062).
 */
export const DAI_SHARED_AD_MIN_SEC = 30;

const CLOCK_SEC = 1;
const MIN_INTERIOR_SEC = 60;
const FURNITURE_EDGE_SEC = 2;
const SLOT_EPSILON_SEC = 0.002;
/** Clock slack for a slot shared end to end: two edges, or the file's end, dated on other tiles. */
const SHARED_CLOCK_SEC = 0.5;
const SAME_AD_SPONSOR_SEC = 3;
const TENTHS = 10;
const SLOT_AD_MATCH_WORDS = DAI_ANCHOR_WORDS;
const SLOT_AD_STEP = 31;
const SLOT_AD_MAX_BER = 0.28;
const SLOT_AD_EXTEND_WINDOW = 12;
const SLOT_AD_EXTEND_BER = 0.3;
const SLOT_AD_SPLIT_BER = 0.38;
const SLOT_AD_MIN_ACTIVE_SHARE = 0.6;
const SLOT_AD_MIN_DISTINCT = 24;
const POSSIBLE_AD_MAX_BER = 0.3;
const POSSIBLE_AD_WINDOW_WORDS = 32;
const POSSIBLE_AD_WINDOW_STEP = 16;
const POSSIBLE_AD_WINDOW_MAX_BER = 0.34;
const POSSIBLE_AD_MIN_COMPARED_SHARE = 0.6;
const POSSIBLE_AD_LAG_SEARCH_WORDS = 4;
const size = (s: Span) => s.endSec - s.startSec;

interface SlotAdMatch {
  locStartSec: number;
  locEndSec: number;
  refStartSec: number;
  refEndSec: number;
  /** How much later the listener has it, on the clock of the tile that matched. */
  shiftSec: number;
}

/** How much later the listener has a probe's audio, on the clock of its tile. */
const movedBy = (reader: TrackReader, hit: Hit) => shift(hit) + reader.clockOffset(hit.k);

/**
 * Finds ordered non-overlapping listener audio stretches inside `raw` that verbatim match the
 * server's own confirmed ad words in `slot` (Astra F2). Prevents an expanded known slot (e.g.
 * unchanged ad + new interview, or new cold open + unchanged pre-roll) from auto-skipping new show.
 */
async function matchServerSlotAdWords(
  reader: TrackReader,
  raw: Span,
  slot: ServerAdSpan
): Promise<SlotAdMatch[]> {
  const { ref, phases, quiet, ready } = reader;
  const refS = Math.max(0, Math.floor(slot.startSec / H));
  const refE = Math.min(ref.words.length, Math.ceil(slot.endSec / H));
  // Leading decoder priming drift at t = 0 leaves ready[0..firstReadyWord-1] === 0 permanently;
  // advance locS past leading unread priming hops just as interiorVeto does (Carbon F1, Neon F3).
  const locS = Math.max(raw.startSec === 0 ? reader.firstReadyWord : 0, Math.floor(raw.startSec / H));
  const locE = Math.min(ready.length, Math.ceil(raw.endSec / H));
  if (refE - refS < SLOT_AD_MATCH_WORDS || locE - locS < SLOT_AD_MATCH_WORDS) return [];
  if (ready.subarray(locS, locE).includes(0)) return [];

  const matches: SlotAdMatch[] = [];
  let minRefW = refS;
  /** The end of the last match: the next one may not reach back into it. */
  let minLocW = locS;
  let k = locS;

  const minCompared = Math.ceil(SLOT_AD_MATCH_WORDS * SLOT_AD_MIN_ACTIVE_SHARE);
  const maxErrs = Math.floor(SLOT_AD_MATCH_WORDS * BITS * SLOT_AD_MAX_BER);

  const evalAnchor = (kw: number, p: number, rw: number): number => {
    let errs = 0;
    let compared = 0;
    const phase = phases[p];
    const lq = quiet[p];
    const refWords = ref.words;
    const refQuiet = ref.quiet;
    for (let i = 0; i < SLOT_AD_MATCH_WORDS; i += 1) {
      if (refQuiet[rw + i] && lq[kw + i]) continue;
      errs += wordErrors(refWords[rw + i], phase[kw + i]);
      if (errs > maxErrs) return 1;
      compared += 1;
    }
    if (compared < minCompared) return 1;
    const ber = errs / (compared * BITS);
    if (ber > SLOT_AD_MAX_BER) return 1;
    const distinct = new Set<number>();
    for (let i = 0; i < SLOT_AD_MATCH_WORDS; i += 1) {
      if (refQuiet[rw + i] && lq[kw + i]) continue;
      distinct.add(refWords[rw + i]);
      if (distinct.size >= SLOT_AD_MIN_DISTINCT) return ber;
    }
    return 1;
  };

  const windowBer = (startK: number, p: number, d: number, count: number): number => {
    let errs = 0;
    let compared = 0;
    const phase = phases[p];
    const lq = quiet[p];
    for (let i = 0; i < count; i += 1) {
      const kw = startK + i;
      const rw = kw + d;
      if (kw < minLocW || kw >= locE || rw < minRefW || rw >= refE) break;
      if (ref.quiet[rw] && lq[kw]) continue;
      errs += wordErrors(ref.words[rw], phase[kw]);
      compared += 1;
    }
    return compared >= Math.ceil(count / 2) ? errs / (compared * BITS) : 1;
  };

  while (k + SLOT_AD_MATCH_WORDS <= locE) {
    let bestBer = SLOT_AD_MAX_BER + 1;
    let bestP = 0;
    let bestR = -1;
    for (let p = 0; p < phases.length; p += 1) {
      for (let r = minRefW; r + SLOT_AD_MATCH_WORDS <= refE; r += 1) {
        const ber = evalAnchor(k, p, r);
        if (ber <= SLOT_AD_MAX_BER && ber < bestBer) {
          bestBer = ber;
          bestP = p;
          bestR = r;
        }
      }
    }
    await reader.turn();
    if (bestR < 0) {
      k += SLOT_AD_STEP;
      continue;
    }
    const d = bestR - k;
    // The window can begin in the tile before the one it matched in, so its middle tells the clock.
    const shiftSec = (bestP / 2 - d) * H + reader.clockOffset(k + SLOT_AD_MATCH_WORDS / 2);
    let extStart = k;
    while (extStart > minLocW && extStart + d > minRefW) {
      const step = Math.min(SLOT_AD_EXTEND_WINDOW, extStart - minLocW, extStart + d - minRefW);
      if (windowBer(extStart - step, bestP, d, step) <= SLOT_AD_EXTEND_BER) extStart -= step;
      else break;
    }
    while (extStart > minLocW && extStart + d > minRefW) {
      const kw = extStart - 1;
      const rw = kw + d;
      if (ref.quiet[rw] && quiet[bestP][kw]) { extStart -= 1; continue; }
      if (wordErrors(ref.words[rw], phases[bestP][kw]) / BITS <= SLOT_AD_EXTEND_BER) extStart -= 1;
      else break;
    }

    let extEnd = k + SLOT_AD_MATCH_WORDS;
    while (extEnd < locE && extEnd + d < refE) {
      const step = Math.min(SLOT_AD_EXTEND_WINDOW, locE - extEnd, refE - (extEnd + d));
      if (windowBer(extEnd, bestP, d, step) <= SLOT_AD_EXTEND_BER) extEnd += step;
      else break;
    }
    while (extEnd < locE && extEnd + d < refE) {
      const kw = extEnd;
      const rw = kw + d;
      if (ref.quiet[rw] && quiet[bestP][kw]) { extEnd += 1; continue; }
      if (wordErrors(ref.words[rw], phases[bestP][kw]) / BITS <= SLOT_AD_EXTEND_BER) extEnd += 1;
      else break;
    }

    // Refine boundaries inward across mismatching words inside the seed window and split on any
    // interior disagreeing stretch (editorial audio replacing part of a spot; Round 2, Astra F3 & F4).
    const trimSpan = (s: number, e: number): [number, number] | null => {
      let a = s;
      let b = e;
      while (a + SLOT_AD_EXTEND_WINDOW <= b && windowBer(a, bestP, d, SLOT_AD_EXTEND_WINDOW) > SLOT_AD_EXTEND_BER) {
        a += 1;
      }
      while (a < b) {
        const rw = a + d;
        if (ref.quiet[rw] && quiet[bestP][a]) { a += 1; continue; }
        if (wordErrors(ref.words[rw], phases[bestP][a]) / BITS > SLOT_AD_EXTEND_BER) a += 1;
        else break;
      }
      while (b - SLOT_AD_EXTEND_WINDOW >= a && windowBer(b - SLOT_AD_EXTEND_WINDOW, bestP, d, SLOT_AD_EXTEND_WINDOW) > SLOT_AD_EXTEND_BER) {
        b -= 1;
      }
      while (b > a) {
        const kw = b - 1;
        const rw = kw + d;
        if (ref.quiet[rw] && quiet[bestP][kw]) { b -= 1; continue; }
        if (wordErrors(ref.words[rw], phases[bestP][kw]) / BITS > SLOT_AD_EXTEND_BER) b -= 1;
        else break;
      }
      return b - a >= SLOT_AD_MATCH_WORDS ? [a, b] : null;
    };

    const subSpans: [number, number][] = [];
    let segStart = extStart;
    let cursor = extStart;
    while (cursor + SLOT_AD_EXTEND_WINDOW <= extEnd) {
      if (windowBer(cursor, bestP, d, SLOT_AD_EXTEND_WINDOW) > SLOT_AD_SPLIT_BER) {
        const trimmedSeg = trimSpan(segStart, cursor);
        if (trimmedSeg) subSpans.push(trimmedSeg);
        let nextGood = cursor + 1;
        while (nextGood + SLOT_AD_EXTEND_WINDOW <= extEnd && windowBer(nextGood, bestP, d, SLOT_AD_EXTEND_WINDOW) > SLOT_AD_EXTEND_BER) {
          nextGood += 1;
        }
        segStart = nextGood;
        cursor = nextGood;
      } else {
        cursor += Math.max(1, Math.floor(SLOT_AD_EXTEND_WINDOW / 2));
      }
    }
    const tailSeg = trimSpan(segStart, extEnd);
    if (tailSeg) subSpans.push(tailSeg);

    let acceptedAny = false;
    for (const [subS, subE] of subSpans) {
      let errs = 0;
      let compared = 0;
      const distinct = new Set<number>();
      for (let w = subS; w < subE; w += 1) {
        const rw = w + d;
        if (ref.quiet[rw] && quiet[bestP][w]) continue;
        errs += wordErrors(ref.words[rw], phases[bestP][w]);
        compared += 1;
        if (distinct.size < SLOT_AD_MIN_DISTINCT) distinct.add(ref.words[rw]);
      }
      if (
        compared < (subE - subS) * SLOT_AD_MIN_ACTIVE_SHARE ||
        errs / (compared * BITS) > SLOT_AD_MAX_BER ||
        distinct.size < SLOT_AD_MIN_DISTINCT
      ) {
        continue;
      }
      const locStartSec = Math.max(raw.startSec, subS * H + reader.clockOffset(subS));
      const locEndSec = Math.min(raw.endSec, subE * H + reader.clockOffset(Math.max(subS, subE - 1)));
      const refStartSec = Math.max(slot.startSec, (subS + d) * H);
      const refEndSec = Math.min(slot.endSec, (subE + d) * H);
      if (locEndSec - locStartSec >= DAI_MIN_AD_SEC) {
        matches.push({ locStartSec, locEndSec, refStartSec, refEndSec, shiftSec });
        minRefW = subE + d;
        minLocW = subE;
        k = subE;
        acceptedAny = true;
      }
    }
    if (!acceptedAny) {
      k += SLOT_AD_STEP;
    }
  }
  return matches;
}

/** Splits an insertion/expanded-slot piece using Tier B verifier when available; unmatched remainders stay buttons. */
async function classifyUnaccountedSpan(
  reader: TrackReader,
  base: TrackGap,
  kind: 'knownSlotAd' | 'listenerOnlyInsertion',
  rawPiece: Span,
  trimmedPiece: Span
): Promise<TrackGap[]> {
  const { startSec: start, endSec: end } = trimmedPiece;
  if (end - start < DAI_MIN_AD_SEC) return [];
  const small = size(rawPiece) <= DAI_MAX_AUTO_AD_SEC;
  if (small && reader.input.verifyInsertionAds) {
    const confirmed = await reader.input.verifyInsertionAds({ reader, raw: { ...rawPiece }, trimmed: trimmedPiece });
    const clamped: TrackGap[] = [];
    for (const span of confirmed) {
      const s = Math.ceil(Math.max(start, span.startSec) * TENTHS) / TENTHS;
      const e = Math.floor(Math.min(end, span.endSec) * TENTHS) / TENTHS;
      if (e - s < DAI_MIN_AD_SEC || e - s > DAI_MAX_AUTO_AD_SEC) continue;
      clamped.push({ ...base, startSec: s, endSec: e, kind, action: 'auto' });
    }
    if (clamped.length > 0) {
      clamped.sort((x, y) => x.startSec - y.startSec || x.endSec - y.endSec);
      const combined: TrackGap[] = [];
      let cursor = start;
      for (const autoSpan of clamped) {
        const pieceStart = Math.max(cursor, start);
        const pieceEnd = autoSpan.startSec;
        if (pieceEnd - pieceStart >= DAI_MIN_AD_SEC) {
          combined.push({ ...base, startSec: pieceStart, endSec: pieceEnd, kind, action: 'button' });
        }
        combined.push(autoSpan);
        cursor = Math.max(cursor, autoSpan.endSec);
      }
      if (end - cursor >= DAI_MIN_AD_SEC) {
        combined.push({ ...base, startSec: cursor, endSec: end, kind, action: 'button' });
      }
      return combined;
    }
  }
  const auto = kind === 'listenerOnlyInsertion' && small && Boolean(reader.input.adEvidence?.({ ...rawPiece }));
  return [{ ...base, startSec: start, endSec: end, kind, action: auto ? 'auto' : 'button' }];
}

/** The listener has the server's audio over the whole slot, so its cues are as right here as there. */
function sharedEndToEnd(reader: TrackReader, raw: Span, slot: ServerAdSpan, hit: Hit | undefined): boolean {
  if (!hit) return false;
  const moved = movedBy(reader, hit);
  // The server's audio ends where its track ends, whatever length the ad times name.
  const slotEnd = slot.endSec === reader.ref.durationSec ? reader.ref.trackDurationSec ?? slot.endSec : slot.endSec;
  if (Math.abs(raw.startSec - slot.startSec - moved) > SHARED_CLOCK_SEC) return false;
  if (Math.abs(raw.endSec - slotEnd - moved) > SHARED_CLOCK_SEC) return false;
  // No margin is kept at the file's own start and end, so no new audio may stand there.
  if (raw.startSec === 0 && slot.startSec + moved > H) return false;
  if (raw.endSec === reader.fileSec && raw.endSec - slotEnd - moved > H) return false;
  const last = Math.min(reader.ref.words.length, reader.ready.length - hit.k + hit.r);
  return sameThroughout(reader, hit, Math.ceil(slot.startSec / H), Math.min(last, Math.floor(slotEnd / H)));
}

/**
 * All but `DAI_V2_SLOT_SLACK_SEC` of the server's slot continues the audio shared at this cue. A part at
 * another offset does not count: something was put in between, perhaps where the show really ends.
 */
function holdsWholeSlot(matches: readonly SlotAdMatch[], slot: ServerAdSpan, cueShiftSec: number): boolean {
  const held = matches
    .filter(m => sameShift(m.shiftSec, cueShiftSec))
    .reduce((sum, m) => sum + m.refEndSec - m.refStartSec, 0);
  return size(slot) - held <= DAI_V2_SLOT_SLACK_SEC;
}

/**
 * Authorizes a reliable known server ad slot strictly under the Round 2 owner rule
 * (Astra F1–F5, F13; GLM F1; DeepSeek F2):
 * - Verbatim matches to the server's own ad words inside `slot` auto-skip without snapping over
 *   any unmatched outer audio (Astra F5).
 * - Unmatched listener audio inside `slot` (including pre-roll and post-roll) may auto-skip ONLY
 *   when: (a) a real unmatched server ad counterpart exists (`uRefLen >= DAI_MIN_AD_SEC`),
 *   (b) each unmatched piece fits `uLocLen <= uRefLen + DAI_V2_SLOT_SLACK_SEC` (2.0 s), AND
 *   (c) the slot's TOTAL unmatched listener audio fits `totalUnmatchedLoc <= totalUnmatchedRef + DAI_V2_SLOT_SLACK_SEC`
 *   (slack applied AT MOST ONCE per slot). Everything else gets the Skip Ad button (or nothing if < 10 s).
 * - Adjacent authorized auto pieces merge ONLY when their underlying raw intervals touch (`<= 1 hop`)
 *   and the merged duration stays `<= DAI_MAX_AUTO_AD_SEC` (Astra F4, F13).
 * - Audio that both cuts share past a cue may be show the cue cut into. Unless the listener has
 *   the server's whole slot at that cue's offset, a match at its offset under `DAI_SHARED_AD_MIN_SEC` is not skipped
 *   automatically, and neither is unmatched audio beside it. A match at another offset was spliced
 *   in, so it is an ad (ADR-062).
 */
async function authorizeKnownSlot(
  reader: TrackReader,
  base: TrackGap,
  raw: Span,
  trimmed: Span,
  slot: ServerAdSpan,
  outer: boolean,
  sharedPastCue: { start?: Hit; end?: Hit }
): Promise<TrackGap[]> {
  const { startSec: start, endSec: end } = trimmed;
  const length = size(raw);
  const slotLen = size(slot);
  const sharedHit = sharedPastCue.start ?? sharedPastCue.end;
  if (length <= DAI_MAX_AUTO_AD_SEC && slotLen >= DAI_MIN_AD_SEC && sharedEndToEnd(reader, raw, slot, sharedHit)) {
    const sponsor = sponsorFor(slot, length);
    return [{ ...base, startSec: start, endSec: end, kind: 'knownSlotAd', action: 'auto', ...(sponsor ? { sponsor } : {}) }];
  }
  const matches = await matchServerSlotAdWords(reader, raw, slot);
  const inDoubt = (hit: Hit | undefined) => (hit && !holdsWholeSlot(matches, slot, movedBy(reader, hit)) ? hit : undefined);
  const doubtful: typeof sharedPastCue = { start: inDoubt(sharedPastCue.start), end: inDoubt(sharedPastCue.end) };
  const sharedHits = [doubtful.start, doubtful.end].filter((hit): hit is Hit => hit !== undefined);

  if (matches.length === 0) {
    const auto =
      sharedHits.length === 0 &&
      slotLen >= DAI_MIN_AD_SEC &&
      length <= DAI_MAX_AUTO_AD_SEC &&
      length <= slotLen + DAI_V2_SLOT_SLACK_SEC;
    if (auto) {
      const sponsor = sponsorFor(slot, length);
      return [{
        ...base,
        startSec: start,
        endSec: end,
        kind: 'knownSlotAd',
        action: 'auto',
        ...(sponsor ? { sponsor } : {}),
      }];
    }
    return classifyUnaccountedSpan(reader, base, 'knownSlotAd', raw, trimmed);
  }

  // First pass: collect every unmatched sub-span (including < 10 s stubs) to compute the single
  // slot-wide unmatched budget before deciding whether any unmatched piece may auto-skip (Astra F2).
  interface UnmatchedCandidate {
    uLocS: number;
    uLocE: number;
    uRefS: number;
    uRefE: number;
    isLeadingOuter: boolean;
    isTrailingOuter: boolean;
    /** It touches audio that both cuts share past a cue, so it may begin or end with show. */
    mayHoldShow: boolean;
  }
  const mayBeShow = (m: SlotAdMatch | undefined) =>
    m !== undefined &&
    m.locEndSec - m.locStartSec < DAI_SHARED_AD_MIN_SEC &&
    sharedHits.some(hit => sameShift(m.shiftSec, movedBy(reader, hit)));
  const unmatchedBySlot: (UnmatchedCandidate | null)[] = [];
  let totalUnmatchedLoc = 0;
  let totalUnmatchedRef = 0;
  let scanLoc = raw.startSec;
  let scanRef = slot.startSec;
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    if (m.locStartSec > scanLoc + H) {
      const uLocLen = m.locStartSec - scanLoc;
      const uRefLen = Math.max(0, m.refStartSec - scanRef);
      totalUnmatchedLoc += uLocLen;
      totalUnmatchedRef += uRefLen;
      unmatchedBySlot.push({
        uLocS: scanLoc,
        uLocE: m.locStartSec,
        uRefS: scanRef,
        uRefE: m.refStartSec,
        isLeadingOuter: i === 0 && outer,
        isTrailingOuter: false,
        mayHoldShow: (i === 0 && doubtful.start !== undefined) || mayBeShow(matches[i - 1]) || mayBeShow(m),
      });
    } else {
      unmatchedBySlot.push(null);
    }
    scanLoc = Math.max(scanLoc, m.locEndSec);
    scanRef = Math.max(scanRef, m.refEndSec);
  }
  let trailingUnmatched: UnmatchedCandidate | null = null;
  if (raw.endSec > scanLoc + H) {
    const uLocLen = raw.endSec - scanLoc;
    const uRefLen = Math.max(0, slot.endSec - scanRef);
    totalUnmatchedLoc += uLocLen;
    totalUnmatchedRef += uRefLen;
    trailingUnmatched = {
      uLocS: scanLoc,
      uLocE: raw.endSec,
      uRefS: scanRef,
      uRefE: slot.endSec,
      isLeadingOuter: false,
      isTrailingOuter: outer,
      mayHoldShow: doubtful.end !== undefined || mayBeShow(matches[matches.length - 1]),
    };
  }
  const slotUnmatchedWithinBudget = totalUnmatchedLoc <= totalUnmatchedRef + DAI_V2_SLOT_SLACK_SEC;

  // Piece-by-piece authorization around verbatim matched server ad words.
  const pieces: { startSec: number; endSec: number; action: 'auto' | 'button'; raw: Span }[] = [];

  const pushUnmatched = (u: UnmatchedCandidate | null) => {
    if (!u) return;
    const uLocLen = u.uLocE - u.uLocS;
    const uRefLen = Math.max(0, u.uRefE - u.uRefS);
    if (uLocLen < DAI_MIN_AD_SEC) return;
    const tStart = u.isLeadingOuter && start === 0
      ? 0
      : Math.ceil(Math.max(start, u.uLocS + DAI_SPLICE_MARGIN_SEC) * TENTHS) / TENTHS;
    const tEnd = u.isTrailingOuter && end === reader.fileSec
      ? reader.fileSec
      : Math.floor(Math.min(end, u.uLocE - DAI_SPLICE_MARGIN_SEC) * TENTHS) / TENTHS;
    if (tEnd - tStart < DAI_MIN_AD_SEC) return;
    const canAuto =
      !u.mayHoldShow &&
      slotUnmatchedWithinBudget &&
      uRefLen >= DAI_MIN_AD_SEC &&
      uLocLen <= DAI_MAX_AUTO_AD_SEC &&
      uLocLen <= uRefLen + DAI_V2_SLOT_SLACK_SEC;
    pieces.push({
      startSec: tStart,
      endSec: tEnd,
      action: canAuto ? 'auto' : 'button',
      raw: { startSec: u.uLocS, endSec: u.uLocE },
    });
  };

  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    pushUnmatched(unmatchedBySlot[i]);
    // Never snap a matched span over unmatched leading/trailing speech (Round 2, Astra F5):
    // only inherit outer `0` / `fileSec` when the verified match literally begins/ends within 1 hop.
    const atRawStart = m.locStartSec <= raw.startSec + H;
    const atRawEnd = m.locEndSec >= raw.endSec - H;
    const mStart = atRawStart
      ? start
      : Math.ceil(Math.max(start, m.locStartSec + DAI_SPLICE_MARGIN_SEC) * TENTHS) / TENTHS;
    const mEnd = atRawEnd
      ? end
      : Math.floor(Math.min(end, m.locEndSec - DAI_SPLICE_MARGIN_SEC) * TENTHS) / TENTHS;
    if (mEnd - mStart >= DAI_MIN_AD_SEC) {
      pieces.push({
        startSec: mStart,
        endSec: mEnd,
        action: mEnd - mStart <= DAI_MAX_AUTO_AD_SEC && !mayBeShow(m) ? 'auto' : 'button',
        raw: { startSec: m.locStartSec, endSec: m.locEndSec },
      });
    }
  }
  pushUnmatched(trailingUnmatched);
  if (sharedHits.length > 0 && pieces.every(p => p.action === 'button')) {
    return classifyUnaccountedSpan(reader, base, 'knownSlotAd', raw, trimmed);
  }

  // Merge adjacent auto pieces ONLY when their underlying authorized raw intervals touch (<= 1 hop)
  // AND the merged span remains within `DAI_MAX_AUTO_AD_SEC` (Round 2, Astra F4 & F13).
  const merged: typeof pieces = [];
  for (const p of pieces) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.action === 'auto' &&
      p.action === 'auto' &&
      p.raw.startSec <= prev.raw.endSec + H &&
      Math.max(prev.endSec, p.endSec) - prev.startSec <= DAI_MAX_AUTO_AD_SEC
    ) {
      prev.endSec = Math.max(prev.endSec, p.endSec);
      prev.raw = { startSec: prev.raw.startSec, endSec: Math.max(prev.raw.endSec, p.raw.endSec) };
    } else {
      merged.push({ ...p });
    }
  }

  const out: TrackGap[] = [];
  for (const p of merged) {
    if (p.action === 'auto' && p.endSec - p.startSec <= DAI_MAX_AUTO_AD_SEC) {
      const sponsor = merged.length === 1 ? sponsorFor(slot, length) : undefined;
      out.push({
        ...base,
        startSec: p.startSec,
        endSec: p.endSec,
        kind: 'knownSlotAd',
        action: 'auto',
        ...(sponsor ? { sponsor } : {}),
      });
    } else {
      out.push(...await classifyUnaccountedSpan(reader, base, 'knownSlotAd', p.raw, { startSec: p.startSec, endSec: p.endSec }));
    }
  }
  return out;
}

function coverage(ref: ReferenceTrack, runs: ShowRun[]) {
  const total = ref.durationSec - ref.ads.reduce((sum, slot) => sum + size(slot), 0);
  let covered = 0;
  let cursor = 0;
  for (const run of runs) {
    const first = Math.max(cursor, run.start.referenceSec);
    const last = Math.max(first, run.end.referenceSec);
    covered += last - first;
    cursor = last;
  }
  return total > 0 ? Math.min(1, covered / total) : 0;
}

/** First and last reference seconds that are show (outside outer pre-roll / post-roll ads). */
function showBounds(ref: ReferenceTrack): Span {
  const firstAd = ref.ads[0];
  const lastAd = ref.ads[ref.ads.length - 1];
  const startSec = firstAd && firstAd.startSec <= SLOT_EPSILON_SEC ? firstAd.endSec : 0;
  const endSec = lastAd && lastAd.endSec >= ref.durationSec - SLOT_EPSILON_SEC ? lastAd.startSec : ref.durationSec;
  return { startSec, endSec };
}

/**
 * Requires evidence away from cut furniture (intro/outro music shared across episodes, ADR-049):
 * - Single run: >= 3 probes and >= 60 s of matched show.
 * - Multi-run: >= 3 runs, OR a run not touching the outermost show start/end, OR at least one run
 *   spanning >= 60 s of continuous show (extending well past intro/outro furniture).
 */
function evidence(ref: ReferenceTrack, runs: ShowRun[]) {
  if (runs.length === 0) return false;
  if (runs.length === 1) {
    const run = runs[0];
    return run.probes >= 3 && run.end.referenceSec - run.start.referenceSec >= MIN_INTERIOR_SEC;
  }
  if (runs.length >= 3) return true;
  const bounds = showBounds(ref);
  const touchesStart = runs[0].start.referenceSec <= bounds.startSec + FURNITURE_EDGE_SEC;
  const touchesEnd = runs[runs.length - 1].end.referenceSec >= bounds.endSec - FURNITURE_EDGE_SEC;
  if (!touchesStart || !touchesEnd) return true;
  return runs.some(r => r.end.referenceSec - r.start.referenceSec >= MIN_INTERIOR_SEC);
}

function matchingSlot(ads: readonly ServerAdSpan[], reference: Span): ServerAdSpan | undefined {
  return ads.find(
    s => Math.abs(s.startSec - reference.startSec) <= SLOT_EPSILON_SEC &&
      Math.abs(s.endSec - reference.endSec) <= SLOT_EPSILON_SEC
  );
}

/**
 * Matches a known slot even when an unreliable edge left `reference` slightly inside the adjacent
 * show block, provided NO intervening show block separates `left` and `right` on the reference.
 */
function enclosingKnownSlot(ads: readonly ServerAdSpan[], reference: Span, maxSlackSec = 10): ServerAdSpan | undefined {
  const exact = matchingSlot(ads, reference);
  if (exact) return exact;
  const overlapping = ads.filter(s => s.startSec < reference.endSec && s.endSec > reference.startSec);
  if (overlapping.length !== 1) return undefined;
  const slot = overlapping[0];
  // Must contain the whole slot without crossing into another ad or > maxSlackSec of missing show.
  const leftSlack = slot.startSec - reference.startSec;
  const rightSlack = reference.endSec - slot.endSec;
  if (leftSlack >= -SLOT_EPSILON_SEC && rightSlack >= -SLOT_EPSILON_SEC && leftSlack <= maxSlackSec && rightSlack <= maxSlackSec) {
    return slot;
  }
  return undefined;
}

function sponsorFor(slot: ServerAdSpan, rawLength: number): string | undefined {
  if (!slot.sponsor) return undefined;
  return Math.abs(size(slot) - rawLength) <= SAME_AD_SPONSOR_SEC ? slot.sponsor : undefined;
}

async function gapsBetween(reader: TrackReader, left?: ShowRun, right?: ShowRun): Promise<TrackGap[]> {
  const a = left?.end;
  const b = right?.start;
  const raw = { startSec: a?.listenerSec ?? 0, endSec: b?.listenerSec ?? reader.fileSec };
  const reference = { startSec: a?.referenceSec ?? 0, endSec: b?.referenceSec ?? reader.ref.durationSec };
  if (size(raw) <= 0 || (size(raw) <= CLOCK_SEC && Math.abs(size(reference)) <= CLOCK_SEC)) return [];

  const edgesReliable = (!a || a.reliable) && (!b || b.reliable);
  const outer = !a || !b;
  const base: TrackGap = { ...raw, raw, reference, kind: 'uncertain', action: 'none' };

  // Unreliable edge: listener-only insertions stay withheld, while a known server slot degrades
  // safely to the Skip Ad button using ADR-049's 1 s safety margin PLUS any reference-side slack
  // so an edge that stopped early inside show never produces a button over known show (Neon F4).
  // Outer gaps with positive unanchored reference slack (1–10 s intro/outro before/after an outer
  // ad) are withheld completely so the button cannot land on unanchored show (Round 2, Neon F1).
  if (!edgesReliable) {
    const slot = !overlaps(reader.ref.possibleAds, reference.startSec, reference.endSec)
      ? enclosingKnownSlot(reader.ref.ads, reference)
      : undefined;
    if (!slot || size(raw) > MANUAL_SEC) return [{ ...base, withheld: 'edge' }];
    const leftSlack = Math.max(0, slot.startSec - reference.startSec);
    const rightSlack = Math.max(0, reference.endSec - slot.endSec);
    if ((!a && leftSlack > SLOT_EPSILON_SEC) || (!b && rightSlack > SLOT_EPSILON_SEC)) {
      return [{ ...base, withheld: 'edge' }];
    }
    const start = a ? Math.ceil((a.latestSec + leftSlack + DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS : 0;
    const end = b ? Math.floor((b.earliestSec - rightSlack - DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS : reader.fileSec;
    if (end - start < DAI_MIN_AD_SEC) return [{ ...base, withheld: 'edge' }];
    const veto = await interiorVeto(reader, { startSec: start, endSec: end });
    if (veto) return [{ ...base, withheld: veto }];
    return [{ ...base, startSec: start, endSec: end, kind: 'knownSlotAd', action: 'button' }];
  }

  const start = a ? Math.ceil((a.latestSec + DAI_SPLICE_MARGIN_SEC) * TENTHS) / TENTHS : 0;
  const end = b ? Math.floor((b.earliestSec - DAI_SPLICE_MARGIN_SEC) * TENTHS) / TENTHS : reader.fileSec;
  if (end - start < DAI_MIN_AD_SEC) return [{ ...base, withheld: 'short' }];
  if (size(raw) > MANUAL_SEC) return [{ ...base, withheld: 'long' }];

  const { ads, possibleAds } = reader.ref;
  const overlapsPossible = overlaps(possibleAds, reference.startSec, reference.endSec);
  const slot = !overlapsPossible ? matchingSlot(ads, reference) : undefined;
  const isListenerOnly = !overlapsPossible && !slot &&
    Math.abs(size(reference)) <= CLOCK_SEC && !overlaps(ads, reference.startSec, reference.endSec);

  const veto = await interiorVeto(reader, { startSec: start, endSec: end });
  if (veto) return [{ ...base, withheld: veto }];

  const trimmed = { startSec: start, endSec: end };

  if (slot) {
    return authorizeKnownSlot(reader, base, raw, trimmed, slot, outer, {
      start: a?.shared,
      end: b?.shared,
    });
  }

  if (isListenerOnly) {
    return classifyUnaccountedSpan(reader, base, 'listenerOnlyInsertion', raw, trimmed);
  }

  // A known slot whose server cue missed the splice by > 0.6 s stays a button, as far off as at an
  // unreliable edge: a better proven edge never takes a button away (1 s inward plus any
  // reference-side slack, Astra F5 / verification X2 / Neon F4). Outer gaps with positive unanchored
  // reference slack are withheld rather than anchoring over show (Round 2, Neon F1).
  const lateSlot = !overlapsPossible ? enclosingKnownSlot(ads, reference) : undefined;
  if (lateSlot) {
    const leftSlack = Math.max(0, lateSlot.startSec - reference.startSec);
    const rightSlack = Math.max(0, reference.endSec - lateSlot.endSec);
    if (!((!a && leftSlack > SLOT_EPSILON_SEC) || (!b && rightSlack > SLOT_EPSILON_SEC))) {
      const safeStart = a ? Math.ceil((a.latestSec + leftSlack + DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS : 0;
      const safeEnd = b ? Math.floor((b.earliestSec - rightSlack - DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS : reader.fileSec;
      if (safeEnd - safeStart >= DAI_MIN_AD_SEC) {
        return [{ ...base, startSec: safeStart, endSec: safeEnd, kind: 'knownSlotAd', action: 'button' }];
      }
    }
  }

  return [{ ...base, startSec: start, endSec: end, withheld: 'referenceEdit' }];
}

/**
 * Shifts server `possibleAds` wholly inside one unbroken show run onto the listener's clock
 * (button only). Uses the run's true matched-anchor shift (with bounded lag search across both
 * phases; Astra F11 / Neon F4 / Carbon F3), checks local 2 s continuity windows to trim/split
 * short replaced show spans (Astra F10), and runs `interiorVeto` before emitting any button (Astra F9).
 */
async function movedPossibleAds(reader: TrackReader, runs: readonly ShowRun[]): Promise<TrackGap[]> {
  const out: TrackGap[] = [];
  for (const ad of reader.ref.possibleAds) {
    const run = runs.find(r => r.start.referenceSec <= ad.startSec + SLOT_EPSILON_SEC && r.end.referenceSec >= ad.endSec - SLOT_EPSILON_SEC);
    if (!run) continue;
    let offset: number;
    if (run.anchorShiftSec !== undefined && (run.anchorShiftDriftSec ?? 0) <= CLOCK_SEC) {
      offset = run.anchorShiftSec;
    } else {
      const startShift = run.start.listenerSec - run.start.referenceSec;
      const endShift = run.end.listenerSec - run.end.referenceSec;
      if (Math.abs(startShift - endShift) > CLOCK_SEC) continue;
      offset = (startShift + endShift) / 2;
    }
    const raw = { startSec: Math.max(0, ad.startSec + offset), endSec: Math.min(reader.fileSec, ad.endSec + offset) };
    const start = Math.ceil((raw.startSec + DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS;
    const end = Math.floor((raw.endSec - DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS;
    if (end - start < DAI_MIN_AD_SEC || size(raw) > MANUAL_SEC) continue;

    // Ensure the listener span is decoded before checking continuity and interior show veto.
    const locS = Math.max(0, Math.floor(start / H));
    const locE = Math.min(reader.ready.length, Math.ceil(end / H));
    if (locE <= locS) continue;
    if (reader.ready.subarray(locS, locE).includes(0)) {
      await reader.read(locS, locE);
    }
    if (reader.ready.subarray(locS, locE).includes(0)) continue;

    // Locate the best matching `(phase, integer word offset)` in a narrow neighborhood around the
    // run's true anchor offset so half-hop phase rounding or whole-second splice rounding never
    // suppresses valid possibleAds (Astra F11 / Neon F4 / Carbon F3).
    const baseOffsetW = Math.round(offset / H);
    let bestBer = 1;
    let bestP = 0;
    let bestOffsetW = baseOffsetW;
    for (let p = 0; p < reader.phases.length; p += 1) {
      const phase = reader.phases[p];
      const lq = reader.quiet[p];
      for (let d = baseOffsetW - POSSIBLE_AD_LAG_SEARCH_WORDS; d <= baseOffsetW + POSSIBLE_AD_LAG_SEARCH_WORDS; d += 1) {
        let errs = 0;
        let compared = 0;
        for (let k = locS; k < locE; k += 1) {
          const r = k - d;
          if (r < 0 || r >= reader.ref.words.length) continue;
          if (reader.ref.quiet[r] && lq[k]) continue;
          errs += wordErrors(reader.ref.words[r], phase[k]);
          compared += 1;
        }
        if (compared >= (locE - locS) * POSSIBLE_AD_MIN_COMPARED_SHARE) {
          const ber = errs / (compared * BITS);
          if (ber < bestBer) {
            bestBer = ber;
            bestP = p;
            bestOffsetW = d;
          }
        }
      }
    }
    if (bestBer > POSSIBLE_AD_MAX_BER) continue;

    // Verify local continuity across ~2 s windows so a short (< 8 s) replayed show slice inside
    // a longer possibleAd cannot hide behind the full-span BER average (Round 2, Astra F10).
    const phase = reader.phases[bestP];
    const lq = reader.quiet[bestP];
    const windowOk = (wStart: number, wEnd: number): boolean => {
      let errs = 0;
      let compared = 0;
      for (let k = wStart; k < wEnd; k += 1) {
        const r = k - bestOffsetW;
        if (r < 0 || r >= reader.ref.words.length) return false;
        if (reader.ref.quiet[r] && lq[k]) continue;
        errs += wordErrors(reader.ref.words[r], phase[k]);
        compared += 1;
      }
      if (compared < Math.ceil((wEnd - wStart) * 0.25)) return true;
      return errs / (compared * BITS) <= POSSIBLE_AD_WINDOW_MAX_BER;
    };

    const goodWords = new Uint8Array(locE - locS);
    if (locE - locS <= POSSIBLE_AD_WINDOW_WORDS) {
      if (windowOk(locS, locE)) goodWords.fill(1);
    } else {
      for (let w = locS; w + POSSIBLE_AD_WINDOW_WORDS <= locE; w += POSSIBLE_AD_WINDOW_STEP) {
        if (windowOk(w, w + POSSIBLE_AD_WINDOW_WORDS)) {
          goodWords.fill(1, w - locS, w + POSSIBLE_AD_WINDOW_WORDS - locS);
        }
      }
      if (windowOk(locE - POSSIBLE_AD_WINDOW_WORDS, locE)) {
        goodWords.fill(1, locE - POSSIBLE_AD_WINDOW_WORDS - locS, locE - locS);
      }
    }

    // Extract maximal continuous agreeing sub-spans, trim inward around any break, and veto each.
    let segW = 0;
    while (segW < goodWords.length) {
      if (!goodWords[segW]) { segW += 1; continue; }
      let segEndW = segW;
      while (segEndW < goodWords.length && goodWords[segEndW]) segEndW += 1;
      const touchesStart = segW === 0;
      const touchesEnd = segEndW === goodWords.length;
      const pieceStart = touchesStart
        ? start
        : Math.ceil(Math.max(start, (locS + segW) * H + DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS;
      const pieceEnd = touchesEnd
        ? end
        : Math.floor(Math.min(end, (locS + segEndW) * H - DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS;
      if (pieceEnd - pieceStart >= DAI_MIN_AD_SEC) {
        if (!(await interiorVeto(reader, { startSec: pieceStart, endSec: pieceEnd }))) {
          out.push({
            startSec: pieceStart,
            endSec: pieceEnd,
            raw: touchesStart && touchesEnd ? raw : { startSec: (locS + segW) * H, endSec: (locS + segEndW) * H },
            reference: { startSec: ad.startSec, endSec: ad.endSec },
            kind: 'serverPossibleAd',
            action: 'button',
          });
        }
      }
      segW = segEndW;
    }
  }
  return out;
}

/**
 * Adjacent projections can disagree by a hop. Only reconcile inside the uncertainty intervals.
 * When two adjacent runs share the exact same physical offset with no server ad between them and
 * both edge walks proved continuous agreeing show straight past each other (e.g. across a brief
 * low-activity pause that split probe grouping), merge them into one continuous show run.
 * Two runs at different offsets claiming the same audio beyond uncertainty remain a conflicting path.
 */
function reconcile(runs: ShowRun[], ads: readonly ServerAdSpan[]) {
  const SAME_RUN_OFFSET_SEC = 0.25;
  for (let i = 1; i < runs.length; i += 1) {
    const left = runs[i - 1].end;
    const right = runs[i].start;
    if (
      left.listenerSec > right.listenerSec &&
      left.referenceSec > right.referenceSec &&
      Math.abs((left.listenerSec - left.referenceSec) - (right.listenerSec - right.referenceSec)) <= SAME_RUN_OFFSET_SEC &&
      !overlaps(ads, right.referenceSec, left.referenceSec)
    ) {
      const mergedAnchorShift =
        runs[i - 1].anchorShiftSec !== undefined && runs[i].anchorShiftSec !== undefined
          ? (runs[i - 1].anchorShiftSec! + runs[i].anchorShiftSec!) / 2
          : runs[i - 1].anchorShiftSec ?? runs[i].anchorShiftSec;
      const mergedAnchorDrift =
        runs[i - 1].anchorShiftSec !== undefined && runs[i].anchorShiftSec !== undefined
          ? Math.max(
              runs[i - 1].anchorShiftDriftSec ?? 0,
              runs[i].anchorShiftDriftSec ?? 0,
              Math.abs(runs[i - 1].anchorShiftSec! - runs[i].anchorShiftSec!)
            )
          : runs[i - 1].anchorShiftDriftSec ?? runs[i].anchorShiftDriftSec;
      runs[i - 1] = {
        start: runs[i - 1].start,
        end: runs[i].end,
        probes: runs[i - 1].probes + runs[i].probes,
        ...(mergedAnchorShift !== undefined ? { anchorShiftSec: mergedAnchorShift } : {}),
        ...(mergedAnchorDrift !== undefined ? { anchorShiftDriftSec: mergedAnchorDrift } : {}),
      };
      runs.splice(i, 1);
      i -= 1;
      continue;
    }
    if (left.listenerSec > right.listenerSec) {
      const join = (left.listenerSec + right.listenerSec) / 2;
      if (join < left.earliestSec || join > right.latestSec) return false;
      left.listenerSec = right.listenerSec = join;
    }
    if (left.referenceSec > right.referenceSec) {
      if (left.referenceSec - right.referenceSec > CLOCK_SEC) return false;
      left.referenceSec = right.referenceSec = (left.referenceSec + right.referenceSec) / 2;
    }
  }
  return true;
}

async function match(reader: TrackReader) {
  await reader.open();
  const chain = reader.lastStart > 0 ? await findRuns(reader) : [];
  const runs: ShowRun[] = [];
  for (const group of chain) runs.push(await showRun(reader, group));
  if (!reconcile(runs, reader.ref.ads)) return { status: 'divergent' as const, runs: [], gaps: [], coverage: 0 };
  const share = coverage(reader.ref, runs);
  const gaps: TrackGap[] = [];
  const aligned = share >= DAI_COVERAGE_MIN && evidence(reader.ref, runs);
  if (aligned) {
    // Joined after the verdict: a tail rests on the run before it and is no evidence of its own.
    const tail = await tailRun(reader, chain[chain.length - 1].last, runs[runs.length - 1]);
    if (tail) runs.push(tail);
    for (let i = 0; i <= runs.length; i += 1) {
      gaps.push(...await gapsBetween(reader, runs[i - 1], runs[i]));
    }
    gaps.push(...await movedPossibleAds(reader, runs));
    gaps.sort((x, y) => x.startSec - y.startSec || x.endSec - y.endSec);
  }
  reader.checkpoint();
  return { status: aligned ? 'aligned' as const : 'divergent' as const, runs, gaps, coverage: share };
}

export async function alignDaiTrack(input: TrackInput): Promise<TrackResult> {
  const reader = new TrackReader(input);
  try {
    return { ...await match(reader), decodedSec: reader.decodedSec, elapsedMs: reader.elapsedMs };
  } catch (error) {
    if (!(error instanceof DaiAlignStop)) throw error;
    return {
      status: 'failed', reason: error.reason, coverage: 0, runs: [], gaps: [],
      decodedSec: reader.decodedSec, elapsedMs: reader.elapsedMs,
    };
  } finally {
    reader.close();
  }
}

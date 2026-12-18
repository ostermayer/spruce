/** Tier A aligns a download to one edition. Only an actual shared slot authorizes an automatic skip. */
import { DAI_ANCHOR_WORDS } from './daiAnchors';
import { DAI_EDGE_SAFETY_SEC, DAI_MAX_AUTO_AD_SEC, DAI_MIN_AD_SEC, DAI_OUTER_SLOT_TOLERANCE_SEC } from './daiAds';
import { DAI_COVERAGE_MIN } from './daiAlignment';
import { DAI_SPLICE_MARGIN_SEC } from './daiEdges';
import { DAI_FP_BITS_PER_FRAME as BITS, DAI_FP_HOP_SEC as H, wordErrors } from './daiFingerprint';
import { DaiAlignStop, DaiFailReason } from './daiSearch';
import { ShowRun, showRun } from './daiTrackEdges';
import { interiorVeto, findRuns, MANUAL_SEC, overlaps } from './daiTrackProbes';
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

const CLOCK_SEC = 1;
const MIN_INTERIOR_SEC = 60;
const FURNITURE_EDGE_SEC = 2;
const SLOT_EPSILON_SEC = 0.002;
const SAME_AD_SPONSOR_SEC = 3;
const TENTHS = 10;
const SLOT_AD_MATCH_WORDS = DAI_ANCHOR_WORDS;
const SLOT_AD_STEP = 31;
const SLOT_AD_MAX_BER = 0.28;
const SLOT_AD_EXTEND_WINDOW = 12;
const SLOT_AD_EXTEND_BER = 0.3;
const SLOT_AD_MIN_ACTIVE_SHARE = 0.6;
const SLOT_AD_MIN_DISTINCT = 24;
const POSSIBLE_AD_MAX_BER = 0.3;
const POSSIBLE_AD_MIN_COMPARED_SHARE = 0.6;
const size = (s: Span) => s.endSec - s.startSec;

interface SlotAdMatch {
  locStartSec: number;
  locEndSec: number;
  refStartSec: number;
  refEndSec: number;
}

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
  const locS = Math.max(0, Math.floor(raw.startSec / H));
  const locE = Math.min(ready.length, Math.ceil(raw.endSec / H));
  if (refE - refS < SLOT_AD_MATCH_WORDS || locE - locS < SLOT_AD_MATCH_WORDS) return [];
  if (ready.subarray(locS, locE).includes(0)) return [];

  const matches: SlotAdMatch[] = [];
  let minRefW = refS;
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
      if (kw < locS || kw >= locE || rw < minRefW || rw >= refE) break;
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
    let extStart = k;
    while (extStart > locS && extStart + d > minRefW) {
      const step = Math.min(SLOT_AD_EXTEND_WINDOW, extStart - locS, extStart + d - minRefW);
      if (windowBer(extStart - step, bestP, d, step) <= SLOT_AD_EXTEND_BER) extStart -= step;
      else break;
    }
    while (extStart > locS && extStart + d > minRefW) {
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

    const locStartSec = Math.max(raw.startSec, extStart * H + reader.clockOffset(extStart));
    const locEndSec = Math.min(raw.endSec, extEnd * H + reader.clockOffset(Math.max(extStart, extEnd - 1)));
    const refStartSec = Math.max(slot.startSec, (extStart + d) * H);
    const refEndSec = Math.min(slot.endSec, (extEnd + d) * H);
    if (locEndSec - locStartSec >= DAI_MIN_AD_SEC) {
      matches.push({ locStartSec, locEndSec, refStartSec, refEndSec });
      minRefW = extEnd + d;
      k = extEnd;
    } else {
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

/**
 * Authorizes a reliable known server ad slot without ever auto-skipping unaccounted expanded audio
 * (Astra F2): verbatim server-ad matches inside the gap always auto-skip; unmatched sub-gaps
 * auto-skip ONLY when a real unmatched server ad slot exists there (`>= 10 s`) and the local
 * audio stays within `slot + DAI_OUTER_SLOT_TOLERANCE_SEC` (15 s). Extra interview audio or a new
 * cold open before an unchanged pre-roll stays manual (button) or is left unskipped if < 10 s.
 */
async function authorizeKnownSlot(
  reader: TrackReader,
  base: TrackGap,
  raw: Span,
  trimmed: Span,
  slot: ServerAdSpan,
  outer: boolean
): Promise<TrackGap[]> {
  const { startSec: start, endSec: end } = trimmed;
  const length = size(raw);
  const slotLen = size(slot);
  const matches = await matchServerSlotAdWords(reader, raw, slot);

  if (matches.length === 0) {
    const auto = length <= DAI_MAX_AUTO_AD_SEC && length <= slotLen + DAI_OUTER_SLOT_TOLERANCE_SEC;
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

  // Piece-by-piece authorization around matched server ad words.
  const pieces: { startSec: number; endSec: number; action: 'auto' | 'button'; raw: Span }[] = [];
  let locCursor = raw.startSec;
  let refCursor = slot.startSec;

  const pushUnmatched = (uLocS: number, uLocE: number, uRefS: number, uRefE: number, isLeadingOuter: boolean, isTrailingOuter: boolean) => {
    const uLocLen = uLocE - uLocS;
    const uRefLen = Math.max(0, uRefE - uRefS);
    if (uLocLen < DAI_MIN_AD_SEC) return;
    const tStart = isLeadingOuter && start === 0
      ? 0
      : Math.ceil(Math.max(start, uLocS + DAI_SPLICE_MARGIN_SEC) * TENTHS) / TENTHS;
    const tEnd = isTrailingOuter && end === reader.fileSec
      ? reader.fileSec
      : Math.floor(Math.min(end, uLocE - DAI_SPLICE_MARGIN_SEC) * TENTHS) / TENTHS;
    if (tEnd - tStart < DAI_MIN_AD_SEC) return;
    const canAuto =
      uRefLen >= DAI_MIN_AD_SEC &&
      uLocLen <= DAI_MAX_AUTO_AD_SEC &&
      uLocLen <= uRefLen + DAI_OUTER_SLOT_TOLERANCE_SEC;
    pieces.push({
      startSec: tStart,
      endSec: tEnd,
      action: canAuto ? 'auto' : 'button',
      raw: { startSec: uLocS, endSec: uLocE },
    });
  };

  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    if (m.locStartSec > locCursor) {
      pushUnmatched(locCursor, m.locStartSec, refCursor, m.refStartSec, i === 0 && outer, false);
    }
    const atRawStart = m.locStartSec <= raw.startSec + 0.6;
    const atRawEnd = m.locEndSec >= raw.endSec - 0.6;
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
        action: 'auto',
        raw: { startSec: m.locStartSec, endSec: m.locEndSec },
      });
    }
    locCursor = Math.max(locCursor, m.locEndSec);
    refCursor = Math.max(refCursor, m.refEndSec);
  }
  if (raw.endSec > locCursor) {
    pushUnmatched(locCursor, raw.endSec, refCursor, slot.endSec, false, outer);
  }

  // Merge adjacent auto pieces separated only by interior splice trim (< 2 s) and run Tier B on buttons if enabled.
  const merged: typeof pieces = [];
  for (const p of pieces) {
    const prev = merged[merged.length - 1];
    if (prev && prev.action === 'auto' && p.action === 'auto' && p.startSec - prev.endSec <= 2) {
      prev.endSec = Math.max(prev.endSec, p.endSec);
      prev.raw = { startSec: prev.raw.startSec, endSec: Math.max(prev.raw.endSec, p.raw.endSec) };
    } else {
      merged.push({ ...p });
    }
  }

  const out: TrackGap[] = [];
  for (const p of merged) {
    if (p.action === 'auto') {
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
  if (!edgesReliable) {
    const slot = !overlaps(reader.ref.possibleAds, reference.startSec, reference.endSec)
      ? enclosingKnownSlot(reader.ref.ads, reference)
      : undefined;
    if (!slot || size(raw) > MANUAL_SEC) return [{ ...base, withheld: 'edge' }];
    const leftSlack = Math.max(0, slot.startSec - reference.startSec);
    const rightSlack = Math.max(0, reference.endSec - slot.endSec);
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
    return authorizeKnownSlot(reader, base, raw, trimmed, slot, outer);
  }

  if (isListenerOnly) {
    return classifyUnaccountedSpan(reader, base, 'listenerOnlyInsertion', raw, trimmed);
  }

  // A known slot whose server cue missed the splice by > 0.6 s (<= 2 s) stays a button (1 s inward
  // plus any reference-side slack, Astra F5 / verification X2 / Neon F4).
  const lateSlot = !overlapsPossible ? enclosingKnownSlot(ads, reference, 2) : undefined;
  if (lateSlot) {
    const leftSlack = Math.max(0, lateSlot.startSec - reference.startSec);
    const rightSlack = Math.max(0, reference.endSec - lateSlot.endSec);
    const safeStart = a ? Math.ceil((a.latestSec + leftSlack + DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS : 0;
    const safeEnd = b ? Math.floor((b.earliestSec - rightSlack - DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS : reader.fileSec;
    if (safeEnd - safeStart >= DAI_MIN_AD_SEC) {
      return [{ ...base, startSec: safeStart, endSec: safeEnd, kind: 'knownSlotAd', action: 'button' }];
    }
  }

  return [{ ...base, startSec: start, endSec: end, withheld: 'referenceEdit' }];
}

/**
 * Shifts server `possibleAds` wholly inside one unbroken show run onto the listener's clock
 * (button only), verifying the listener's audio inside the span actually matches the server's
 * possibleAd and contains no replayed reference show audio (Astra F9).
 */
async function movedPossibleAds(reader: TrackReader, runs: readonly ShowRun[]): Promise<TrackGap[]> {
  const out: TrackGap[] = [];
  for (const ad of reader.ref.possibleAds) {
    const run = runs.find(r => r.start.referenceSec <= ad.startSec + SLOT_EPSILON_SEC && r.end.referenceSec >= ad.endSec - SLOT_EPSILON_SEC);
    if (!run) continue;
    const startShift = run.start.listenerSec - run.start.referenceSec;
    const endShift = run.end.listenerSec - run.end.referenceSec;
    if (Math.abs(startShift - endShift) > CLOCK_SEC) continue;
    const offset = (startShift + endShift) / 2;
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

    // Verify listener audio still follows the server's possibleAd at this offset (suppresses equal-length replacements).
    const refOffsetW = Math.round(offset / H);
    let bestBer = 1;
    for (let p = 0; p < reader.phases.length; p += 1) {
      let errs = 0;
      let compared = 0;
      const phase = reader.phases[p];
      const lq = reader.quiet[p];
      for (let k = locS; k < locE; k += 1) {
        const r = k - refOffsetW;
        if (r < 0 || r >= reader.ref.words.length) continue;
        if (reader.ref.quiet[r] && lq[k]) continue;
        errs += wordErrors(reader.ref.words[r], phase[k]);
        compared += 1;
      }
      if (compared >= (locE - locS) * POSSIBLE_AD_MIN_COMPARED_SHARE) {
        bestBer = Math.min(bestBer, errs / (compared * BITS));
      }
    }
    if (bestBer > POSSIBLE_AD_MAX_BER) continue;
    if (await interiorVeto(reader, { startSec: start, endSec: end })) continue;

    out.push({
      startSec: start,
      endSec: end,
      raw,
      reference: { startSec: ad.startSec, endSec: ad.endSec },
      kind: 'serverPossibleAd',
      action: 'button',
    });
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
      runs[i - 1] = {
        start: runs[i - 1].start,
        end: runs[i].end,
        probes: runs[i - 1].probes + runs[i].probes,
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

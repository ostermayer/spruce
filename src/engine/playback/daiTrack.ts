/** Tier A aligns a download to one edition. Only an actual shared slot authorizes an automatic skip. */
import { DAI_EDGE_SAFETY_SEC, DAI_MAX_AUTO_AD_SEC, DAI_MIN_AD_SEC, DAI_OUTER_SLOT_TOLERANCE_SEC } from './daiAds';
import { DAI_COVERAGE_MIN } from './daiAlignment';
import { DAI_SPLICE_MARGIN_SEC } from './daiEdges';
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
const size = (s: Span) => s.endSec - s.startSec;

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
  // safely to the Skip Ad button using ADR-049's 1 s safety margin (never skipping show).
  if (!edgesReliable) {
    const slot = !overlaps(reader.ref.possibleAds, reference.startSec, reference.endSec)
      ? enclosingKnownSlot(reader.ref.ads, reference)
      : undefined;
    if (!slot || size(raw) > MANUAL_SEC) return [{ ...base, withheld: 'edge' }];
    const start = a ? Math.ceil((a.latestSec + DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS : 0;
    const end = b ? Math.floor((b.earliestSec - DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS : reader.fileSec;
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
  const length = size(raw);
  const small = length <= DAI_MAX_AUTO_AD_SEC;

  if (slot) {
    const auto = small && (!outer || length <= size(slot) + DAI_OUTER_SLOT_TOLERANCE_SEC);
    const sponsor = auto ? sponsorFor(slot, length) : undefined;
    return [{
      ...base,
      startSec: start,
      endSec: end,
      kind: 'knownSlotAd',
      action: auto ? 'auto' : 'button',
      ...(sponsor ? { sponsor } : {}),
    }];
  }

  if (isListenerOnly) {
    if (small && reader.input.verifyInsertionAds) {
      const confirmed = await reader.input.verifyInsertionAds({ reader, raw: { ...raw }, trimmed });
      const clamped: TrackGap[] = [];
      for (const span of confirmed) {
        const s = Math.ceil(Math.max(start, span.startSec) * TENTHS) / TENTHS;
        const e = Math.floor(Math.min(end, span.endSec) * TENTHS) / TENTHS;
        if (e - s < DAI_MIN_AD_SEC || e - s > DAI_MAX_AUTO_AD_SEC) continue;
        clamped.push({ ...base, startSec: s, endSec: e, kind: 'listenerOnlyInsertion', action: 'auto' });
      }
      if (clamped.length > 0) {
        // Keep unmatched >= 10 s leading, interior, or trailing pieces of the insertion as manual
        // Skip Ad buttons only — never auto-skip unmatched audio (Revision 2 §2).
        clamped.sort((x, y) => x.startSec - y.startSec || x.endSec - y.endSec);
        const combined: TrackGap[] = [];
        let cursor = start;
        for (const autoSpan of clamped) {
          const pieceStart = Math.max(cursor, start);
          const pieceEnd = autoSpan.startSec;
          if (pieceEnd - pieceStart >= DAI_MIN_AD_SEC) {
            combined.push({ ...base, startSec: pieceStart, endSec: pieceEnd, kind: 'listenerOnlyInsertion', action: 'button' });
          }
          combined.push(autoSpan);
          cursor = Math.max(cursor, autoSpan.endSec);
        }
        if (end - cursor >= DAI_MIN_AD_SEC) {
          combined.push({ ...base, startSec: cursor, endSec: end, kind: 'listenerOnlyInsertion', action: 'button' });
        }
        return combined;
      }
    }
    const auto = small && Boolean(reader.input.adEvidence?.({ ...raw }));
    return [{ ...base, startSec: start, endSec: end, kind: 'listenerOnlyInsertion', action: auto ? 'auto' : 'button' }];
  }

  // A known slot whose server cue missed the splice by > 0.6 s (<= 2 s) stays a button (1 s inward),
  // matching ADR-049 (Astra F5 / verification X2) without ever auto-skipping across unmatched show.
  if (!overlapsPossible && enclosingKnownSlot(ads, reference, 2)) {
    const safeStart = a ? Math.ceil((a.latestSec + DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS : 0;
    const safeEnd = b ? Math.floor((b.earliestSec - DAI_EDGE_SAFETY_SEC) * TENTHS) / TENTHS : reader.fileSec;
    if (safeEnd - safeStart >= DAI_MIN_AD_SEC) {
      return [{ ...base, startSec: safeStart, endSec: safeEnd, kind: 'knownSlotAd', action: 'button' }];
    }
  }

  return [{ ...base, startSec: start, endSec: end, withheld: 'referenceEdit' }];
}

/** Shifts server `possibleAds` wholly inside one unbroken show run onto the listener's clock (button only). */
function movedPossibleAds(reader: TrackReader, runs: readonly ShowRun[]): TrackGap[] {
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
    gaps.push(...movedPossibleAds(reader, runs));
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

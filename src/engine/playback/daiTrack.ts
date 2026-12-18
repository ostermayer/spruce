/** Tier A aligns a download to one edition. Only an actual shared slot authorizes an automatic skip. */
import { DAI_MAX_AUTO_AD_SEC, DAI_MIN_AD_SEC, DAI_OUTER_SLOT_TOLERANCE_SEC } from './daiAds';
import { DAI_COVERAGE_MIN } from './daiAlignment';
import { DAI_SPLICE_MARGIN_SEC } from './daiEdges';
import { DaiAlignStop, DaiFailReason } from './daiSearch';
import { ShowRun, showRun } from './daiTrackEdges';
import { interiorVeto, findRuns, MANUAL_SEC, overlaps } from './daiTrackProbes';
import { ReferenceTrack, Span, TrackInput, TrackReader } from './daiTrackReader';

export type { TrackInput, ReferenceTrack } from './daiTrackReader';
export type { ShowRun, Splice } from './daiTrackEdges';

export interface TrackGap extends Span {
  kind: 'knownSlotAd' | 'listenerOnlyInsertion' | 'uncertain';
  action: 'auto' | 'button' | 'none';
  /** The raw gap and its reference projection survive even when no action is safe. */
  raw: Span;
  withheld?: 'edge' | 'short' | 'long' | 'unread' | 'showMatch' | 'referenceEdit';
  reference: Span;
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

function evidence(runs: ShowRun[]) {
  if (runs.length > 1) return true;
  const run = runs[0];
  return run && run.probes >= 3 && run.end.referenceSec - run.start.referenceSec >= MIN_INTERIOR_SEC;
}

function classify(reader: TrackReader, gap: TrackGap, outer: boolean) {
  const { reference, raw } = gap;
  const { ads, possibleAds } = reader.ref;
  const length = size(raw);
  if (overlaps(possibleAds, reference.startSec, reference.endSec)) return;
  const slot = ads.find(s => s.startSec === reference.startSec && s.endSec === reference.endSec);
  const small = length <= DAI_MAX_AUTO_AD_SEC;
  if (slot) {
    gap.kind = 'knownSlotAd';
    gap.action = small && (!outer || length <= size(slot) + DAI_OUTER_SLOT_TOLERANCE_SEC) ? 'auto' : 'button';
  } else if (Math.abs(size(reference)) <= CLOCK_SEC && !overlaps(ads, reference.startSec, reference.endSec)) {
    gap.kind = 'listenerOnlyInsertion';
    gap.action = small && reader.input.adEvidence?.({ ...raw }) ? 'auto' : 'button';
  }
}

async function gapBetween(reader: TrackReader, left?: ShowRun, right?: ShowRun): Promise<TrackGap | undefined> {
  const a = left?.end;
  const b = right?.start;
  const raw = { startSec: a?.listenerSec ?? 0, endSec: b?.listenerSec ?? reader.fileSec };
  const reference = { startSec: a?.referenceSec ?? 0, endSec: b?.referenceSec ?? reader.ref.durationSec };
  if (size(raw) <= 0 || (size(raw) <= CLOCK_SEC && Math.abs(size(reference)) <= CLOCK_SEC)) return;
  const start = a ? Math.ceil((a.latestSec + DAI_SPLICE_MARGIN_SEC) * TENTHS) / TENTHS : 0;
  const end = b ? Math.floor((b.earliestSec - DAI_SPLICE_MARGIN_SEC) * TENTHS) / TENTHS : reader.fileSec;
  const gap: TrackGap = { ...raw, raw, reference, kind: 'uncertain', action: 'none' };
  if ((a && !a.reliable) || (b && !b.reliable)) return { ...gap, withheld: 'edge' };
  if (end - start < DAI_MIN_AD_SEC) return { ...gap, withheld: 'short' };
  if (size(raw) > MANUAL_SEC) return { ...gap, withheld: 'long' };
  const veto = await interiorVeto(reader, { startSec: start, endSec: end });
  if (veto) return { ...gap, withheld: veto };
  gap.startSec = start;
  gap.endSec = end;
  classify(reader, gap, !a || !b);
  if (gap.kind === 'uncertain') gap.withheld = 'referenceEdit';
  return gap;
}

/** Adjacent projections can disagree by a hop. Only reconcile inside the uncertainty
 * intervals. Two runs claiming the same audio beyond that are a conflicting path. */
function reconcile(runs: ShowRun[]) {
  for (let i = 1; i < runs.length; i++) {
    const left = runs[i - 1].end;
    const right = runs[i].start;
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
  const runs = chain.map(group => showRun(reader, group));
  if (!reconcile(runs)) return { status: 'divergent' as const, runs: [], gaps: [], coverage: 0 };
  const share = coverage(reader.ref, runs);
  const gaps: TrackGap[] = [];
  const aligned = share >= DAI_COVERAGE_MIN && evidence(runs);
  if (aligned) {
    for (let i = 0; i <= runs.length; i++) {
      const gap = await gapBetween(reader, runs[i - 1], runs[i]);
      if (gap) gaps.push(gap);
    }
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
  }
}

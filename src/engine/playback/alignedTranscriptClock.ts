/**
 * Transcript times in a download whose ads differ from the server's copy. The full-track
 * alignment (ADR-051) finds each run of show audio in both files; a run's reference side says
 * where the server's copy, and so a note's transcript, has it. Zero React or store imports.
 */
import type { ShowRun } from './daiTrackEdges';
import { doesEpisodeAdDurationMatch } from './smartSkip';
import type { TranscriptClock, TranscriptClockSpan } from './transcriptFollow';

/** A run's place in the reference track. Times are in the reference's own seconds. */
export interface RunReference {
  startSec: number;
  endSec: number;
  /** How much later the listener's file has this run, as the alignment measured it. */
  offsetSec: number;
  /** How far the offsets measured near the run's start and end disagree. */
  driftSec: number;
  /** The reference's length: a note of another length was made from another cut. */
  trackSec: number;
}

interface Stretch {
  startSec: number;
  endSec: number;
}

/** What a note says of the cut its transcript was made from. */
export interface TranscriptCut {
  /** The length the server measured. */
  measuredDurationSec: number | undefined;
  adSegments?: readonly Stretch[];
  possibleAdSegments?: readonly Stretch[];
}

/** A show run as stored: its span in the listener's file, and its place in the reference. */
export interface AlignedRun {
  startSec: number;
  endSec: number;
  reference?: RunReference;
}

/** More means the two files do not run at one pace here, so no single offset is right. */
const MAX_OFFSET_DRIFT_SEC = 0.5;
/** Two runs may claim the same moment by this much: the server's cues are whole seconds. */
const MAX_RUN_OVERLAP_SEC = 1;
/** Offsets under this leave the file on the transcript's own timeline. */
const SAME_TIMELINE_SEC = 0.5;
/** Shorter stretches outside every run are edges and rounded cues. A note keeps no ad this short. */
const MAX_UNEXPLAINED_SEC = 5;
/** The share of a longer stretch that must be the note's ads: a short piece of show can stand beside an ad. */
const MIN_AD_SHARE = 0.5;
const MS = 1000;

const roundMs = (sec: number) => Math.round(sec * MS) / MS;

function measuredOffset({ start, end, anchorShiftSec, anchorShiftDriftSec }: ShowRun) {
  // Measured on the audio inside the run. An edge can stand on the server's whole-second cue.
  if (anchorShiftSec !== undefined) return { offsetSec: anchorShiftSec, driftSec: anchorShiftDriftSec ?? 0 };
  const offsetSec = start.listenerSec - start.referenceSec;
  return { offsetSec, driftSec: Math.abs(end.listenerSec - end.referenceSec - offsetSec) };
}

/** What a stored run keeps of the reference; undefined when the run has no usable place there. */
export function runReference(run: ShowRun, trackSec: number): RunReference | undefined {
  const { offsetSec, driftSec } = measuredOffset(run);
  // From the server's cue, so the first line after an ad is in the run also when the cue is early.
  const startSec = Math.max(0, -offsetSec, Math.min(run.start.referenceSec, run.start.listenerSec - offsetSec));
  return parseRunReference({
    startSec: roundMs(startSec),
    endSec: roundMs(run.end.listenerSec - offsetSec),
    offsetSec: roundMs(offsetSec),
    driftSec: roundMs(driftSec),
    trackSec: roundMs(trackSec),
  });
}

/** A stored reference, or undefined for an old row and for anything malformed. */
export function parseRunReference(raw: unknown): RunReference | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { startSec, endSec, offsetSec, driftSec, trackSec } = raw as Record<string, unknown>;
  const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  if (!isTime(startSec) || !isTime(endSec) || !isTime(offsetSec) || !isTime(driftSec) || !isTime(trackSec)) return undefined;
  if (startSec < 0 || endSec <= startSec || driftSec < 0 || trackSec <= 0) return undefined;
  return { startSec, endSec, offsetSec, driftSec, trackSec };
}

/** Ends `span` where `next` starts. Null when they are out of order or overlap by too much. */
function endedBefore(span: TranscriptClockSpan, next: TranscriptClockSpan): TranscriptClockSpan | null {
  const lengthSec = Math.min(
    span.lengthSec,
    next.playStartSec - span.playStartSec,
    next.transcriptStartSec - span.transcriptStartSec
  );
  return lengthSec > 0 && span.lengthSec - lengthSec <= MAX_RUN_OVERLAP_SEC ? { ...span, lengthSec } : null;
}

/** The seconds of `stretch` that lie in `spans`, each counted once. */
function coveredSec(stretch: Stretch, spans: readonly Stretch[]): number {
  let covered = 0;
  let fromSec = stretch.startSec;
  for (const span of [...spans].sort((a, b) => a.startSec - b.startSec)) {
    const startSec = Math.max(fromSec, span.startSec);
    const endSec = Math.min(stretch.endSec, span.endSec);
    if (endSec <= startSec) continue;
    covered += endSec - startSec;
    fromSec = endSec;
  }
  return covered;
}

/** The stretches of the reference that are in none of its runs. */
function outsideRuns(references: readonly RunReference[], trackSec: number): Stretch[] {
  const stretches: Stretch[] = [];
  let fromSec = 0;
  for (const { startSec, endSec } of references) {
    stretches.push({ startSec: fromSec, endSec: startSec });
    fromSec = Math.max(fromSec, endSec);
  }
  return [...stretches, { startSec: fromSec, endSec: trackSec }];
}

/**
 * Whether the reference is the cut the note was made from. The length alone does not tell: a later
 * copy can be as long with its ads elsewhere. The aligner ends a run at each ad of the reference,
 * so what no run covers must be mostly where the note has its ads.
 */
function isNotesCut(references: readonly RunReference[], note: TranscriptCut): boolean {
  if (!references.every(({ trackSec }) => doesEpisodeAdDurationMatch(trackSec, note.measuredDurationSec))) return false;
  const ads = [...(note.adSegments ?? []), ...(note.possibleAdSegments ?? [])];
  return outsideRuns(references, references[0].trackSec).every((stretch) => {
    const lengthSec = stretch.endSec - stretch.startSec;
    return lengthSec <= MAX_UNEXPLAINED_SEC || coveredSec(stretch, ads) >= lengthSec * MIN_AD_SHARE;
  });
}

/**
 * The clock of a note's transcript in an aligned file: one span per run. Null for rows without
 * references, a reference that is not the note's cut, and runs that contradict each other.
 */
export function alignedTranscriptClock(
  runs: readonly AlignedRun[],
  note: TranscriptCut
): TranscriptClock | null {
  // A replayed stretch is show too, but it has no place in the transcript's order.
  const references = runs.flatMap(({ reference }) => (reference ? [reference] : []));
  if (references.length === 0 || !isNotesCut(references, note)) return null;
  const spans: TranscriptClockSpan[] = [];
  for (const { startSec, endSec, offsetSec, driftSec } of references) {
    if (driftSec > MAX_OFFSET_DRIFT_SEC) continue;
    const span = { playStartSec: startSec + offsetSec, transcriptStartSec: startSec, lengthSec: endSec - startSec };
    const previous = spans.pop();
    if (previous) {
      const ended = endedBefore(previous, span);
      if (!ended) return null;
      spans.push(ended);
    }
    spans.push(span);
  }
  return spans.length > 0 ? { spans } : null;
}

/** The spans move no line: the file holds the show where the transcript has it. */
export const keepsTimeline = (clock: TranscriptClock): boolean =>
  clock.spans.every((span) => Math.abs(span.playStartSec - span.transcriptStartSec) <= SAME_TIMELINE_SEC);

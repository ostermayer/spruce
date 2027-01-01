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

/**
 * The clock of a note's transcript in an aligned file: one span per run. Null for rows without
 * references, a reference that is not the note's cut, and runs that contradict each other.
 */
export function alignedTranscriptClock(
  runs: readonly AlignedRun[],
  measuredDurationSec: number | undefined
): TranscriptClock | null {
  const spans: TranscriptClockSpan[] = [];
  for (const { reference } of runs) {
    // A replayed stretch is show too, but it has no place in the transcript's order.
    if (!reference) continue;
    if (!doesEpisodeAdDurationMatch(reference.trackSec, measuredDurationSec)) return null;
    if (reference.driftSec > MAX_OFFSET_DRIFT_SEC) continue;
    const { startSec, endSec, offsetSec } = reference;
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

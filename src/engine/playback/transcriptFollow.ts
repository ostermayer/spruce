/**
 * Follow the transcript while you listen: which transcript line plays now, and whether the
 * transcript's times fit the playing file at all. Zero React or store imports, so every rule
 * is unit-tested in Node.
 *
 * All lookups go through a `TranscriptClock`: the identity clock when the file and the transcript
 * share one timeline, or a clock from the DAI alignment (`alignedTranscriptClock.ts`).
 */
import { isUntimedTranscript } from '../utils/playbackDisplay';
import { alignedTranscriptClock, type AlignedRun, keepsTimeline } from './alignedTranscriptClock';
import { doesEpisodeAdDurationMatch } from './smartSkip';

/** A stretch of the playing file that the transcript covers at the same pace. */
export interface TranscriptClockSpan {
  playStartSec: number;
  transcriptStartSec: number;
  lengthSec: number;
}

/** Spans in playing order. Playing time between two spans is audio the transcript leaves out. */
export interface TranscriptClock {
  spans: readonly TranscriptClockSpan[];
}

/** The transcript was made from the same cut as the playing file. */
export const IDENTITY_CLOCK: TranscriptClock = {
  spans: [{ playStartSec: 0, transcriptStartSec: 0, lengthSec: Number.POSITIVE_INFINITY }],
};

/** Cue times are rounded and may run slightly past the audio; more means a longer cut. */
const PUBLISHER_END_PAST_AUDIO_MAX_SEC = 2;
/** Outro music often has no cue. A longer silent tail can be ads this file has and the transcript lacks. */
const PUBLISHER_END_BEFORE_AUDIO_MAX_SEC = 30;
/**
 * A seek to a line can land a few ms before it (whole milliseconds, audio frames), which would
 * mark the line before the tapped one. Too short to hear as an early highlight.
 */
const LINE_START_TOLERANCE_SEC = 0.1;
/** In left-out audio the transcript stands just before the next span, clear of the tolerance. */
const BEFORE_NEXT_SPAN_SEC = 2 * LINE_START_TOLERANCE_SEC;

/** What is known of the playing file. */
export interface PlayingFileFacts {
  /** The length the player measured; undefined or 0 while unknown. Never the feed's. */
  playingSec: number | undefined;
  /** The alignment found the file to be another cut, or is not settled for it yet. */
  otherCut: boolean;
  /** The show runs the alignment found in this very file; undefined for a stream or no alignment. */
  alignedRuns?: readonly AlignedRun[];
}

/**
 * A note's transcript fits the cut the server measured: a file of that length (the Smart Skip
 * length rule), or one the alignment placed against that cut. The alignment goes first when it
 * moves the show, because two cuts of one length can hold their ads in other places.
 */
export function noteTranscriptClock(
  params: PlayingFileFacts & { measuredDurationSec: number | undefined }
): TranscriptClock | null {
  const { playingSec, otherCut, alignedRuns, measuredDurationSec } = params;
  if (otherCut || !playingSec || !Number.isFinite(playingSec)) return null;
  const sameLength = doesEpisodeAdDurationMatch(playingSec, measuredDurationSec);
  const aligned = alignedRuns ? alignedTranscriptClock(alignedRuns, measuredDurationSec) : null;
  if (aligned && !(sameLength && keepsTimeline(aligned))) return aligned;
  return sameLength ? IDENTITY_CLOCK : null;
}

interface TimedCue {
  startMs: number;
  endMs: number;
}

/** Where the last cue ends, in seconds; null when no cue has a usable time. */
export function publisherTranscriptEndSec(cues: readonly TimedCue[]): number | null {
  if (isUntimedTranscript(cues)) return null;
  let lastMs = 0;
  for (const { startMs, endMs } of cues) {
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) lastMs = Math.max(lastMs, endMs);
  }
  return lastMs > 0 ? lastMs / 1000 : null;
}

/** A publisher states no length, so its last cue must end where the playing file ends. */
export function publisherTranscriptClock(
  params: PlayingFileFacts & { cues: readonly TimedCue[] }
): TranscriptClock | null {
  const { playingSec, otherCut } = params;
  if (otherCut || !playingSec || !Number.isFinite(playingSec)) return null;
  const endSec = publisherTranscriptEndSec(params.cues);
  if (endSec === null) return null;
  const fits =
    endSec <= playingSec + PUBLISHER_END_PAST_AUDIO_MAX_SEC &&
    endSec >= playingSec - PUBLISHER_END_BEFORE_AUDIO_MAX_SEC;
  return fits ? IDENTITY_CLOCK : null;
}

/** Playing time to transcript time; null before the first span. */
export function toTranscriptSec(clock: TranscriptClock, playingSec: number): number | null {
  let transcriptSec: number | null = null;
  for (const span of clock.spans) {
    const intoSpan = playingSec - span.playStartSec;
    if (!(intoSpan >= 0)) break;
    // Held back at the span's end too, so the next span's line never shows before its ad.
    const lastSec = Math.max(0, span.lengthSec - BEFORE_NEXT_SPAN_SEC);
    transcriptSec = span.transcriptStartSec + Math.min(intoSpan, lastSec);
  }
  return transcriptSec;
}

/** Transcript time to the playing time it is heard at; null when the file does not have it. */
export function toPlayingSec(clock: TranscriptClock, transcriptSec: number): number | null {
  // From the last span, so a line a moment before a span starts with it, not with the end of the
  // span before and the ad after that.
  for (let i = clock.spans.length - 1; i >= 0; i -= 1) {
    const { playStartSec, transcriptStartSec, lengthSec } = clock.spans[i];
    const intoSpan = transcriptSec - transcriptStartSec;
    if (intoSpan < -LINE_START_TOLERANCE_SEC) continue;
    return intoSpan < lengthSec ? playStartSec + Math.max(0, intoSpan) : null;
  }
  return null;
}

/** The lines in time order; `rows[i]` is where `starts[i]` stands in the list as given. */
export interface TranscriptLines {
  starts: readonly number[];
  rows: readonly number[];
}

/** Sorts once, when the transcript loads. Lines without a usable start can never be current. */
export function transcriptLines(startsSec: readonly number[]): TranscriptLines {
  const rows = startsSec
    .map((_, row) => row)
    .filter((row) => Number.isFinite(startsSec[row]))
    .sort((a, b) => startsSec[a] - startsSec[b] || a - b);
  return { starts: rows.map((row) => startsSec[row]), rows };
}

/** The last line with start <= `sec` in sorted `starts`; -1 before the first. */
export function activeLineIndex(starts: readonly number[], sec: number): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (starts[middle] <= sec) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** The list row that plays at `playingSec`; -1 when none has started. */
export function activeRow(lines: TranscriptLines, clock: TranscriptClock, playingSec: number): number {
  const transcriptSec = toTranscriptSec(clock, playingSec);
  if (transcriptSec === null) return -1;
  return lines.rows[activeLineIndex(lines.starts, transcriptSec + LINE_START_TOLERANCE_SEC)] ?? -1;
}

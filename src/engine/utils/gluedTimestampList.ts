/**
 * Show notes whose host stripped every line break (Spotify for Podcasters / anchor.fm) glue a
 * timestamp list into one line: "0:00 — Intro2:25 — Market Update5:10 — Main Street". This puts
 * a line break back before each entry of such a list and changes nothing else: the notes view
 * then links the times with its usual rule (`tokenizeShowNotes`). See ADR-043.
 *
 * A list counts only when it is unmistakable: three or more entries (a time, a separator and a
 * title) in one styled run of one line, in strictly increasing time order, with at least one time
 * glued straight to the title before it. Times are read whole. No entry starts inside a token
 * holding "://" or "@", or starting with "www." or "//". Where an entry could start one digit
 * earlier or later ("Part 1" + "2:25" shows as "Part 12:25"), there is no break and no link.
 * Pure and linear: hand scans, no regexes or recursion on note text.
 */
import { TextSegment, tokenizeShowNotes } from './formatters';
import {
  isLineEnd,
  isLineSpace,
  isWhitespace,
  NotesRun,
  OpaqueTokenTest,
  opaqueTokenTest,
  TextSpan,
} from './notesTokens';

/** Fewer entries, or none glued, reads as prose with times ("at 2:00 - we… at 9:00 - they…"). */
export const MIN_GLUED_LIST_ENTRIES = 3;

/** A run's text with its list's line breaks restored, and the times whose start is ambiguous. */
export interface RestoredRun {
  text: string;
  ambiguous: readonly TextSpan[];
}

/** A run of digits and ":digits" groups. `ms` is undefined when the run is no time. */
interface Clock extends TextSpan {
  ms: number | undefined;
  /** The time without its first digit (1–9), which may be the last character of the title before. */
  shortMs?: number;
}

interface Entry extends TextSpan {
  ms: number;
}

interface GluedList {
  entries: Entry[];
  ambiguous: TextSpan[];
}

/** Replaces `text[from, to)` (spaces, often none) with a line break. */
interface LineBreak {
  from: number;
  to: number;
}

const MIN_FIELDS = 2;
const MAX_FIELDS = 3;
const MAX_LEAD_DIGITS = 2;
const LATER_FIELD_DIGITS = 2;
const FIELD_BASE = 60;
const MS_PER_SECOND = 1000;
const TENS = 10;
const SEPARATORS = new Set(['-', '–', '—', ':', '|']);
/** "3:00 – 4:00" and "10:00 to 12:00" are ranges: neither end starts an entry. */
const RANGE_DASHES = new Set(['-', '–', '—']);
const RANGE_WORD = 'to';
const NO_SPANS: readonly TextSpan[] = [];

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

/** Where a run of ":digits" groups starting at `from` ends, never past `limit`. */
function colonGroupsEnd(text: string, from: number, limit: number): number {
  let end = from;
  while (end + 1 < limit && text[end] === ':' && isDigit(text[end + 1])) {
    end += 2;
    while (end < limit && isDigit(text[end])) end++;
  }
  return end;
}

/** The time `text[start, end)` shows when read whole: a 1–2 digit lead, then 1–2 fields of 00–59. */
function readClock(text: string, start: number, end: number): Clock {
  let seconds = 0;
  let fields = 0;
  let fieldStart = start;
  for (let i = start; i <= end; i++) {
    if (i < end && text[i] !== ':') continue;
    fields++;
    const digits = i - fieldStart;
    const fits = fields === 1 ? digits <= MAX_LEAD_DIGITS : digits === LATER_FIELD_DIGITS;
    if (!fits || fields > MAX_FIELDS) return { start, end, ms: undefined };
    const value = Number(text.slice(fieldStart, i));
    if (fields > 1 && value >= FIELD_BASE) return { start, end, ms: undefined };
    seconds = seconds * FIELD_BASE + value;
    fieldStart = i + 1;
  }
  if (fields < MIN_FIELDS) return { start, end, ms: undefined };
  const twoDigitLead = text[start + MAX_LEAD_DIGITS] === ':';
  if (!twoDigitLead || text[start] === '0') return { start, end, ms: seconds * MS_PER_SECOND };
  const leadUnit = fields === MAX_FIELDS ? FIELD_BASE * FIELD_BASE : FIELD_BASE;
  const shortSeconds = seconds - Number(text[start]) * TENS * leadUnit;
  return { start, end, ms: seconds * MS_PER_SECOND, shortMs: shortSeconds * MS_PER_SECOND };
}

/** Every digit run with a ":digits" group in `text[from, to)`, in order. */
function clocksIn(text: string, from: number, to: number): Clock[] {
  const clocks: Clock[] = [];
  let i = from;
  while (i < to) {
    if (!isDigit(text[i])) {
      i++;
      continue;
    }
    let digitsEnd = i + 1;
    while (digitsEnd < to && isDigit(text[digitsEnd])) digitsEnd++;
    const end = colonGroupsEnd(text, digitsEnd, to);
    if (end > digitsEnd) clocks.push(readClock(text, i, end));
    i = end;
  }
  return clocks;
}

/** Where the title starts after the time's separator (spaces, and maybe a dash, colon or pipe), or -1. */
function titleStart(text: string, clock: Clock, lineEnd: number): number {
  let i = clock.end;
  while (i < lineEnd && isLineSpace(text[i])) i++;
  if (i < lineEnd && SEPARATORS.has(text[i])) i++;
  while (i < lineEnd && isLineSpace(text[i])) i++;
  return i > clock.end && i < lineEnd ? i : -1;
}

/** True when only spaces and one dash, or spaces and "to", lie between two clocks. */
function joinsRange(text: string, from: number, to: number): boolean {
  let i = from;
  while (i < to && isLineSpace(text[i])) i++;
  const word = text.slice(i, i + RANGE_WORD.length).toLowerCase();
  if (RANGE_DASHES.has(text[i])) i++;
  else if (i > from && word === RANGE_WORD && isLineSpace(text[i + RANGE_WORD.length])) i += RANGE_WORD.length;
  else return false;
  while (i < to && isLineSpace(text[i])) i++;
  return i === to;
}

/** A whole time, then a separator and a title of its own, outside any range and opaque token. */
function isEntryShaped(
  text: string,
  clocks: readonly Clock[],
  k: number,
  lineEnd: number,
  isOpaque: OpaqueTokenTest
): boolean {
  const clock = clocks[k];
  const next = clocks[k + 1];
  const previous = clocks[k - 1];
  const title = titleStart(text, clock, lineEnd);
  if (clock.ms === undefined || title < 0 || next?.start === title) return false;
  if (next && joinsRange(text, clock.end, next.start)) return false;
  if (previous && joinsRange(text, previous.end, clock.start)) return false;
  return !isOpaque(clock.start);
}

/**
 * True when the entry could start one digit later: a digit (or "digit:") just before the time,
 * or a first digit the title before may end in, unless the shorter time would break the order.
 */
function isAmbiguous(text: string, clock: Clock, lastMs: number | undefined): boolean {
  const before = text[clock.start - 1];
  if (isDigit(before) || (before === ':' && isDigit(text[clock.start - 2]))) return true;
  if (clock.shortMs === undefined) return false;
  if (lastMs === undefined) return before !== undefined && !isLineEnd(before);
  return clock.shortMs > lastMs;
}

/** At least one entry after the first sits right against its title's last character. */
function isGlued(text: string, entries: readonly Entry[]): boolean {
  return entries.some((entry, i) => i > 0 && !isWhitespace(text[entry.start - 1]));
}

/** The glued list in one line of a run, `text[from, to)`, or undefined when there is none. */
function gluedListIn(text: string, from: number, to: number, isOpaque: OpaqueTokenTest): GluedList | undefined {
  const clocks = clocksIn(text, from, to);
  if (clocks.length < MIN_GLUED_LIST_ENTRIES) return undefined;
  const list: GluedList = { entries: [], ambiguous: [] };
  let lastMs: number | undefined;
  for (let k = 0; k < clocks.length; k++) {
    const { start, end, ms } = clocks[k];
    if (ms === undefined || !isEntryShaped(text, clocks, k, to, isOpaque)) continue;
    if (isAmbiguous(text, clocks[k], lastMs)) {
      list.ambiguous.push({ start, end });
    } else if (lastMs === undefined || ms > lastMs) {
      list.entries.push({ start, end, ms });
      lastMs = ms;
    }
  }
  const unmistakable = list.entries.length >= MIN_GLUED_LIST_ENTRIES && isGlued(text, list.entries);
  return unmistakable ? list : undefined;
}

/** A break before each entry that does not start a line; the spaces before it go. */
function breaksBefore(text: string, entries: readonly Entry[], runStart: number): LineBreak[] {
  const breaks: LineBreak[] = [];
  for (const entry of entries) {
    let from = entry.start;
    while (from > runStart && isLineSpace(text[from - 1])) from--;
    if (from > 0 && !isLineEnd(text[from - 1])) breaks.push({ from: from - runStart, to: entry.start - runStart });
  }
  return breaks;
}

function withBreaks(text: string, breaks: readonly LineBreak[]): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const { from, to } of breaks) {
    parts.push(text.slice(cursor, from), '\n');
    cursor = to;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

/** Spans (sorted, outside every break) moved to where they sit once the breaks are applied. */
function shiftedSpans(spans: readonly TextSpan[], breaks: readonly LineBreak[]): TextSpan[] {
  let shift = 0;
  let next = 0;
  return spans.map(({ start, end }) => {
    for (; next < breaks.length && breaks[next].to <= start; next++) shift += 1 - (breaks[next].to - breaks[next].from);
    return { start: start + shift, end: end + shift };
  });
}

/** One run, `text[start, end)` of the block, with its lists' breaks restored, or undefined. */
function restoreRun(text: string, start: number, end: number, isOpaque: OpaqueTokenTest): RestoredRun | undefined {
  const breaks: LineBreak[] = [];
  const ambiguous: TextSpan[] = [];
  let lineStart = start;
  for (let i = start; i <= end; i++) {
    if (i < end && !isLineEnd(text[i])) continue;
    const list = gluedListIn(text, lineStart, i, isOpaque);
    for (const lineBreak of list ? breaksBefore(text, list.entries, start) : []) breaks.push(lineBreak);
    for (const span of list?.ambiguous ?? []) ambiguous.push({ start: span.start - start, end: span.end - start });
    lineStart = i + 1;
  }
  if (breaks.length === 0) return undefined;
  return { text: withBreaks(text.slice(start, end), breaks), ambiguous: shiftedSpans(ambiguous, breaks) };
}

function hasColons(text: string, count: number): boolean {
  let found = 0;
  for (let i = 0; i < text.length && found < count; i++) if (text[i] === ':') found++;
  return found >= count;
}

/**
 * Each run of a block with the line breaks of its glued timestamp lists restored. A run without
 * such a list, and every link, comes back unchanged, so it renders exactly as before.
 */
export function restoreGluedTimestampLists(runs: readonly NotesRun[]): RestoredRun[] {
  const restored = runs.map((run): RestoredRun => ({ text: run.text, ambiguous: NO_SPANS }));
  const text = runs.map((run) => run.text).join('');
  if (!hasColons(text, MIN_GLUED_LIST_ENTRIES)) return restored;
  const isOpaque = opaqueTokenTest(text, runs);
  let start = 0;
  runs.forEach((run, i) => {
    const end = start + run.text.length;
    if (!run.isLink) restored[i] = restoreRun(text, start, end, isOpaque) ?? restored[i];
    start = end;
  });
  return restored;
}

/** The run's text, link and timestamp segments by the notes' usual rule; an ambiguous time stays text. */
export function tokenizeRestoredRun(run: RestoredRun, maxDurationMs?: number): TextSegment[] {
  const segments = tokenizeShowNotes(run.text, maxDurationMs);
  if (run.ambiguous.length === 0) return segments;
  let offset = 0;
  let next = 0;
  return segments.map((segment): TextSegment => {
    const start = offset;
    offset += segment.value.length;
    while (next < run.ambiguous.length && run.ambiguous[next].end <= start) next++;
    const overlaps = next < run.ambiguous.length && run.ambiguous[next].start < offset;
    return segment.type === 'timestamp' && overlaps ? { type: 'text', value: segment.value } : segment;
  });
}

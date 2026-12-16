/**
 * Show notes whose host stripped every line break (Spotify for Podcasters / anchor.fm) glue a
 * timestamp list into one line: "0:00 — Intro2:25 — Market Update5:10 — Main Street". This puts
 * a line break back before each entry of such a list and changes nothing else: the notes view
 * then links the times with its usual rule (`tokenizeShowNotes`). See ADR-043.
 *
 * A list counts only when it is unmistakable: three or more entries (a time, a separator and a
 * title) in one styled run of one line, in strictly increasing time order, with at least one time
 * glued straight to the title before it. Times are read whole, also across style edges. No entry
 * starts inside a token holding "://" or "@", or starting with "www." or "//". Where an entry
 * could start one digit earlier or later ("Part 1" + "2:25" shows as "Part 12:25"), there is no
 * break and no link. In a repaired line a link covers a whole time or nothing.
 * Pure and linear: hand scans, no regexes or recursion on note text.
 */
import { TextSegment, tokenizeShowNotes } from './formatters';
import { Clock, clocksIn, isDigit, joinsRange, titleStart } from './notesClocks';
import {
  endsGluedTitle,
  isLineEnd,
  isLineSpace,
  NotesRun,
  OpaqueTokenTest,
  opaqueTokenTest,
  startsFresh,
  TextSpan,
} from './notesTokens';

/** Fewer entries, or none glued, reads as prose with times ("at 2:00 - we… at 9:00 - they…"). */
export const MIN_GLUED_LIST_ENTRIES = 3;

/**
 * A block with more entries renders as before. A block is one native Text, and Android counts its
 * fragments in 16 bits: thousands of new links would make the whole paragraph vanish.
 */
export const MAX_REPAIRED_ENTRIES = 200;

/** A clock in a repaired line. Only a linkable clock links, and only whole. */
export interface ClockSpan extends TextSpan {
  linkable: boolean;
}

/** A run's text with its lists' line breaks restored, and the clocks of its repaired lines. */
export interface RestoredRun {
  text: string;
  clocks: readonly ClockSpan[];
}

interface Entry extends TextSpan {
  ms: number;
}

/** One run's part of one line, `text[from, to)`, and the block's clocks that touch it, `clocks[lo, hi)`. */
interface RunLine {
  clocks: readonly Clock[];
  lo: number;
  hi: number;
  from: number;
  to: number;
}

/** A glued list in a run line, and every clock of that run line. */
interface GluedList {
  entries: Entry[];
  clocks: ClockSpan[];
}

/** Replaces `text[from, to)` (spaces, often none) with a line break. */
interface LineBreak {
  from: number;
  to: number;
}

/** "Web 3.0" + "2:25" shows as "Web 3.02:25": the zero may end the number. */
const DECIMAL_MARKS = new Set(['.', ',']);
const NO_CLOCKS: readonly ClockSpan[] = [];

/** The clock at `k` when it reads as a time: a malformed neighbour neither titles nor ranges. */
function timeAt(clocks: readonly Clock[], k: number): Clock | undefined {
  const clock = clocks[k];
  return clock?.ms === undefined ? undefined : clock;
}

function isInside(clock: Clock, line: RunLine): boolean {
  return clock.start >= line.from && clock.end <= line.to;
}

/** A whole time in the run line, then a separator and a title of its own, outside any range and opaque token. */
function isEntryShaped(text: string, line: RunLine, k: number, isOpaque: OpaqueTokenTest): boolean {
  const clock = line.clocks[k];
  const next = timeAt(line.clocks, k + 1);
  const previous = timeAt(line.clocks, k - 1);
  if (clock.ms === undefined || !isInside(clock, line)) return false;
  const title = titleStart(text, clock, line.to);
  if (title < 0 || next?.start === title) return false;
  if (next && joinsRange(text, clock.end, next.start)) return false;
  if (previous && joinsRange(text, previous.end, clock.start)) return false;
  return !isOpaque(clock.start);
}

/** Whether each clock of the run line is shaped like an entry. Asks `isOpaque` in increasing order. */
function entryShapes(text: string, line: RunLine, isOpaque: OpaqueTokenTest): boolean[] {
  const shaped: boolean[] = [];
  for (let k = line.lo; k < line.hi; k++) shaped.push(isEntryShaped(text, line, k, isOpaque));
  return shaped;
}

/** For each clock of the run line, the time of the next entry-shaped clock after it. */
function nextEntryTimes(line: RunLine, shaped: readonly boolean[]): (number | undefined)[] {
  const times: (number | undefined)[] = [];
  let next: number | undefined;
  for (let i = shaped.length - 1; i >= 0; i--) {
    times[i] = next;
    if (shaped[i]) next = line.clocks[line.lo + i].ms;
  }
  return times;
}

/**
 * True when the entry could start one digit later. Glued to a title, its first digit may end it,
 * unless the shorter time would break the order. Fresh (after a space, at a line start or after
 * opening punctuation), the whole time stands unless the next entry comes no later: "Part 12:25 —
 * Next5:00" is "Part 1" + "2:25", while "Setup 12:45 — Q&A 20:00" stands. After anything else (a
 * symbol, currency sign, emoji or another script) it is always ambiguous: "€5" + "8:00". A leading
 * zero reads the same either way, but a decimal number may end in it.
 */
function isAmbiguous(text: string, clock: Clock, lastMs: number | undefined, nextMs: number | undefined): boolean {
  const { ms, shortMs } = clock;
  const before = clock.start - 1;
  if (ms === undefined || shortMs === undefined) return false;
  if (startsFresh(text, before)) return nextMs !== undefined && nextMs <= ms;
  if (!endsGluedTitle(text, before)) return true;
  if (shortMs === ms) return DECIMAL_MARKS.has(text[before]) && isDigit(text[before - 1]);
  return lastMs === undefined || shortMs > lastMs;
}

/** At least one entry after the first sits right against its title's last character. */
function isGlued(text: string, entries: readonly Entry[]): boolean {
  return entries.some((entry, i) => i > 0 && endsGluedTitle(text, entry.start - 1));
}

/** The glued list in one run line, or undefined when there is none. */
function gluedListIn(text: string, line: RunLine, isOpaque: OpaqueTokenTest): GluedList | undefined {
  if (line.hi - line.lo < MIN_GLUED_LIST_ENTRIES) return undefined;
  const shaped = entryShapes(text, line, isOpaque);
  const nextMs = nextEntryTimes(line, shaped);
  const list: GluedList = { entries: [], clocks: [] };
  let lastMs: number | undefined;
  for (let i = 0; i < shaped.length; i++) {
    const clock = line.clocks[line.lo + i];
    const { start, end, ms } = clock;
    const linkable = ms !== undefined && isInside(clock, line) && !isAmbiguous(text, clock, lastMs, nextMs[i]);
    if (linkable && shaped[i] && (lastMs === undefined || ms > lastMs)) {
      list.entries.push({ start, end, ms });
      lastMs = ms;
    }
    list.clocks.push({ start: Math.max(start, line.from), end: Math.min(end, line.to), linkable });
  }
  const unmistakable = list.entries.length >= MIN_GLUED_LIST_ENTRIES && isGlued(text, list.entries);
  return unmistakable ? list : undefined;
}

/** Hands out the block's clocks run line by run line, asked for in order. */
function clockCursor(clocks: readonly Clock[]): (from: number, to: number) => RunLine {
  let lo = 0;
  return (from, to) => {
    while (lo < clocks.length && clocks[lo].end <= from) lo++;
    let hi = lo;
    while (hi < clocks.length && clocks[hi].start < to) hi++;
    return { clocks, lo, hi, from, to };
  };
}

/** The glued lists in run `text[start, end)` of the block, line by line. */
function listsInRun(
  text: string,
  start: number,
  end: number,
  runLine: (from: number, to: number) => RunLine,
  isOpaque: OpaqueTokenTest
): GluedList[] {
  const lists: GluedList[] = [];
  let lineStart = start;
  for (let i = start; i <= end; i++) {
    if (i < end && !isLineEnd(text[i])) continue;
    const list = gluedListIn(text, runLine(lineStart, i), isOpaque);
    if (list) lists.push(list);
    lineStart = i + 1;
  }
  return lists;
}

/** Each run's glued lists, or undefined when the block holds more entries than one Text should. */
function gluedListsIn(text: string, runs: readonly NotesRun[]): GluedList[][] | undefined {
  const runLine = clockCursor(clocksIn(text, 0, text.length));
  const isOpaque = opaqueTokenTest(text, runs);
  const found: GluedList[][] = [];
  let entries = 0;
  let start = 0;
  for (const run of runs) {
    const end = start + run.text.length;
    const lists = run.isLink ? [] : listsInRun(text, start, end, runLine, isOpaque);
    for (const list of lists) entries += list.entries.length;
    if (entries > MAX_REPAIRED_ENTRIES) return undefined;
    found.push(lists);
    start = end;
  }
  return found;
}

/** A break before each entry that does not start a line; the spaces before it go. Run offsets. */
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

/** Clocks (sorted, run offsets, outside every break) moved to where they sit once the breaks are applied. */
function shiftedClocks(clocks: readonly ClockSpan[], breaks: readonly LineBreak[]): ClockSpan[] {
  let shift = 0;
  let next = 0;
  return clocks.map(({ start, end, linkable }) => {
    for (; next < breaks.length && breaks[next].to <= start; next++) shift += 1 - (breaks[next].to - breaks[next].from);
    return { start: start + shift, end: end + shift, linkable };
  });
}

/** Run `text[start, end)` of the block with its lists' breaks restored. */
function restoredRun(text: string, start: number, end: number, lists: readonly GluedList[]): RestoredRun {
  const breaks = lists.flatMap((list) => breaksBefore(text, list.entries, start));
  const clocks = lists.flatMap((list) =>
    list.clocks.map((clock) => ({ ...clock, start: clock.start - start, end: clock.end - start }))
  );
  return { text: withBreaks(text.slice(start, end), breaks), clocks: shiftedClocks(clocks, breaks) };
}

function hasColons(text: string, count: number): boolean {
  let found = 0;
  for (let i = 0; i < text.length && found < count; i++) if (text[i] === ':') found++;
  return found >= count;
}

/**
 * Each run of a block with the line breaks of its glued timestamp lists restored. A run without
 * such a list, every link, and every block past the entry cap come back unchanged.
 */
export function restoreGluedTimestampLists(runs: readonly NotesRun[]): RestoredRun[] {
  const unchanged = runs.map((run): RestoredRun => ({ text: run.text, clocks: NO_CLOCKS }));
  const text = runs.map((run) => run.text).join('');
  if (!hasColons(text, MIN_GLUED_LIST_ENTRIES)) return unchanged;
  const lists = gluedListsIn(text, runs);
  if (!lists) return unchanged;
  let start = 0;
  return runs.map((run, i) => {
    const runStart = start;
    start += run.text.length;
    return lists[i].length > 0 ? restoredRun(text, runStart, start, lists[i]) : unchanged[i];
  });
}

/**
 * The run's text, link and timestamp segments by the notes' usual rule. In a repaired line a
 * timestamp stays only where it reads a whole linkable clock; any other read of a clock is text.
 */
export function tokenizeRestoredRun(run: RestoredRun, maxDurationMs?: number): TextSegment[] {
  const segments = tokenizeShowNotes(run.text, maxDurationMs);
  if (run.clocks.length === 0) return segments;
  let offset = 0;
  let next = 0;
  return segments.map((segment): TextSegment => {
    const start = offset;
    offset += segment.value.length;
    while (next < run.clocks.length && run.clocks[next].end <= start) next++;
    const clock = run.clocks[next];
    if (segment.type !== 'timestamp' || !clock || clock.start >= offset) return segment;
    const whole = clock.linkable && clock.start === start && clock.end === offset;
    return whole ? segment : { type: 'text', value: segment.value };
  });
}

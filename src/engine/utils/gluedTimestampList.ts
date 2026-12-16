/**
 * Show notes whose host stripped every line break (Spotify for Podcasters / anchor.fm) glue a
 * timestamp list into one line: "0:00 — Intro2:25 — Market Update5:10 — Main Street". This puts
 * a line break back before each entry of such a list and changes nothing else: the notes view
 * then links the times with its usual rule (`tokenizeShowNotes`). See ADR-043.
 *
 * All or nothing: one styled run of one line is repaired only when every clock in it is an
 * unmistakable entry, and there are three or more. An entry is a whole time, a dash and a title,
 * later than the entry before, and glued straight to that entry's title (an ASCII letter or
 * . , ! ? ) ]). The first entry may also start the line, follow a space or a heading's colon
 * ("Chapters:"). One clock that is malformed, cut by a style edge, ambiguous, part of a range or
 * inside an address leaves the whole run as it was: a wrong seek is worse than no repair.
 * Pure and linear: hand scans, no regexes or recursion on note text.
 */
import { Clock, clocksIn, isDigit, joinsRange, titleStart } from './notesClocks';
import {
  endsGluedTitle,
  isLineEnd,
  isLineSpace,
  NotesRun,
  OpaqueTokenTest,
  opaqueTokenTest,
  opensList,
  TextSpan,
} from './notesTokens';

/** Fewer entries reads as prose with times ("at 2:00 - we… at 9:00 - they…"). */
export const MIN_GLUED_LIST_ENTRIES = 3;

/**
 * A block with more entries renders as before. A block is one native Text, and Android counts its
 * fragments in 16 bits: thousands of new links would make the whole paragraph vanish.
 */
export const MAX_REPAIRED_ENTRIES = 200;

/** One run's part of one line, `text[from, to)`, and the block's clocks that touch it, `clocks[lo, hi)`. */
interface RunLine {
  clocks: readonly Clock[];
  lo: number;
  hi: number;
  from: number;
  to: number;
}

/** Replaces `text[from, to)` (spaces, often none) with a line break. */
interface LineBreak {
  from: number;
  to: number;
}

/** "Web 3.0" + "2:25" shows as "Web 3.02:25": the zero may end the number. */
const DECIMAL_MARKS = new Set(['.', ',']);

function isInside(clock: Clock, line: RunLine): boolean {
  return clock.start >= line.from && clock.end <= line.to;
}

/**
 * True when the entry could start one digit later: "Web3" + "2:25" shows as "Web32:25". Glued to
 * a title, a two-digit time's first digit may end it, unless the shorter time would break the
 * order (after 3:10, "Mortgage Math12:48" cannot be 2:48). A leading zero reads the same either
 * way, but a decimal number may end in it. Nothing before a first time that starts fresh owns a digit.
 */
function isAmbiguous(text: string, clock: Clock, lastMs: number | undefined): boolean {
  const { ms, shortMs } = clock;
  const before = clock.start - 1;
  if (ms === undefined || shortMs === undefined) return false;
  if (shortMs === ms) return DECIMAL_MARKS.has(text[before]) && isDigit(text[before - 1]);
  if (!endsGluedTitle(text, before)) return false;
  return lastMs === undefined || shortMs > lastMs;
}

/** True when clock `k` of the run line is an unmistakable entry after one at `lastMs`. */
function isEntry(text: string, line: RunLine, k: number, lastMs: number | undefined, isOpaque: OpaqueTokenTest): boolean {
  const clock = line.clocks[k];
  const { ms } = clock;
  if (ms === undefined || !isInside(clock, line) || (lastMs !== undefined && ms <= lastMs)) return false;
  const placed = k === line.lo ? opensList(text, clock.start - 1) : endsGluedTitle(text, clock.start - 1);
  if (!placed || isAmbiguous(text, clock, lastMs) || titleStart(text, clock, line.to) < 0) return false;
  const previous = line.clocks[k - 1];
  if (previous && joinsRange(text, previous.end, clock.start)) return false;
  return !isOpaque(clock.start);
}

/** The run line's entries when every clock in it is one, and three or more; otherwise undefined. */
function entriesIn(text: string, line: RunLine, isOpaque: OpaqueTokenTest): readonly Clock[] | undefined {
  if (line.hi - line.lo < MIN_GLUED_LIST_ENTRIES) return undefined;
  let lastMs: number | undefined;
  for (let k = line.lo; k < line.hi; k++) {
    if (!isEntry(text, line, k, lastMs, isOpaque)) return undefined;
    lastMs = line.clocks[k].ms;
  }
  return line.clocks.slice(line.lo, line.hi);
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

/** The entries of each repaired line of run `text[start, end)` of the block. */
function listsInRun(
  text: string,
  start: number,
  end: number,
  runLine: (from: number, to: number) => RunLine,
  isOpaque: OpaqueTokenTest
): (readonly Clock[])[] {
  const lists: (readonly Clock[])[] = [];
  let lineStart = start;
  for (let i = start; i <= end; i++) {
    if (i < end && !isLineEnd(text[i])) continue;
    const entries = entriesIn(text, runLine(lineStart, i), isOpaque);
    if (entries) lists.push(entries);
    lineStart = i + 1;
  }
  return lists;
}

/** Each run's lists, or undefined when the block holds more entries than one Text should. */
function gluedListsIn(text: string, runs: readonly NotesRun[]): (readonly Clock[])[][] | undefined {
  const runLine = clockCursor(clocksIn(text, 0, text.length));
  const isOpaque = opaqueTokenTest(text, runs);
  const found: (readonly Clock[])[][] = [];
  let entries = 0;
  let start = 0;
  for (const run of runs) {
    const end = start + run.text.length;
    const lists = run.isLink ? [] : listsInRun(text, start, end, runLine, isOpaque);
    for (const list of lists) entries += list.length;
    if (entries > MAX_REPAIRED_ENTRIES) return undefined;
    found.push(lists);
    start = end;
  }
  return found;
}

/** A break before each entry that does not start a line; the spaces before it go. Run offsets. */
function breaksBefore(text: string, entries: readonly TextSpan[], runStart: number): LineBreak[] {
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

function hasColons(text: string, count: number): boolean {
  let found = 0;
  for (let i = 0; i < text.length && found < count; i++) if (text[i] === ':') found++;
  return found >= count;
}

/**
 * Each run's text, with the line breaks of its glued timestamp lists restored. A run without such
 * a list, every link, and every run of a block past the entry cap come back unchanged.
 */
export function restoreGluedTimestampLists(runs: readonly NotesRun[]): string[] {
  const unchanged = runs.map((run) => run.text);
  const text = unchanged.join('');
  if (!hasColons(text, MIN_GLUED_LIST_ENTRIES)) return unchanged;
  const lists = gluedListsIn(text, runs);
  if (!lists) return unchanged;
  let start = 0;
  return runs.map((run, i) => {
    const runStart = start;
    start += run.text.length;
    if (lists[i].length === 0) return run.text;
    return withBreaks(run.text, lists[i].flatMap((entries) => breaksBefore(text, entries, runStart)));
  });
}

/**
 * Clocks in show-notes text, for the glued-list repair (`gluedTimestampList.ts`): each run of
 * digits and ":digits" groups, read whole as a time or as none, and the text around one entry
 * (the title after its separator, a range to the next clock). Pure and linear: hand scans, no
 * regexes on note text.
 */
import { isLineSpace, TextSpan } from './notesTokens';

/** A run of digits and ":digits" groups. `ms` is undefined when the run is no time. */
export interface Clock extends TextSpan {
  ms: number | undefined;
  /** For a two-digit lead: the time without its first digit, which may end the title before. */
  shortMs?: number;
}

const MIN_FIELDS = 2;
const MAX_FIELDS = 3;
const MAX_LEAD_DIGITS = 2;
const LATER_FIELD_DIGITS = 2;
const FIELD_BASE = 60;
const MS_PER_SECOND = 1000;
const TENS = 10;
/** "0:00 — Intro": the only separator between an entry's time and its title. */
const DASHES = new Set(['-', '–', '—']);
/** "3:00 – 4:00" and "10:00 to 12:00" are ranges: neither end starts an entry. */
const RANGE_WORD = 'to';

export function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

/**
 * Where a run of ":digits" groups starting at `from` ends, never past `limit`. A group may start
 * with several colons, so "3::30" is one malformed clock, never skipped.
 */
function colonGroupsEnd(text: string, from: number, limit: number): number {
  let end = from;
  for (;;) {
    let digits = end;
    while (digits < limit && text[digits] === ':') digits++;
    if (digits === end || digits >= limit || !isDigit(text[digits])) return end;
    end = digits + 1;
    while (end < limit && isDigit(text[end])) end++;
  }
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
  if (text[start + MAX_LEAD_DIGITS] !== ':') return { start, end, ms: seconds * MS_PER_SECOND };
  const leadUnit = fields === MAX_FIELDS ? FIELD_BASE * FIELD_BASE : FIELD_BASE;
  const shortSeconds = seconds - Number(text[start]) * TENS * leadUnit;
  return { start, end, ms: seconds * MS_PER_SECOND, shortMs: shortSeconds * MS_PER_SECOND };
}

/** Every digit run with a ":digits" group in `text[from, to)`, in order. None crosses a line end. */
export function clocksIn(text: string, from: number, to: number): Clock[] {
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

/** Where the title starts after the time's dash (spaces around it are fine), or -1 when there is none. */
export function titleStart(text: string, clock: Clock, lineEnd: number): number {
  let i = clock.end;
  while (i < lineEnd && isLineSpace(text[i])) i++;
  if (i >= lineEnd || !DASHES.has(text[i])) return -1;
  i++;
  while (i < lineEnd && isLineSpace(text[i])) i++;
  return i < lineEnd ? i : -1;
}

/** True when only spaces and dashes ("–", " -- "), or spaces and "to", lie between two clocks. */
export function joinsRange(text: string, from: number, to: number): boolean {
  let i = from;
  while (i < to && isLineSpace(text[i])) i++;
  const word = text.slice(i, i + RANGE_WORD.length).toLowerCase();
  if (DASHES.has(text[i])) i++;
  else if (i > from && word === RANGE_WORD && isLineSpace(text[i + RANGE_WORD.length])) i += RANGE_WORD.length;
  else return false;
  while (i < to && (isLineSpace(text[i]) || DASHES.has(text[i]))) i++;
  return i === to;
}

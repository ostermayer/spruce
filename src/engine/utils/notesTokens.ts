/**
 * Whitespace, glue and opaque tokens of show-notes text, for the glued-list repair
 * (`gluedTimestampList.ts`). Glue is what can end a title right before a time: an ASCII letter
 * or ASCII closing punctuation. A token is a stretch without whitespace that never runs across a
 * link's edge: a link is its own element, never tokenized with its neighbours. An opaque token
 * (a URL, a "www." or "//" address, an email or a handle) is one no list entry starts inside.
 * Pure and linear: hand scans, no regexes on note text.
 */

/** `[start, end)` in a text. */
export interface TextSpan {
  start: number;
  end: number;
}

/** "Is this offset inside an opaque token?", asked in increasing order. */
export type OpaqueTokenTest = (at: number) => boolean;

/** One styled piece of a block's text. */
export interface NotesRun {
  text: string;
  isLink: boolean;
}

const LINE_ENDS = new Set(['\n', '\r', '\u2028', '\u2029']);
/** The characters of JavaScript's `\s`, so no regex runs per character. */
const WHITESPACE = new Set(
  ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'.split('')
);
/** Ends a sentence, an aside or a quote, so a time right after it is glued to the title. */
const CLOSING_PUNCTUATION = new Set(['.', ',', '!', '?', ')', ']']);
/** "Chapters:0:00 — …": a heading's colon may stand before a list's first time. */
const HEADING_COLON = ':';
const SLASH = '/';
const SCHEME_MARK = '://';
const WWW_PREFIX = 'www.';
const RELATIVE_URL_PREFIX = '//';

export function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && WHITESPACE.has(ch);
}

export function isLineEnd(ch: string | undefined): boolean {
  return ch !== undefined && LINE_ENDS.has(ch);
}

/** Whitespace inside a line, the narrow no-break space (U+202F) included. */
export function isLineSpace(ch: string | undefined): boolean {
  return isWhitespace(ch) && !isLineEnd(ch);
}

function isAsciiLetter(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'));
}

function isAsciiLetterOrDigit(ch: string | undefined): boolean {
  return isAsciiLetter(ch) || (ch !== undefined && ch >= '0' && ch <= '9');
}

/**
 * True when `text[at]` ends a title glued to the time right after it: an ASCII letter or ASCII
 * closing punctuation. Nothing else is glue: a quote, symbol, currency sign, emoji (with its
 * variation selector), bullet or another script's character can lead the time or own its first
 * digit ("6'5" + "8:00", "€5" + "8:00"), and a wrong seek is worse than no repair.
 */
export function endsGluedTitle(text: string, at: number): boolean {
  const ch = text[at];
  return isAsciiLetter(ch) || CLOSING_PUNCTUATION.has(ch);
}

/** True when a list's first time may follow `text[at]`: a line start, whitespace, glue or a heading's colon. */
export function opensList(text: string, at: number): boolean {
  const ch = text[at];
  if (ch === undefined || isWhitespace(ch) || endsGluedTitle(text, at)) return true;
  return ch === HEADING_COLON && isAsciiLetter(text[at - 1]);
}

/** True when `text[i, end)` starts with "www." in any case. */
function startsWww(text: string, i: number, end: number): boolean {
  return i + WWW_PREFIX.length <= end && text.slice(i, i + WWW_PREFIX.length).toLowerCase() === WWW_PREFIX;
}

/**
 * A URL, an address or an email: a token that holds "://", "www." (any case) or "@" anywhere
 * ("Reading:www.example.com/…"), or that starts with "//" behind any punctuation, symbol or emoji.
 */
function isOpaqueToken(text: string, start: number, end: number): boolean {
  let lead = start;
  while (lead < end && text[lead] !== SLASH && !isAsciiLetterOrDigit(text[lead])) lead++;
  if (text.startsWith(RELATIVE_URL_PREFIX, lead) && lead + RELATIVE_URL_PREFIX.length <= end) return true;
  for (let i = start; i < end; i++) {
    if (text[i] === '@') return true;
    if (text[i] === ':' && i + SCHEME_MARK.length <= end && text.startsWith(SCHEME_MARK, i)) return true;
    if ((text[i] === 'w' || text[i] === 'W') && startsWww(text, i, end)) return true;
  }
  return false;
}

/** Where each link starts and ends, sorted. */
function linkEdges(runs: readonly NotesRun[]): number[] {
  const edges: number[] = [];
  let start = 0;
  for (const run of runs) {
    const end = start + run.text.length;
    if (run.isLink) edges.push(start, end);
    start = end;
  }
  return edges;
}

/** The opaque tokens of `text` (the runs joined), sorted. */
function opaqueTokens(text: string, edges: readonly number[]): TextSpan[] {
  const spans: TextSpan[] = [];
  let edge = 0;
  let i = 0;
  while (i < text.length) {
    if (isWhitespace(text[i])) {
      i++;
      continue;
    }
    while (edge < edges.length && edges[edge] <= i) edge++;
    const limit = edge < edges.length ? edges[edge] : text.length;
    let end = i + 1;
    while (end < limit && !isWhitespace(text[end])) end++;
    if (isOpaqueToken(text, i, end)) spans.push({ start: i, end });
    i = end;
  }
  return spans;
}

/**
 * "Is this offset inside an opaque token?" for `text`, the runs joined. Ask in increasing
 * order: a cursor walks the sorted tokens once, so a block costs one linear pass.
 */
export function opaqueTokenTest(text: string, runs: readonly NotesRun[]): OpaqueTokenTest {
  const spans = opaqueTokens(text, linkEdges(runs));
  let next = 0;
  return (at) => {
    while (next < spans.length && spans[next].end <= at) next++;
    return next < spans.length && spans[next].start <= at;
  };
}

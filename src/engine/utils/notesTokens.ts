/**
 * Whitespace, glue and opaque tokens of show-notes text, for the glued-list repair
 * (`gluedTimestampList.ts`). Glue is what can end a title right before a time: a letter, a digit
 * or closing punctuation. A token is a stretch without whitespace that never runs across a
 * link's edge: a link is its own element, never tokenized with its neighbours. An opaque token
 * (a URL, a "www." or "//" address, an email or a handle) is one no list entry starts inside.
 * Pure and linear: hand scans; the only regex tests one character.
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
/**
 * A letter, a combining mark (Hindi vowel signs end words) or a decimal digit of any script, never
 * a bullet ("•", "・", "①"), punctuation, symbol or emoji. This repo's Hermes compiler (hermesc
 * 260318099) builds Unicode property escapes into its regex bytecode. One character per test, so
 * no regex ever scans note text.
 */
const WORD_CHARACTER = /[\p{L}\p{M}\p{Nd}]/u;
/** Ends a sentence, an aside or a quote, so a time right after it is glued to the title. */
const CLOSING_PUNCTUATION = new Set(['.', ',', '!', '?', ')', ']', '’', '”', '…']);
/** A straight quote closes right after a word ('"Intro"2:25') and opens anywhere else. */
const STRAIGHT_QUOTES = new Set(['"', "'"]);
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

/** A letter, a combining mark or a decimal digit of any script. */
export function isWordCharacter(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHARACTER.test(ch);
}

/**
 * True when `text[at]` can end a title glued to the time right after it: a letter, a digit or
 * closing punctuation. Opening punctuation and bullets lead the time instead ("(3:00 pm)").
 */
export function endsGluedTitle(text: string, at: number): boolean {
  const ch = text[at];
  if (STRAIGHT_QUOTES.has(ch)) return isWordCharacter(text[at - 1]);
  return isWordCharacter(ch) || CLOSING_PUNCTUATION.has(ch);
}

/** A URL, a "www." or "//" address, an email or a handle, also behind any opening punctuation. */
function isOpaqueToken(text: string, start: number, end: number): boolean {
  let lead = start;
  while (lead < end && text[lead] !== SLASH && !isWordCharacter(text[lead])) lead++;
  const head = text.slice(lead, Math.min(end, lead + WWW_PREFIX.length)).toLowerCase();
  if (head.startsWith(RELATIVE_URL_PREFIX) || head === WWW_PREFIX) return true;
  for (let i = start; i < end; i++) {
    if (text[i] === '@') return true;
    if (text[i] === ':' && i + SCHEME_MARK.length <= end && text.startsWith(SCHEME_MARK, i)) return true;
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

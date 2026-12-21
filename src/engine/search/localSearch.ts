/**
 * The one offline matcher behind every search box.
 *
 *  - Case, accents, curly quotes and dash styles never hide a match ("cafe" finds "Café").
 *  - Every typed word must match, as a whole word, a word start, or (for longer words)
 *    anywhere inside a word, in any field.
 *  - Titles outrank authors and show names, which outrank descriptions.
 *  - Optional extra terms (from Super Search) add "related" matches that always rank
 *    below direct matches, so online help never reorders what the user typed for.
 *
 * Pure (no React Native or Expo imports) so every screen shares it and Node tests cover it.
 */

/** Field weights: a title hit counts three times a description hit. */
export const FIELD_WEIGHTS = { title: 3, author: 2, body: 1 } as const;

/** Shorter words match only at a word start, so "ai" never matches "said". */
export const MIN_INFIX_TOKEN_CHARS = 3;

/** Long descriptions are cut here so a big library stays fast to search. */
export const MAX_BODY_SEARCH_CHARS = 2_000;

const MATCH_QUALITY = { exact: 1, prefix: 0.75, infix: 0.4 } as const;
const PHRASE_BONUS = 1.5;
const TITLE_START_BONUS = 1;

const COMBINING_MARKS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/g;
const CURLY_QUOTES = /[\u2018\u2019\u201a\u201b\u02bc\u02b9\u00b4\u2032]/g;
const DASHES = /[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g;
const LETTER_FOLDS: Readonly<Record<string, string>> = {
  '\u00df': 'ss',
  '\u00e6': 'ae',
  '\u0153': 'oe',
  '\u00f8': 'o',
  '\u0142': 'l',
  '\u0111': 'd',
  '\u00f0': 'd',
  '\u00fe': 'th',
  '\u0131': 'i',
};
const FOLDABLE_LETTERS = /[\u00df\u00e6\u0153\u00f8\u0142\u0111\u00f0\u00fe\u0131]/g;
const APOSTROPHE = /'/g;
const BACKTICK = /`/g;
// Only non-ASCII runs need Unicode folding; long ASCII transcripts skip it entirely.
const NON_ASCII_RUN = /[\u0080-\uffff]+/g;
// ASCII punctuation, Latin-1 symbols, general punctuation, arrows/math/dingbats, CJK and
// full-width punctuation, variation selectors, and surrogate pairs (emoji such as the
// headphones in "[emoji]AI Weekly"; rare astral letters are lost, a fair trade). Explicit
// ranges instead of \p{…} so older Hermes builds parse it.
const WORD_SEPARATORS =
  /[\s\u0021-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007e\u00a0-\u00bf\u00d7\u00f7\u2000-\u206f\u2190-\u2bff\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\ufe00-\ufe0f\ud800-\udfff]+/g;
const MARKUP_TAG = /<[^>]*>/g;

export interface SearchFields {
  title: string;
  /** Author, show name or speaker. */
  author?: string | null;
  /** Description or body text. */
  body?: string | null;
}

export type SearchOrder = 'rank' | 'original';

export interface SearchOptions {
  /** Related terms; items that match only these come after every direct match. */
  extraTerms?: readonly string[];
  /** `rank` (default) sorts by score; `original` keeps the caller's order in each tier. */
  order?: SearchOrder;
  limit?: number;
}

export interface SearchHit<T> {
  item: T;
  score: number;
  /** True when the item matched only an extra (Super Search) term. */
  related: boolean;
}

interface PreparedFields {
  title: string;
  author: string;
  body: string;
}

type FieldName = keyof PreparedFields;
const FIELD_NAMES: readonly FieldName[] = ['title', 'author', 'body'];

function unicodeDecompose(text: string): string {
  try {
    return text.normalize('NFKD');
  } catch {
    return text;
  }
}

function foldNonAsciiRun(run: string): string {
  return unicodeDecompose(run)
    .replace(COMBINING_MARKS, '')
    .toLowerCase()
    .replace(FOLDABLE_LETTERS, (ch) => LETTER_FOLDS[ch] ?? ch)
    .replace(CURLY_QUOTES, "'")
    .replace(DASHES, '-');
}

/**
 * Folds characters only: accents removed, lower case, curly quotes to `'`, every dash to
 * `-`. Keeps punctuation, so tokenizers with their own rules can build on it.
 */
export function foldCharacters(text: string): string {
  if (!text) return '';
  return text.replace(NON_ASCII_RUN, foldNonAsciiRun).toLowerCase().replace(BACKTICK, "'");
}

/** Folded words joined by single spaces: "Don’t Panic — Live!" → "dont panic live". */
export function normalizeSearchText(text: string): string {
  return foldCharacters(text).replace(APOSTROPHE, '').replace(WORD_SEPARATORS, ' ').trim();
}

/** Distinct words of a query, in typed order. */
export function tokenizeQuery(query: string): string[] {
  const words = normalizeSearchText(query).split(' ').filter(Boolean);
  return Array.from(new Set(words));
}

function padded(text: string | null | undefined, maxChars = Number.POSITIVE_INFINITY): string {
  const source = (text ?? '').slice(0, maxChars);
  const normalized = normalizeSearchText(source);
  return normalized ? ` ${normalized} ` : '';
}

function prepareFields(fields: SearchFields): PreparedFields {
  const body = (fields.body ?? '').slice(0, MAX_BODY_SEARCH_CHARS * 2).replace(MARKUP_TAG, ' ');
  return {
    title: padded(fields.title),
    author: padded(fields.author),
    body: padded(body, MAX_BODY_SEARCH_CHARS),
  };
}

function matchQuality(field: string, token: string): number {
  if (!field) return 0;
  if (field.includes(` ${token} `)) return MATCH_QUALITY.exact;
  if (field.includes(` ${token}`)) return MATCH_QUALITY.prefix;
  if (token.length >= MIN_INFIX_TOKEN_CHARS && field.includes(token)) return MATCH_QUALITY.infix;
  return 0;
}

function tokenScore(fields: PreparedFields, token: string): number {
  let best = 0;
  for (const name of FIELD_NAMES) {
    best = Math.max(best, FIELD_WEIGHTS[name] * matchQuality(fields[name], token));
  }
  return best;
}

function phraseBonus(fields: PreparedFields, tokens: readonly string[]): number {
  const phrase = ` ${tokens.join(' ')}`;
  let bonus = fields.title.startsWith(phrase) ? TITLE_START_BONUS : 0;
  if (tokens.length < 2) return bonus;
  for (const name of FIELD_NAMES) {
    if (fields[name].includes(phrase)) bonus = Math.max(bonus, PHRASE_BONUS * FIELD_WEIGHTS[name]);
  }
  return bonus;
}

/** Score when every token matches somewhere; 0 when any token is missing. */
function scoreTokens(fields: PreparedFields, tokens: readonly string[]): number {
  let total = 0;
  for (const token of tokens) {
    const score = tokenScore(fields, token);
    if (score === 0) return 0;
    total += score;
  }
  return total + phraseBonus(fields, tokens);
}

function relatedTermTokens(extraTerms: readonly string[], queryTokens: readonly string[]) {
  const queryKey = queryTokens.join(' ');
  const seen = new Set<string>([queryKey]);
  const out: string[][] = [];
  for (const term of extraTerms) {
    const tokens = tokenizeQuery(term);
    const key = tokens.join(' ');
    if (tokens.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(tokens);
  }
  return out;
}

interface ScoredEntry<T> extends SearchHit<T> {
  index: number;
}

function compareHits<T>(order: SearchOrder) {
  return (a: ScoredEntry<T>, b: ScoredEntry<T>) => {
    if (a.related !== b.related) return a.related ? 1 : -1;
    if (order === 'rank' && a.score !== b.score) return b.score - a.score;
    return a.index - b.index;
  };
}

function searchPrepared<T>(
  items: readonly T[],
  prepared: (item: T) => PreparedFields,
  query: string,
  options: SearchOptions = {}
): SearchHit<T>[] {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];
  const related = relatedTermTokens(options.extraTerms ?? [], tokens);
  const scored: ScoredEntry<T>[] = [];
  items.forEach((item, index) => {
    const fields = prepared(item);
    const direct = scoreTokens(fields, tokens);
    if (direct > 0) {
      scored.push({ item, score: direct, related: false, index });
      return;
    }
    if (related.length === 0) return;
    let best = 0;
    for (let r = 0; r < related.length; r++) {
      const score = scoreTokens(fields, related[r]);
      if (score > best) best = score;
    }
    if (best > 0) scored.push({ item, score: best, related: true, index });
  });
  scored.sort(compareHits<T>(options.order ?? 'rank'));
  const limited = options.limit !== undefined ? scored.slice(0, options.limit) : scored;
  return limited.map(({ item, score, related: isRelated }) => ({ item, score, related: isRelated }));
}

export type Searcher<T> = (
  items: readonly T[],
  query: string,
  options?: SearchOptions
) => SearchHit<T>[];

/**
 * Builds a search function for one kind of item. Normalized fields are cached per item
 * object, so re-running a search after the store replaces a few items stays cheap.
 * Create searchers at module scope, once per field mapping.
 */
export function createSearcher<T extends object>(fieldsOf: (item: T) => SearchFields): Searcher<T> {
  const cache = new WeakMap<T, PreparedFields>();
  const prepared = (item: T): PreparedFields => {
    let fields = cache.get(item);
    if (!fields) {
      fields = prepareFields(fieldsOf(item));
      cache.set(item, fields);
    }
    return fields;
  };
  return (items, query, options) => searchPrepared(items, prepared, query, options);
}

/**
 * Builds a module-scoped searcher whose items depend on external context (such as an Episode
 * paired with its Podcast title). Caches prepared fields per item while `contextKeyOf(item, ctx)`
 * stays equal, surviving unrelated context object clones.
 */
export function createContextualSearcher<T extends object, Ctx>(
  contextKeyOf: (item: T, ctx: Ctx) => string,
  fieldsOf: (item: T, ctx: Ctx) => SearchFields
): (items: readonly T[], ctx: Ctx, query: string, options?: SearchOptions) => SearchHit<T>[] {
  const cache = new WeakMap<T, { key: string; fields: PreparedFields }>();
  return (items, ctx, query, options) => {
    const prepared = (item: T): PreparedFields => {
      const key = contextKeyOf(item, ctx);
      const entry = cache.get(item);
      if (entry && entry.key === key) return entry.fields;
      const fields = prepareFields(fieldsOf(item, ctx));
      cache.set(item, { key, fields });
      return fields;
    };
    return searchPrepared(items, prepared, query, options);
  };
}

/** Items of each tier, in hit order. */
export function splitHits<T>(hits: readonly SearchHit<T>[]): { direct: T[]; related: T[] } {
  const direct: T[] = [];
  const related: T[] = [];
  for (const hit of hits) (hit.related ? related : direct).push(hit.item);
  return { direct, related };
}

export interface TieredItem<T> {
  item: T;
  related: boolean;
}

/**
 * Direct results first, then related results that are not already listed (by key).
 * For screens whose direct and related lists come from separate searches.
 */
export function appendRelated<T>(
  direct: readonly T[],
  related: readonly T[],
  keyOf: (item: T) => string
): TieredItem<T>[] {
  const seen = new Set(direct.map(keyOf));
  const out: TieredItem<T>[] = direct.map((item) => ({ item, related: false }));
  for (const item of related) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ item, related: true });
  }
  return out;
}

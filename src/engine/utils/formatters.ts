/**
 * Formatting, URL normalization, safe HTML entity decoding, show-notes link/timestamp
 * tokenization, and origin-scoped Basic Auth utilities.
 */
import { HtmlToken, tokenizeHtml } from './htmlTokenizer';

export function volumeFromAdjustment(adjustment: number): number {
  const clamped = Math.max(-3, Math.min(3, Math.round(adjustment)));
  // 0 is true unity (1.0) so normal playback is never silently attenuated;
  // negative steps attenuate loud shows (-3=40%, -2=60%, -1=80%), positive steps stay at max native output (1.0).
  const table: Record<number, number> = {
    [-3]: 0.4,
    [-2]: 0.6,
    [-1]: 0.8,
    [0]: 1.0,
    [1]: 1.0,
    [2]: 1.0,
    [3]: 1.0,
  };
  return table[clamped] ?? 1.0;
}

/**
 * Downcast-style compact fractional speed label (e.g. 1.25 -> "1¼X", 1.5 -> "1½X", 1.0 -> "1X").
 */
export function formatSpeedFraction(rate: number): string {
  const rounded = Math.round(rate * 100) / 100;
  const map: Record<number, string> = {
    0.5: '½X',
    0.75: '¾X',
    1: '1X',
    1.25: '1¼X',
    1.5: '1½X',
    1.75: '1¾X',
    2: '2X',
    2.25: '2¼X',
    2.5: '2½X',
    2.75: '2¾X',
    3: '3X',
  };
  if (map[rounded]) return map[rounded];
  const fixed = rounded.toFixed(2).replace(/0$/, '').replace(/\.0$/, '');
  return `${fixed}X`;
}

/**
 * Formats date + time for Downcast's player header strip ("Today 8:59 AM", "Yesterday 4:12 PM").
 */
export function formatDateTimeShort(timestampMs: number): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '';
  const d = new Date(timestampMs);
  if (!Number.isFinite(d.getTime())) return '';
  const now = new Date();
  const timeStr = d.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays === 0) return `Today ${timeStr}`;
  if (diffDays === 1) return `Yesterday ${timeStr}`;
  return `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(-2)} ${timeStr}`;
}

export function formatTimeMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0:00';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${minutes}:${pad(seconds)}`;
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const totalMinutes = Math.round(ms / 60000);
  if (totalMinutes < 1) {
    const secs = Math.max(1, Math.round(ms / 1000));
    return `${secs}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h`;
  return `${mins}m`;
}

/**
 * Computes remaining time adjusted for playback speed (just like Downcast!).
 */
export function formatRemainingCompact(
  durationMs: number,
  positionMs: number,
  playbackSpeed = 1.0
): string {
  if (durationMs <= 0) return '';
  const safeSpeed =
    Number.isFinite(playbackSpeed) && playbackSpeed >= 0.5 && playbackSpeed <= 3.0
      ? playbackSpeed
      : 1.0;
  const remaining = Math.max(0, durationMs - positionMs) / safeSpeed;
  if (positionMs <= 0) {
    return formatDurationCompact(durationMs / safeSpeed);
  }
  return `${formatDurationCompact(remaining)} left`;
}

/** Decimal units, as iOS and Android Settings and Files show sizes: 1 KB is 1,000 bytes. */
const BYTES_PER_KB = 1000;

interface SizeUnit {
  label: string;
  bytes: number;
  decimals: number;
}

const SIZE_UNITS: readonly SizeUnit[] = [
  { label: 'B', bytes: 1, decimals: 0 },
  { label: 'KB', bytes: BYTES_PER_KB, decimals: 0 },
  { label: 'MB', bytes: BYTES_PER_KB ** 2, decimals: 1 },
  { label: 'GB', bytes: BYTES_PER_KB ** 3, decimals: 2 },
  { label: 'TB', bytes: BYTES_PER_KB ** 4, decimals: 2 },
];
const LARGEST_SIZE_UNIT = SIZE_UNITS[SIZE_UNITS.length - 1];

/**
 * `bytes` in whole display steps of `unit` (tenths of a MB, hundredths of a GB), rounded half
 * up once on the byte count. Dividing by a power of ten keeps midpoints exact, so 1,150,000
 * bytes is 12 tenths (1.2 MB), where dividing into MB first gives 1.1499... and "1.1 MB".
 */
function displaySteps(bytes: number, unit: SizeUnit): number {
  return Math.round(bytes / (unit.bytes / 10 ** unit.decimals));
}

/** The first unit in which the rounded size stays below 1,000, so never "1000 KB". */
function sizeUnitFor(bytes: number): SizeUnit {
  return (
    SIZE_UNITS.find(
      (unit) =>
        unit !== LARGEST_SIZE_UNIT &&
        displaySteps(bytes, unit) < BYTES_PER_KB * 10 ** unit.decimals
    ) ?? LARGEST_SIZE_UNIT
  );
}

/** "999 B", "12 KB", "1.5 MB", "59.00 GB", "1.20 TB"; empty for 0 or an invalid size. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const unit = sizeUnitFor(bytes);
  const value = displaySteps(bytes, unit) / 10 ** unit.decimals;
  return `${value.toFixed(unit.decimals)} ${unit.label}`;
}

/** Whole kilobytes, at least 1 KB, for small files such as the backup snapshot ("12 KB"). */
export function formatKilobytes(bytes: number): string {
  const kb = Number.isFinite(bytes) ? Math.round(bytes / BYTES_PER_KB) : 0;
  return `${Math.max(1, kb)} KB`;
}

const LOCALE_CACHE_TTL_MS = 60_000;
let cachedDateFormatterKey: string | null = null;
let cachedTzOffsetMin: number | null = null;
let lastLocaleCheckAt = 0;
let cachedWeekdayFmt: Intl.DateTimeFormat | null = null;
let cachedMonthDayFmt: Intl.DateTimeFormat | null = null;
let cachedMonthDayYearFmt: Intl.DateTimeFormat | null = null;

function ensureDateFormatters(tzOffsetMin: number): boolean {
  if (typeof Intl === 'undefined' || typeof Intl.DateTimeFormat !== 'function') {
    return false;
  }
  const nowWall = Date.now();
  if (
    cachedDateFormatterKey !== null &&
    cachedTzOffsetMin === tzOffsetMin &&
    nowWall - lastLocaleCheckAt < LOCALE_CACHE_TTL_MS
  ) {
    return true;
  }
  lastLocaleCheckAt = nowWall;
  cachedTzOffsetMin = tzOffsetMin;
  const resolved = new Intl.DateTimeFormat().resolvedOptions();
  const nextKey = `${resolved.locale ?? ''}|${resolved.timeZone ?? tzOffsetMin}`;
  if (nextKey !== cachedDateFormatterKey) {
    cachedDateFormatterKey = nextKey;
    cachedWeekdayFmt = null;
    cachedMonthDayFmt = null;
    cachedMonthDayYearFmt = null;
  }
  return true;
}

/** Local calendar day key (YYYYMMDD) for invalidating relative-date UI across midnight. */
export function localCalendarDayKey(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  if (!Number.isFinite(d.getTime())) return 0;
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}

export function formatRelativeDate(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const date = new Date(timestampMs);
  const now = new Date(nowMs);
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(now.getTime())) return '';
  const diffMs = nowMs - timestampMs;

  const dateYear = date.getFullYear();
  const nowYear = now.getFullYear();
  const sameDay =
    dateYear === nowYear &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return 'Today';

  const yesterday = new Date(nowMs - 86400000);
  const isYesterday =
    dateYear === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return 'Yesterday';

  const daysAgo = Math.floor(diffMs / 86400000);
  const hasIntl = ensureDateFormatters(now.getTimezoneOffset());
  if (daysAgo > 0 && daysAgo < 7) {
    if (hasIntl) {
      cachedWeekdayFmt ??= new Intl.DateTimeFormat(undefined, { weekday: 'short' });
      return cachedWeekdayFmt.format(date);
    }
    return date.toLocaleDateString(undefined, { weekday: 'short' });
  }

  if (dateYear === nowYear) {
    if (hasIntl) {
      cachedMonthDayFmt ??= new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
      });
      return cachedMonthDayFmt.format(date);
    }
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  if (hasIntl) {
    cachedMonthDayYearFmt ??= new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    return cachedMonthDayYearFmt.format(date);
  }
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function formatSpeed(rate: number): string {
  const rounded = Math.round(rate * 100) / 100;
  if (Number.isInteger(rounded)) return `${rounded}x`;
  if (Math.round(rounded * 10) === rounded * 10) return `${rounded.toFixed(1)}x`;
  return `${rounded.toFixed(2)}x`;
}

/**
 * Parses iTunes / Podlove / SRT / VTT / human duration strings into milliseconds.
 * Supports: "1:02:03.500", "01:02:03", "45:30", "3600", "123.45", "1h 12m 5s", "45m"
 */
export function parseDurationToMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw * 1000);
  }
  if (typeof raw !== 'string') return 0;
  const cleaned = raw.trim().replace(',', '.');
  if (!cleaned) return 0;

  if (/^\d+(\.\d+)?$/.test(cleaned)) {
    return Math.round(parseFloat(cleaned) * 1000);
  }

  // Handle human formats like "1h 23m 45s", "45m", "1h 5m"
  const humanMatch = cleaned.match(
    /^(?:(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?\s*)?(?:(\d+(?:\.\d+)?)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?)?$/i
  );
  if (humanMatch && (humanMatch[1] || humanMatch[2] || humanMatch[3])) {
    const h = parseFloat(humanMatch[1] ?? '0') || 0;
    const m = parseFloat(humanMatch[2] ?? '0') || 0;
    const s = parseFloat(humanMatch[3] ?? '0') || 0;
    return Math.round((h * 3600 + m * 60 + s) * 1000);
  }

  const parts = cleaned.split(':').map((p) => parseFloat(p));
  if (parts.some((p) => !Number.isFinite(p) || p < 0)) return 0;

  if (parts.length === 3) {
    return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
  }
  if (parts.length === 2) {
    return Math.round((parts[0] * 60 + parts[1]) * 1000);
  }
  return 0;
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  mdash: '\u2014',
  ndash: '\u2013',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201D',
  ldquo: '\u201C',
  hellip: '\u2026',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  bull: '\u2022',
  middot: '\u00B7',
};

function safeFromCodePoint(code: number): string {
  // Reject invalid Unicode scalar values (surrogates or > 0x10FFFF) instead of throwing RangeError
  if (
    !Number.isInteger(code) ||
    code <= 0 ||
    code > 0x10ffff ||
    (code >= 0xd800 && code <= 0xdfff)
  ) {
    return '\uFFFD';
  }
  return String.fromCodePoint(code);
}

export function decodeHtmlEntities(input: string): string {
  if (!input) return '';
  return input
    .replace(/&([a-zA-Z]+);/g, (match, name: string) => {
      return NAMED_HTML_ENTITIES[name.toLowerCase()] ?? match;
    })
    .replace(/&#(\d+);/g, (_, dec: string) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      safeFromCodePoint(parseInt(hex, 16))
    );
}

// Placeholders while tags are removed. Feed XML text cannot contain U+0000 to U+0002.
const BLOCK_BREAK = '\u0000';
const LINE_BREAK = '\u0001';
const LIST_BULLET = '\u0002';
const PLACEHOLDER_CHARS = /[\u0000-\u0002]/g;
const TEXT_BLOCK_TAGS = new Set([
  'p', 'div', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'blockquote',
]);
/** WebVTT inline timing tags (`<00:00:05.000>`); not HTML, so the tokenizer keeps them as text. */
const CUE_TIMESTAMP_TAG = /<\d[\d:.]*>/g;
const HTML_WHITESPACE_RUN = /[ \t\r\n\f]+/g;

function isPlaceholder(ch: string | undefined): boolean {
  return ch === BLOCK_BREAK || ch === LINE_BREAK || ch === LIST_BULLET;
}

/** Whitespace beside a block or line break is source formatting; a browser never shows it. */
function dropWhitespaceAtBreak(run: string, offset: number, text: string): string {
  return isPlaceholder(text[offset - 1]) || isPlaceholder(text[offset + run.length]) ? '' : run;
}

function placeholderFor(token: HtmlToken): string {
  if (token.kind === 'text') return token.text.replace(PLACEHOLDER_CHARS, '');
  if (token.name === 'br') return LINE_BREAK;
  if (token.name === 'li' && token.kind === 'open') return BLOCK_BREAK + LIST_BULLET;
  return TEXT_BLOCK_TAGS.has(token.name) ? BLOCK_BREAK : '';
}

function trimLines(block: string): string {
  return block
    .split(/\r?\n/)
    .map((line) => line.trim())
    .join('\n')
    .trim();
}

/**
 * Plain text for previews and chapter detection. Each paragraph or list item gets one line,
 * `<br>` keeps its line break, and whitespace beside those breaks is dropped as in a browser.
 * Other newlines are kept (even beside inline tags), so chapter lists still parse.
 * Built on the linear tokenizer, so hostile markup in a large feed cannot stall parsing.
 */
export function stripHtmlToText(html: string): string {
  if (!html) return '';
  const marked = tokenizeHtml(html.replace(CUE_TIMESTAMP_TAG, ''))
    .map(placeholderFor)
    .join('')
    .replace(HTML_WHITESPACE_RUN, dropWhitespaceAtBreak)
    .split(LINE_BREAK)
    .join('\n')
    .split(LIST_BULLET)
    .join('• ');

  return decodeHtmlEntities(marked)
    .split(BLOCK_BREAK)
    .map(trimLines)
    .filter(Boolean)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Normalizes a podcast feed URL for stable identity while preserving case-sensitive
 * path and query auth tokens (e.g. Patreon / Memberful private RSS tokens).
 * Also strips embedded `user:pass@` credentials into a separate extraction helper.
 */
export function normalizeFeedUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.username = '';
    parsed.password = '';
    // Preserve path and query case verbatim!
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

/** The feed URL of the Imported Media show. Its files are local, so no backup carries them. */
export const IMPORTED_MEDIA_FEED_URL = 'pine://imported-media';

/** The one test for imported media in backups: a legacy backup has no container show. */
export function isImportedMediaFeedUrl(feedUrl: string): boolean {
  return normalizeFeedUrl(feedUrl) === normalizeFeedUrl(IMPORTED_MEDIA_FEED_URL);
}

export function extractCredentialsFromUrl(rawUrl: string): {
  cleanUrl: string;
  username?: string;
  password?: string;
} {
  try {
    const parsed = new URL(rawUrl.trim());
    const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.username = '';
    parsed.password = '';
    return { cleanUrl: parsed.toString(), username, password };
  } catch {
    return { cleanUrl: rawUrl.trim() };
  }
}

export function safeDecodeParam(value: string | undefined): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Deterministic, collision-resistant short hash ID (FNV-1a 64-bit split).
 */
export function stableId(prefix: string, input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  const part1 = (h1 >>> 0).toString(36).padStart(7, '0');
  const part2 = (h2 >>> 0).toString(36).padStart(7, '0');
  return `${prefix}_${part1}${part2}`;
}

export function generateUid(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const rand2 = Math.random().toString(36).slice(2, 10);
  const time = Date.now().toString(36);
  return `${prefix}_${time}_${rand}${rand2}`;
}

const BASE64_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function encodeBase64(input: string): string {
  const utf8: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code < 0x80) {
      utf8.push(code);
    } else if (code < 0x800) {
      utf8.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(++i);
      const cp = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff));
      utf8.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    } else {
      utf8.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }

  let output = '';
  for (let i = 0; i < utf8.length; i += 3) {
    const b1 = utf8[i];
    const b2 = i + 1 < utf8.length ? utf8[i + 1] : 0;
    const b3 = i + 2 < utf8.length ? utf8[i + 2] : 0;
    const triplet = (b1 << 16) | (b2 << 8) | b3;

    output += BASE64_CHARS[(triplet >> 18) & 0x3f];
    output += BASE64_CHARS[(triplet >> 12) & 0x3f];
    output += i + 1 < utf8.length ? BASE64_CHARS[(triplet >> 6) & 0x3f] : '=';
    output += i + 2 < utf8.length ? BASE64_CHARS[triplet & 0x3f] : '=';
  }
  return output;
}

export function buildBasicAuthHeader(
  username?: string,
  password?: string
): string | undefined {
  if (!username) return undefined;
  return `Basic ${encodeBase64(`${username}:${password ?? ''}`)}`;
}

/**
 * Only attaches HTTP Basic Auth credentials when the target URL is HTTPS and
 * shares the exact same origin as the authorized feed URL (prevents leaking
 * private-feed credentials to third-party CDN/ad/attacker enclosure hosts).
 */
export function buildScopedBasicAuthHeader(
  targetUrl: string,
  authorizedFeedUrl: string | undefined,
  username?: string,
  password?: string
): string | undefined {
  if (!username || !authorizedFeedUrl) return undefined;
  try {
    const target = new URL(targetUrl);
    const feed = new URL(authorizedFeedUrl);
    if (target.protocol !== 'https:' || feed.protocol !== 'https:') {
      return undefined;
    }
    if (target.origin !== feed.origin) {
      return undefined;
    }
    return buildBasicAuthHeader(username, password);
  } catch {
    return undefined;
  }
}

export interface TextSegment {
  type: 'text' | 'url' | 'timestamp';
  value: string;
  href?: string;
  ms?: number;
}

const TRAILING_URL_PUNCTUATION = /[.,;:!?]/;

function countChar(text: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ch) count++;
  }
  return count;
}

/** Trailing punctuation and unmatched closing brackets belong to the prose around a URL. */
function stripTrailingUrlPunctuation(raw: string): { url: string; trailing: string } {
  // Counted once, then updated while trimming, so a long run of brackets stays linear.
  let unmatchedParens = countChar(raw, ')') - countChar(raw, '(');
  let unmatchedBrackets = countChar(raw, ']') - countChar(raw, '[');
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === ')' && unmatchedParens > 0) unmatchedParens--;
    else if (ch === ']' && unmatchedBrackets > 0) unmatchedBrackets--;
    else if (!TRAILING_URL_PUNCTUATION.test(ch)) break;
    end--;
  }
  return { url: raw.slice(0, end), trailing: raw.slice(end) };
}

/**
 * Tokenizes plain show notes text into clickable URLs and clickable timestamps
 * (optionally bounded by episode duration so clock times in prose aren't false positives).
 */
export function tokenizeShowNotes(
  text: string,
  maxDurationMs?: number
): TextSegment[] {
  if (!text) return [];
  const regex = /(https?:\/\/[^\s<>]+|\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b)/g;
  const segments: TextSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }
    const token = match[0];
    if (token.startsWith('http://') || token.startsWith('https://')) {
      const { url, trailing } = stripTrailingUrlPunctuation(token);
      segments.push({ type: 'url', value: url, href: url });
      if (trailing) {
        segments.push({ type: 'text', value: trailing });
      }
    } else {
      const ms = parseDurationToMs(token);
      if (maxDurationMs && maxDurationMs > 0 && ms > maxDurationMs) {
        segments.push({ type: 'text', value: token });
      } else {
        segments.push({ type: 'timestamp', value: token, ms });
      }
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}

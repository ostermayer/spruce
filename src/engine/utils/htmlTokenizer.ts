/**
 * Forgiving, linear-time HTML tokenizer for feed show notes.
 * Pure: no React Native or Expo imports, so it runs in Node tests.
 */

export type HtmlToken =
  | { kind: 'text'; text: string }
  | { kind: 'open'; name: string; attributes: string }
  | { kind: 'close'; name: string };

/** Raw-text elements hold code, not notes. As in a browser, an unclosed one hides the rest. */
const RAW_TEXT_TAGS = new Set(['script', 'style', 'title', 'iframe', 'noscript']);
/** Containers that are never shown. With no end tag only the start tag goes (`</head>` is optional). */
const HIDDEN_CONTAINER_TAGS = new Set(['head', 'template', 'svg', 'object']);
const COMMENT_OPEN = '<!--';
const COMMENT_CLOSE = '-->';

function isHtmlWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isHiddenTag(name: string): boolean {
  return RAW_TEXT_TAGS.has(name) || HIDDEN_CONTAINER_TAGS.has(name);
}

function isAsciiLetter(ch: string | undefined): boolean {
  return ch !== undefined && /^[a-zA-Z]$/.test(ch);
}

function skipWhile(source: string, from: number, keep: (ch: string) => boolean): number {
  let pos = from;
  while (pos < source.length && keep(source[pos])) pos++;
  return pos;
}

function tagNameEnd(html: string, from: number): number {
  if (!isAsciiLetter(html[from])) return from;
  return skipWhile(html, from, (ch) => /^[a-zA-Z0-9:-]$/.test(ch));
}

class HtmlScanner {
  private readonly tokens: HtmlToken[] = [];
  private pos = 0;
  private gtAt = -1;
  private noMoreGt = false;
  private readonly endTagAt = new Map<string, number>();

  constructor(private readonly html: string) {}

  run(): HtmlToken[] {
    while (this.pos < this.html.length) {
      const lt = this.html.indexOf('<', this.pos);
      const textEnd = lt < 0 ? this.html.length : lt;
      if (textEnd > this.pos) this.tokens.push({ kind: 'text', text: this.html.slice(this.pos, textEnd) });
      this.pos = textEnd;
      if (lt >= 0) this.readMarkup(lt);
    }
    return this.tokens;
  }

  /** First '>' at or after `from`. Cached, so a run of unclosed '<' stays linear. */
  private nextGt(from: number): number {
    if (!this.noMoreGt && this.gtAt < from) {
      this.gtAt = this.html.indexOf('>', from);
      this.noMoreGt = this.gtAt < 0;
    }
    return this.noMoreGt ? -1 : this.gtAt;
  }

  private readMarkup(lt: number): void {
    const next = this.html[lt + 1];
    if (this.html.startsWith(COMMENT_OPEN, lt)) {
      const close = this.html.indexOf(COMMENT_CLOSE, lt + COMMENT_OPEN.length);
      this.pos = close < 0 ? this.html.length : close + COMMENT_CLOSE.length;
    } else if (next === '!' || next === '?') {
      const gt = this.nextGt(lt);
      this.pos = gt < 0 ? this.readLiteralLessThan(lt) : gt + 1;
    } else {
      this.readTag(lt, next === '/');
    }
  }

  private readTag(lt: number, closing: boolean): void {
    const nameStart = closing ? lt + 2 : lt + 1;
    const nameEnd = tagNameEnd(this.html, nameStart);
    const gt = nameEnd > nameStart ? this.tagEnd(nameEnd) : -1;
    // An unfinished tag is more likely prose ("x<y") than markup, so keep it as text.
    if (gt < 0) {
      this.pos = this.readLiteralLessThan(lt);
      return;
    }
    const name = this.html.slice(nameStart, nameEnd).toLowerCase();
    const attributes = this.html.slice(nameEnd, gt);
    this.pos = gt + 1;
    if (closing) this.tokens.push({ kind: 'close', name });
    else if (!isHiddenTag(name)) this.tokens.push({ kind: 'open', name, attributes });
    else if (!attributes.trimEnd().endsWith('/')) this.skipHiddenContent(name);
  }

  /**
   * The '>' that ends a tag, skipping any inside a quoted attribute value. A '<' before the end
   * means broken markup: quotes are not trusted and the first '>' wins. The scan stops at the
   * next '<', so no character is scanned twice.
   */
  private tagEnd(from: number): number {
    const firstGt = this.nextGt(from);
    if (firstGt < 0) return -1;
    let quote = '';
    let afterEquals = false;
    for (let i = from; i < this.html.length; i++) {
      const ch = this.html[i];
      if (ch === '<') return firstGt;
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '>') {
        return i;
      } else if (afterEquals && (ch === '"' || ch === "'")) {
        quote = ch;
      }
      if (!quote && !isHtmlWhitespace(ch)) afterEquals = ch === '=';
    }
    return firstGt;
  }

  private readLiteralLessThan(lt: number): number {
    this.tokens.push({ kind: 'text', text: '<' });
    return lt + 1;
  }

  /** Skips to the element's end tag. With none, a raw-text element hides the rest, as in a browser. */
  private skipHiddenContent(name: string): void {
    const endTagAt = this.nextEndTag(name);
    if (endTagAt < 0) {
      if (RAW_TEXT_TAGS.has(name)) this.pos = this.html.length;
      return;
    }
    const gt = this.nextGt(endTagAt);
    this.pos = gt < 0 ? this.html.length : gt + 1;
  }

  /** Index of the next `</name` at or after the cursor, or -1. Cached per name to stay linear. */
  private nextEndTag(name: string): number {
    const cached = this.endTagAt.get(name);
    if (cached !== undefined && (cached < 0 || cached >= this.pos)) return cached;
    const endTag = new RegExp(`</${name}(?![a-zA-Z0-9:-])`, 'gi');
    endTag.lastIndex = this.pos;
    const found = endTag.exec(this.html)?.index ?? -1;
    this.endTagAt.set(name, found);
    return found;
  }
}

/** Splits HTML into text, start-tag and end-tag tokens. Comments and hidden elements are dropped. */
export function tokenizeHtml(html: string): HtmlToken[] {
  return new HtmlScanner(html).run();
}

function readAttributeValue(source: string, start: number): { value: string; end: number } {
  const quote = source[start];
  if (quote === '"' || quote === "'") {
    const close = source.indexOf(quote, start + 1);
    const end = close < 0 ? source.length : close;
    return { value: source.slice(start + 1, end), end: end + 1 };
  }
  const end = skipWhile(source, start, (ch) => !isHtmlWhitespace(ch));
  return { value: source.slice(start, end), end };
}

/** One attribute's raw value from a start tag's attribute text. Linear, and tolerant of bad quoting. */
export function readAttribute(source: string, wanted: string): string | undefined {
  let pos = 0;
  while (pos < source.length) {
    const nameStart = skipWhile(source, pos, (ch) => isHtmlWhitespace(ch) || ch === '/');
    const nameEnd = skipWhile(source, nameStart, (ch) => !isHtmlWhitespace(ch) && ch !== '/' && ch !== '=');
    const name = source.slice(nameStart, nameEnd).toLowerCase();
    pos = skipWhile(source, nameEnd, isHtmlWhitespace);
    if (source[pos] !== '=') {
      if (name && name === wanted) return '';
      continue;
    }
    const { value, end } = readAttributeValue(source, skipWhile(source, pos + 1, isHtmlWhitespace));
    if (name === wanted) return value;
    pos = end;
  }
  return undefined;
}

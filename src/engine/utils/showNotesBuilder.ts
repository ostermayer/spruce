/**
 * Turns show-notes tokens into blocks: paragraphs, headings and nested list items,
 * each holding styled text, link and timestamp segments.
 * Pure: no React Native or Expo imports, so it runs in Node tests.
 */
import { decodeHtmlEntities, TextSegment } from './formatters';
import { RestoredRun, restoreGluedTimestampLists, tokenizeRestoredRun } from './gluedTimestampList';
import { HtmlToken, readAttribute } from './htmlTokenizer';
import type { ShowNoteBlock, ShowNoteSegment, ShowNotesDocument } from './showNotesDocument';

/** Browsers mark nested unordered lists with these, cycling by depth. */
// San Francisco has no glyph for '▪' (iOS draws a missing-glyph box), so depth 3 uses an en dash.
export const UNORDERED_LIST_MARKERS = ['•', '◦', '–'] as const;
/** Deeper lists share this indent, so pathological nesting cannot push text off screen. */
export const MAX_LIST_DEPTH = 6;

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const BLOCK_TAGS = new Set([
  'p', 'div', 'blockquote', 'tr', 'dl', 'dt', 'dd', 'table', 'section', 'article',
  'header', 'footer', 'aside', 'nav', 'main', 'figure', 'figcaption', 'hr', 'pre',
  'address', 'details', 'summary', 'center',
]);
/** Any of these means the author laid the notes out with HTML, so source newlines are formatting. */
export const LAYOUT_TAGS: ReadonlySet<string> = new Set([
  'br', 'li', 'ul', 'ol', ...HEADING_TAGS, ...BLOCK_TAGS,
]);

const BOLD_TAGS = new Set(['b', 'strong']);
const ITALIC_TAGS = new Set(['i', 'em']);
const CELL_TAGS = new Set(['td', 'th']);
const HTML_WHITESPACE_RUN = /[ \t\n\r\f]+/g;
const HORIZONTAL_WHITESPACE_RUN = /[ \t\f]+/g;
const SOURCE_NEWLINE = /\r\n?|\n/;
const WEB_LINK = /^https?:\/\//i;
/** A plain-text line that starts like this is a list item: "- ", "* " or "• ". */
const PLAIN_BULLET = /^ ?[-*•] /;
const SPACE_BEFORE_CONTENT = new Set(['', ' ', '\n']);

export interface ShowNotesBuilderOptions {
  maxDurationMs?: number;
  /** True for HTML laid out with blocks: whitespace collapses as in a browser. False keeps newlines. */
  collapseWhitespace: boolean;
}

/** Text with one style. Kept as chunks: reading the end of a long concatenated string is slow. */
interface InlineRun {
  chunks: string[];
  href?: string;
  bold: boolean;
  italic: boolean;
}

interface ListLevel {
  ordered: boolean;
  nextOrdinal: number;
  /** Opened by an `<li>` outside any list, or by a plain-text bullet; ends with its item. */
  implicit: boolean;
  item?: { marker: string; markerShown: boolean };
}

type BlockFrame = Omit<ShowNoteBlock, 'segments'>;

function trimEnd(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) end--;
  return text.slice(0, end);
}

/** Keeps spaces around a link label outside the link, so they are not underlined. */
function linkPieces(label: string, href: string): TextSegment[] {
  const value = label.trim();
  if (!value) return [{ type: 'text', value: label }];
  const lead = label.slice(0, label.indexOf(value));
  const trail = label.slice(lead.length + value.length);
  const pieces: TextSegment[] = lead ? [{ type: 'text', value: lead }] : [];
  pieces.push({ type: 'url', value, href });
  if (trail) pieces.push({ type: 'text', value: trail });
  return pieces;
}

export class ShowNotesBuilder {
  private readonly blocks: ShowNoteBlock[] = [];
  private runs: InlineRun[] = [];
  private readonly lists: ListLevel[] = [];
  /** Open `<a>` elements: the web address, or '' for a link that is shown as plain text. */
  private readonly links: string[] = [];
  private headingDepth = 0;
  private boldDepth = 0;
  private italicDepth = 0;
  private linkHasText = false;
  private nextSegmentIndex = 0;

  constructor(private readonly options: ShowNotesBuilderOptions) {}

  consume(token: HtmlToken): void {
    if (token.kind === 'text') this.text(token.text);
    else if (token.kind === 'open') this.open(token.name, token.attributes);
    else this.close(token.name);
  }

  finish(): ShowNotesDocument {
    this.flush();
    return { blocks: this.blocks };
  }

  private open(name: string, attributes: string): void {
    if (name === 'br') this.lineBreak();
    else if (name === 'li') this.openItem();
    else if (name === 'ul' || name === 'ol') this.openList(name === 'ol', attributes);
    else if (name === 'a') this.openLink(attributes);
    else if (HEADING_TAGS.has(name)) this.changeHeadingDepth(1);
    else if (BLOCK_TAGS.has(name)) this.flush();
    else this.changeEmphasis(name, 1);
  }

  private close(name: string): void {
    if (name === 'br') this.lineBreak();
    else if (name === 'li') this.closeItem();
    else if (name === 'ul' || name === 'ol') this.closeList();
    else if (name === 'a') this.closeLink();
    else if (HEADING_TAGS.has(name)) this.changeHeadingDepth(-1);
    else if (BLOCK_TAGS.has(name)) this.flush();
    else if (CELL_TAGS.has(name)) this.appendInline(' ');
    else this.changeEmphasis(name, -1);
  }

  private text(raw: string): void {
    const decoded = decodeHtmlEntities(raw);
    if (this.options.collapseWhitespace) {
      this.appendInline(decoded.replace(HTML_WHITESPACE_RUN, ' '));
      return;
    }
    decoded.split(SOURCE_NEWLINE).forEach((line, i) => {
      if (i > 0) this.plainNewline();
      this.appendPlainLine(line.replace(HORIZONTAL_WHITESPACE_RUN, ' '));
    });
  }

  private appendPlainLine(line: string): void {
    const startsLine = this.lastChar() === '' || this.lastChar() === '\n';
    const bullet = startsLine ? PLAIN_BULLET.exec(line) : null;
    if (bullet) this.openItem();
    this.appendInline(bullet ? line.slice(bullet[0].length) : line);
  }

  /** A newline ends a plain-text list item; otherwise it is a line break. */
  private plainNewline(): void {
    if (this.lists[this.lists.length - 1]?.item) this.closeItem();
    else this.lineBreak();
  }

  /** One break ends a line. A second in a row ends the paragraph, as `<br><br>` reads in a browser. */
  private lineBreak(): void {
    if (this.lastChar() === '\n') {
      this.flush();
      return;
    }
    this.trimRunEnds(' ');
    if (this.runs.length > 0) this.pushRun('\n', undefined);
  }

  /** Collapsed whitespace: a space at the start of a line, or after a space, is dropped. */
  private appendInline(text: string): void {
    const visible = text.startsWith(' ') && SPACE_BEFORE_CONTENT.has(this.lastChar()) ? text.slice(1) : text;
    if (!visible) return;
    const href = this.links[this.links.length - 1] || undefined;
    if (href && visible.trim()) this.linkHasText = true;
    this.pushRun(visible, href);
  }

  private pushRun(text: string, href: string | undefined): void {
    const bold = this.boldDepth > 0;
    const italic = this.italicDepth > 0;
    const last = this.runs[this.runs.length - 1];
    if (last && last.href === href && last.bold === bold && last.italic === italic) {
      last.chunks.push(text);
    } else {
      this.runs.push(href ? { chunks: [text], href, bold, italic } : { chunks: [text], bold, italic });
    }
  }

  private lastChar(): string {
    const chunks = this.runs[this.runs.length - 1]?.chunks;
    const chunk = chunks?.[chunks.length - 1] ?? '';
    return chunk.charAt(chunk.length - 1);
  }

  private trimRunEnds(chars: string): void {
    while (this.runs.length > 0) {
      const { chunks } = this.runs[this.runs.length - 1];
      while (chunks.length > 0) {
        const trimmed = trimEnd(chunks[chunks.length - 1], chars);
        if (trimmed) {
          chunks[chunks.length - 1] = trimmed;
          return;
        }
        chunks.pop();
      }
      this.runs.pop();
    }
  }

  /** Ends the current block. Blocks with no visible text are dropped. */
  private flush(): void {
    this.trimRunEnds(' \n');
    if (this.runs.length === 0) return;
    const texts = this.runs.map((run) => ({ text: run.chunks.join(''), isLink: Boolean(run.href) }));
    const restored = restoreGluedTimestampLists(texts);
    const segments = this.runs.flatMap((run, i) => this.segmentsOf(run, restored[i]));
    this.runs = [];
    this.blocks.push({ ...this.blockFrame(), segments });
  }

  /** Where the block sits: a list item's first block shows its marker; later ones align under its text. */
  private blockFrame(): BlockFrame {
    const level = this.lists[this.lists.length - 1];
    if (!level) return { kind: this.headingDepth > 0 ? 'heading' : 'paragraph', depth: 0 };
    const frame: BlockFrame = { kind: 'listItem', depth: this.listDepth() };
    if (level.ordered) frame.ordered = true;
    if (level.item && !level.item.markerShown) {
      frame.marker = level.item.marker;
      level.item.markerShown = true;
    }
    return frame;
  }

  /** `restored` is the run's text, with the line breaks of a glued timestamp list put back. */
  private segmentsOf(run: InlineRun, restored: RestoredRun): ShowNoteSegment[] {
    const pieces = run.href
      ? linkPieces(restored.text, run.href)
      : tokenizeRestoredRun(restored, this.options.maxDurationMs);
    return pieces.map((piece) => {
      const segment: ShowNoteSegment = { ...piece, index: this.nextSegmentIndex++ };
      if (run.bold) segment.bold = true;
      if (run.italic) segment.italic = true;
      return segment;
    });
  }

  private listDepth(): number {
    return Math.min(this.lists.length - 1, MAX_LIST_DEPTH);
  }

  private openList(ordered: boolean, attributes: string): void {
    this.flush();
    const start = ordered ? parseInt(readAttribute(attributes, 'start') ?? '', 10) : NaN;
    this.lists.push({ ordered, nextOrdinal: Number.isFinite(start) ? start : 1, implicit: false });
  }

  private closeList(): void {
    this.flush();
    this.lists.pop();
  }

  /** A new `<li>` also ends an unclosed one at the same level. */
  private openItem(): void {
    this.flush();
    if (this.lists.length === 0) this.lists.push({ ordered: false, nextOrdinal: 1, implicit: true });
    const level = this.lists[this.lists.length - 1];
    const marker = level.ordered
      ? `${level.nextOrdinal++}.`
      : UNORDERED_LIST_MARKERS[this.listDepth() % UNORDERED_LIST_MARKERS.length];
    level.item = { marker, markerShown: false };
  }

  private closeItem(): void {
    this.flush();
    const level = this.lists[this.lists.length - 1];
    if (!level) return;
    level.item = undefined;
    if (level.implicit) this.lists.pop();
  }

  private openLink(attributes: string): void {
    const href = decodeHtmlEntities(readAttribute(attributes, 'href') ?? '').trim();
    this.links.push(WEB_LINK.test(href) ? href : '');
    this.linkHasText = false;
  }

  /** A link with no text (an image link) shows its address, so it stays reachable. */
  private closeLink(): void {
    const href = this.links.pop();
    if (href && !this.linkHasText) this.pushRun(href, href);
  }

  private changeHeadingDepth(delta: 1 | -1): void {
    this.flush();
    this.headingDepth = Math.max(0, this.headingDepth + delta);
  }

  private changeEmphasis(name: string, delta: 1 | -1): void {
    if (BOLD_TAGS.has(name)) this.boldDepth = Math.max(0, this.boldDepth + delta);
    else if (ITALIC_TAGS.has(name)) this.italicDepth = Math.max(0, this.italicDepth + delta);
  }
}

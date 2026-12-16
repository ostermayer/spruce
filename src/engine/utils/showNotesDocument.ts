/**
 * Show notes as a small document: paragraphs, headings and nested list items, parsed from
 * feed HTML (or plain text) the way a browser lays them out.
 * Pure: no React Native or Expo imports, so it runs in Node tests.
 */
import { findActiveTimestampIndex } from '../playback/chapterNavigation';
import { TextSegment } from './formatters';
import { HtmlToken, tokenizeHtml } from './htmlTokenizer';
import { LAYOUT_TAGS, ShowNotesBuilder } from './showNotesBuilder';

/** Longer notes are cut here, so a hostile feed cannot stall the UI thread. */
export const MAX_SHOW_NOTES_CHARS = 256 * 1024;

/**
 * Most segments one block keeps. A block renders as one native Text, and Android's MapBuffer
 * counts its fragments in 16 bits: past 65,535 the whole paragraph vanishes. A block with more
 * segments shows as plain text, with no links or styles.
 */
export const MAX_SEGMENTS_PER_BLOCK = 4_000;

/** Text, web link or tappable timestamp. `index` runs through the whole document. */
export interface ShowNoteSegment extends TextSegment {
  index: number;
  bold?: boolean;
  italic?: boolean;
}

export type ShowNoteBlockKind = 'paragraph' | 'heading' | 'listItem';

export interface ShowNoteBlock {
  kind: ShowNoteBlockKind;
  /** List nesting level, 0-based. Always 0 outside lists. */
  depth: number;
  /** '•', '◦', '–' by depth, or '3.' in an ordered list. Absent on later blocks of the same item. */
  marker?: string;
  ordered?: boolean;
  segments: ShowNoteSegment[];
}

export interface ShowNotesDocument {
  blocks: ShowNoteBlock[];
}

export interface ShowNoteTimestamp {
  index: number;
  ms: number;
}

/**
 * Parses show notes. HTML laid out with blocks collapses whitespace like a browser. Text with
 * no layout tags keeps its line structure: blank lines split paragraphs, and lines starting
 * with "- ", "* " or "• " become list items. `plainFallback` is used when there is no HTML.
 * Timestamps later than `maxDurationMs` stay plain text.
 */
export function parseShowNotes(
  html: string | undefined,
  plainFallback: string,
  maxDurationMs?: number
): ShowNotesDocument {
  const markup = (html ?? '').slice(0, MAX_SHOW_NOTES_CHARS);
  if (markup.trim()) {
    const tokens = tokenizeHtml(markup);
    // Judged on surviving tokens, so a tag inside a comment or script does not count.
    const collapseWhitespace = tokens.some(isLayoutTag);
    const builder = new ShowNotesBuilder({ maxDurationMs, collapseWhitespace });
    for (const token of tokens) builder.consume(token);
    return withinSegmentCap(builder.finish());
  }
  const builder = new ShowNotesBuilder({ maxDurationMs, collapseWhitespace: false });
  builder.consume({ kind: 'text', text: (plainFallback ?? '').slice(0, MAX_SHOW_NOTES_CHARS) });
  return withinSegmentCap(builder.finish());
}

/** Each block within the segment cap. Segment indices run on through the document. */
function withinSegmentCap(doc: ShowNotesDocument): ShowNotesDocument {
  if (doc.blocks.every((block) => block.segments.length <= MAX_SEGMENTS_PER_BLOCK)) return doc;
  let index = 0;
  const blocks = doc.blocks.map((block): ShowNoteBlock => {
    const fits = block.segments.length <= MAX_SEGMENTS_PER_BLOCK;
    const segments: TextSegment[] = fits ? block.segments : [{ type: 'text', value: plainText(block) }];
    return { ...block, segments: segments.map((segment) => ({ ...segment, index: index++ })) };
  });
  return { blocks };
}

function plainText(block: ShowNoteBlock): string {
  return block.segments.map((segment) => segment.value).join('');
}

function isLayoutTag(token: HtmlToken): boolean {
  return token.kind !== 'text' && LAYOUT_TAGS.has(token.name);
}

/** Every tappable timestamp, in reading order. */
export function showNoteTimestamps(doc: ShowNotesDocument): ShowNoteTimestamp[] {
  const timestamps: ShowNoteTimestamp[] = [];
  for (const block of doc.blocks) {
    for (const segment of block.segments) {
      if (segment.type === 'timestamp' && typeof segment.ms === 'number') {
        timestamps.push({ index: segment.index, ms: segment.ms });
      }
    }
  }
  return timestamps;
}

/** Segment index of the timestamp the playhead has most recently passed, or -1. */
export function activeShowNoteTimestampIndex(
  timestamps: readonly ShowNoteTimestamp[],
  positionMs: number
): number {
  const match = findActiveTimestampIndex(
    timestamps.map((t) => t.ms),
    positionMs
  );
  return match >= 0 ? timestamps[match].index : -1;
}

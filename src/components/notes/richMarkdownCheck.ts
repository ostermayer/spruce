import {
  hasUnsupportedRichMarkdown,
  normalizeMarkdownForRoundTrip,
} from '../../engine/notes/personalNotes';

export const RICH_TEXT_UNSUPPORTED_MESSAGE =
  "This note uses Markdown that the rich editor can't show.";

/**
 * Pure native-safe check deciding whether a Markdown string can switch into the TipTap
 * rich-text DOM editor without losing unsupported structures (tables, footnotes, images,
 * reference links, raw HTML, task lists, or display math).
 * Intentionally keeps TipTap/ProseMirror strictly inside the `'use dom'` bundle.
 */
export function canRoundTripInRichEditor(markdown: string): boolean {
  const normalized = normalizeMarkdownForRoundTrip(markdown);
  if (!normalized) return true;
  return !hasUnsupportedRichMarkdown(normalized);
}

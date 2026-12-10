import { StarterKit } from '@tiptap/starter-kit';
import { Link } from '@tiptap/extension-link';
import { MarkdownManager } from '@tiptap/markdown';
import {
  hasUnsupportedRichMarkdown,
  normalizeMarkdownForRoundTrip,
} from '../../engine/notes/personalNotes';

export const RICH_TEXT_UNSUPPORTED_MESSAGE =
  "This note uses Markdown that the rich editor can't show.";

let managerInstance: MarkdownManager | null = null;

function getMarkdownManager(): MarkdownManager {
  if (!managerInstance) {
    managerInstance = new MarkdownManager({
      extensions: [StarterKit, Link.configure({ openOnClick: false })],
    });
  }
  return managerInstance;
}

/**
 * Checks whether a Markdown string can switch into the TipTap rich editor without losing
 * unsupported constructs (tables, footnotes, raw HTML, task lists, etc.).
 */
export function canRoundTripInRichEditor(markdown: string): boolean {
  const normalized = normalizeMarkdownForRoundTrip(markdown);
  if (!normalized) return true;
  if (hasUnsupportedRichMarkdown(normalized)) return false;
  try {
    const manager = getMarkdownManager();
    const doc = manager.parse(normalized);
    const roundTripped = normalizeMarkdownForRoundTrip(manager.serialize(doc));
    // Re-parse once to compare normalized AST representation, tolerating benign bullet syntax (`*` vs `-`).
    const canonicalSecond = normalizeMarkdownForRoundTrip(
      manager.serialize(manager.parse(roundTripped))
    );
    // Reject if significant text content was dropped during parse/serialize.
    const stripSyntax = (s: string) => s.replace(/[*_`#>[\]()-]/g, '').replace(/\s+/g, ' ').trim();
    if (stripSyntax(roundTripped) !== stripSyntax(normalized)) return false;
    return canonicalSecond === roundTripped;
  } catch {
    return false;
  }
}

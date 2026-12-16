import assert from 'node:assert/strict';
import { tokenizeShowNotes } from '../utils/formatters';
import { parseShowNotes, ShowNotesDocument } from '../utils/showNotesDocument';

// Views of parsed show notes shared by the show-notes safety and review tests.

/** Each block as one string (links in [brackets]), and every timestamp's text. */
export function view(doc: ShowNotesDocument) {
  return {
    blocks: doc.blocks.map((block) => block.segments.map((s) => (s.type === 'url' ? `[${s.value}]` : s.value)).join('')),
    times: doc.blocks.flatMap((block) => block.segments).filter((s) => s.type === 'timestamp').map((s) => s.value),
  };
}

/** The lines of a one-paragraph note. */
export function lines(paragraph: string, durationMs?: number): string[] {
  const { blocks } = view(parseShowNotes(`<p>${paragraph}</p>`, '', durationMs));
  assert.equal(blocks.length, 1);
  return blocks[0].split('\n');
}

/** A one-paragraph note renders as main did: main's tokenizer on its text, unchanged. */
export function assertAsMain(paragraph: string, durationMs?: number) {
  const { blocks } = parseShowNotes(`<p>${paragraph}</p>`, '', durationMs);
  assert.equal(blocks.length, 1);
  const pieces = (segments: { type: string; value: string }[]) => segments.map((s) => `${s.type}:${s.value}`);
  assert.deepEqual(pieces(blocks[0].segments), pieces(tokenizeShowNotes(paragraph, durationMs)));
}

/** "m:ss" under an hour, "h:mm:ss" after. */
export function clock(seconds: number): string {
  const ss = String(seconds % 60).padStart(2, '0');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}:${ss}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${ss}`;
}

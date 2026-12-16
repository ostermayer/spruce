/**
 * A show-notes block's styled text, link and timestamp pieces, with the line breaks of its glued
 * timestamp lists put back (ADR-043). A block renders as one native Text, and Android's MapBuffer
 * counts its fragments in 16 bits: past 65,535 the whole paragraph vanishes. So a repair that
 * would take a block past the cap gives way to the block as main rendered it, and a block that is
 * past the cap even then shows as plain text.
 * Pure: no React Native or Expo imports, so it runs in Node tests.
 */
import { TextSegment, tokenizeShowNotes } from './formatters';
import { restoreGluedTimestampLists } from './gluedTimestampList';

/** Most pieces one block keeps; far below Android's 16-bit fragment count. */
export const MAX_SEGMENTS_PER_BLOCK = 4_000;

/** Text with one style; `href` makes it a link. */
export interface StyledRun {
  text: string;
  href?: string;
  bold: boolean;
  italic: boolean;
}

export interface StyledPiece extends TextSegment {
  bold?: boolean;
  italic?: boolean;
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

/** Each run's pieces, `texts[i]` standing for the text of run `i`. */
function piecesOf(runs: readonly StyledRun[], texts: readonly string[], maxDurationMs?: number): StyledPiece[] {
  return runs.flatMap((run, i) => {
    const pieces = run.href ? linkPieces(texts[i], run.href) : tokenizeShowNotes(texts[i], maxDurationMs);
    return pieces.map((piece) => {
      const styled: StyledPiece = { ...piece };
      if (run.bold) styled.bold = true;
      if (run.italic) styled.italic = true;
      return styled;
    });
  });
}

/** The block's pieces: repaired, else as main rendered it, else plain text, whichever fits the cap first. */
export function blockPieces(runs: readonly StyledRun[], maxDurationMs?: number): StyledPiece[] {
  const texts = runs.map((run) => run.text);
  const restored = restoreGluedTimestampLists(runs.map((run) => ({ text: run.text, isLink: Boolean(run.href) })));
  const repaired = piecesOf(runs, restored, maxDurationMs);
  if (repaired.length <= MAX_SEGMENTS_PER_BLOCK) return repaired;
  const unchanged = restored.every((text, i) => text === texts[i]);
  const main = unchanged ? repaired : piecesOf(runs, texts, maxDurationMs);
  if (main.length <= MAX_SEGMENTS_PER_BLOCK) return main;
  return [{ type: 'text', value: texts.join('') }];
}

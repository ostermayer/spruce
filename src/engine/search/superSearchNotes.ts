/**
 * Super Search for the Notes list: notes that match only the related terms, listed after
 * the direct local hits. Uses the notes' own offline ranking (searchNotesLocally), which
 * already weighs expansion words below typed words.
 *
 * Pure (no React Native or Expo imports).
 */

import {
  BookmarkLike,
  EpisodeNote,
  NoteSearchHit,
  searchNotesLocally,
} from '../notes/notesModel';

export const SUPER_SEARCH_NOTE_REASON = 'Super Search';
const REASON_SEPARATOR = ' • ';

/**
 * Direct local Notes search returning both the display-capped list (default 30) and the
 * uncapped direct-match count so Super Search skips fully matched lists larger than 30 (Astra F16).
 */
export function selectLocalNoteHits(
  notes: EpisodeNote[],
  query: string,
  options?: {
    limit?: number;
    bookmarksByEpisodeKey?: Record<string, BookmarkLike[]>;
  }
): { displayHits: NoteSearchHit[]; totalDirectMatches: number } {
  const trimmed = query.trim();
  if (!trimmed || notes.length === 0) {
    return { displayHits: [], totalDirectMatches: 0 };
  }
  const displayLimit = options?.limit ?? 30;
  const allHits = searchNotesLocally(notes, trimmed, {
    limit: Math.max(displayLimit, notes.length),
    bookmarksByEpisodeKey: options?.bookmarksByEpisodeKey,
  });
  return {
    displayHits: allHits.slice(0, displayLimit),
    totalDirectMatches: allHits.length,
  };
}

/** Related-only note hits, marked "Super Search • …" so the card and VoiceOver say so. */
export function superSearchNoteHits(
  notes: EpisodeNote[],
  query: string,
  terms: readonly string[],
  directHits: readonly NoteSearchHit[],
  bookmarksByEpisodeKey?: Record<string, BookmarkLike[]>
): NoteSearchHit[] {
  if (terms.length === 0) return [];
  // relatedOnly skips every note the typed words match (listed or not), so direct matches
  // never crowd related ones out of the limit and are never labelled Super Search.
  const expanded = searchNotesLocally(notes, query, {
    expanded: { keywords: [], synonyms: [...terms], entities: [] },
    bookmarksByEpisodeKey,
    relatedOnly: true,
  });
  const directIds = new Set(directHits.map((hit) => hit.note.id));
  return expanded
    .filter((hit) => !directIds.has(hit.note.id))
    .map((hit) => ({
      ...hit,
      matchReason: `${SUPER_SEARCH_NOTE_REASON}${REASON_SEPARATOR}${hit.matchReason}`,
    }));
}

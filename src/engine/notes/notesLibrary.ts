/**
 * Shared Notes Library model driving both the Folders grid and the Tree explorer.
 * Pure TypeScript (zero React Native / Expo imports) so both views always agree on
 * grouping, counts, order, and local search.
 */

import { Podcast } from '../../models/types';
import { resolvePodcastArtwork } from '../utils/artwork';
import {
  foldForSearch,
  indexLibraryShows,
  libraryShowKey,
  searchTerms,
  UNKNOWN_SHOW_TITLE,
} from './archiveShows';
import { EpisodeNote } from './notesModel';

export interface LibraryShow {
  key: string;
  title: string;
  artworkUrl?: string;
  podcastId?: string;
  noteCount: number;
  lastActivityAt: number;
  /** Newest episode first by `publishedAt`. */
  notes: EpisodeNote[];
}

/** Activity timestamp used to order shows: when listened, or when captured. */
export function noteActivityAt(note: EpisodeNote): number {
  return note.listenedAt || note.createdAt || 0;
}

function byPublishedDesc(a: EpisodeNote, b: EpisodeNote): number {
  return (b.publishedAt || 0) - (a.publishedAt || 0) || a.episodeKey.localeCompare(b.episodeKey);
}

function byActivityDesc(a: EpisodeNote, b: EpisodeNote): number {
  return noteActivityAt(b) - noteActivityAt(a) || a.episodeKey.localeCompare(b.episodeKey);
}

function byShowActivityDesc(a: LibraryShow, b: LibraryShow): number {
  return b.lastActivityAt - a.lastActivityAt || a.key.localeCompare(b.key);
}

function buildShowEntry(
  key: string,
  items: EpisodeNote[],
  podcast: Podcast | undefined
): LibraryShow {
  const byRecent = [...items].sort(byActivityDesc);
  const notes = [...items].sort(byPublishedDesc);
  const newestTitle = byRecent.find((n) => n.podcastTitle?.trim())?.podcastTitle.trim();
  const newestArt = byRecent.find((n) => n.artworkUrl?.trim())?.artworkUrl?.trim();
  return {
    key,
    title: podcast?.title.trim() || newestTitle || UNKNOWN_SHOW_TITLE,
    artworkUrl: resolvePodcastArtwork(podcast) ?? newestArt,
    podcastId: podcast?.id,
    noteCount: notes.length,
    lastActivityAt: byRecent[0] ? noteActivityAt(byRecent[0]) : 0,
    notes,
  };
}

/**
 * Groups all notes (every status) into show folders ordered by most recent activity,
 * with each show's documents ordered newest episode first by `publishedAt`.
 */
export function buildNotesLibrary(
  notes: readonly EpisodeNote[],
  podcasts: readonly Podcast[]
): LibraryShow[] {
  if (notes.length === 0) return [];
  const library = indexLibraryShows(podcasts);
  const groups = new Map<string, { podcast?: Podcast; items: EpisodeNote[] }>();
  for (const note of notes) {
    const { key, podcast } = libraryShowKey(note, library);
    const existing = groups.get(key);
    if (existing) existing.items.push(note);
    else groups.set(key, { podcast, items: [note] });
  }
  const shows: LibraryShow[] = [];
  for (const [key, group] of groups) {
    shows.push(buildShowEntry(key, group.items, group.podcast));
  }
  return shows.sort(byShowActivityDesc);
}

function noteMatchesTerms(note: EpisodeNote, showTitleFolded: string, terms: readonly string[]): boolean {
  const haystack = [
    foldForSearch(note.episodeTitle),
    showTitleFolded,
    foldForSearch(note.podcastTitle),
    foldForSearch(note.summary),
    foldForSearch(note.tags.join(' ')),
  ].join(' ');
  return terms.every((term) => haystack.includes(term));
}

/** Instant local folded search across episode titles, show titles, summaries, and tags. */
export function searchNotesLibrary(
  shows: readonly LibraryShow[],
  query: string
): EpisodeNote[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const hits: EpisodeNote[] = [];
  for (const show of shows) {
    const showTitleFolded = foldForSearch(show.title);
    for (const note of show.notes) {
      if (noteMatchesTerms(note, showTitleFolded, terms)) hits.push(note);
    }
  }
  return hits.sort(byActivityDesc);
}

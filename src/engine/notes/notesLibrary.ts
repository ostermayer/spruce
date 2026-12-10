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
import { EpisodeNote, PersonalNote } from './notesModel';
import { personalNoteSearchText } from './personalNotes';

export interface LibraryDocument {
  episodeKey: string;
  note?: EpisodeNote;
  personal?: PersonalNote;
  podcastTitle: string;
  episodeTitle: string;
  artworkUrl?: string;
  publishedAt: number;
  lastActivityAt: number;
}

export interface LibraryShow {
  key: string;
  title: string;
  artworkUrl?: string;
  podcastId?: string;
  noteCount: number;
  lastActivityAt: number;
  /** Merged Spruce + personal documents, newest episode first by `publishedAt`. */
  documents: LibraryDocument[];
  /** Spruce notes in this show, newest episode first by `publishedAt`. */
  notes: EpisodeNote[];
}

/** Activity timestamp used to order shows: when listened, or when captured. */
export function noteActivityAt(note: EpisodeNote): number {
  return note.listenedAt || note.createdAt || 0;
}

function byDocPublishedDesc(a: LibraryDocument, b: LibraryDocument): number {
  return (b.publishedAt || 0) - (a.publishedAt || 0) || a.episodeKey.localeCompare(b.episodeKey);
}

function byDocActivityDesc(a: LibraryDocument, b: LibraryDocument): number {
  return b.lastActivityAt - a.lastActivityAt || a.episodeKey.localeCompare(b.episodeKey);
}

function byActivityDesc(a: EpisodeNote, b: EpisodeNote): number {
  return noteActivityAt(b) - noteActivityAt(a) || a.episodeKey.localeCompare(b.episodeKey);
}

function byShowActivityDesc(a: LibraryShow, b: LibraryShow): number {
  return b.lastActivityAt - a.lastActivityAt || a.key.localeCompare(b.key);
}

function buildShowEntry(
  key: string,
  items: LibraryDocument[],
  podcast: Podcast | undefined
): LibraryShow {
  const byRecent = [...items].sort(byDocActivityDesc);
  const documents = [...items].sort(byDocPublishedDesc);
  const notes = documents.map((d) => d.note).filter((n): n is EpisodeNote => Boolean(n));
  const newestTitle = byRecent.find((d) => d.podcastTitle?.trim())?.podcastTitle.trim();
  const newestArt = byRecent.find((d) => d.artworkUrl?.trim())?.artworkUrl?.trim();
  return {
    key,
    title: podcast?.title.trim() || newestTitle || UNKNOWN_SHOW_TITLE,
    artworkUrl: resolvePodcastArtwork(podcast) ?? newestArt,
    podcastId: podcast?.id,
    noteCount: documents.length,
    lastActivityAt: byRecent[0]?.lastActivityAt ?? 0,
    documents,
    notes,
  };
}

function buildDocuments(
  notes: readonly EpisodeNote[],
  personalNotes: readonly PersonalNote[]
): { doc: LibraryDocument; feedUrl?: string; podcastTitle?: string }[] {
  const personalByKey = new Map<string, PersonalNote>();
  for (const p of personalNotes) {
    if (p.markdown.trim()) personalByKey.set(p.episodeKey, p);
  }
  const seen = new Set<string>();
  const out: { doc: LibraryDocument; feedUrl?: string; podcastTitle?: string }[] = [];

  for (const note of notes) {
    seen.add(note.episodeKey);
    const personal = personalByKey.get(note.episodeKey);
    const personalActivity = personal ? personal.updatedAt || personal.createdAt || 0 : 0;
    out.push({
      feedUrl: note.feedUrl || personal?.feedUrl,
      podcastTitle: note.podcastTitle || personal?.podcastTitle,
      doc: {
        episodeKey: note.episodeKey,
        note,
        personal,
        podcastTitle: note.podcastTitle || personal?.podcastTitle || '',
        episodeTitle: note.episodeTitle || personal?.episodeTitle || 'Untitled Episode',
        artworkUrl: note.artworkUrl || personal?.artworkUrl,
        publishedAt: note.publishedAt || personal?.publishedAt || 0,
        lastActivityAt: Math.max(noteActivityAt(note), personalActivity),
      },
    });
  }

  for (const [episodeKey, personal] of personalByKey) {
    if (seen.has(episodeKey)) continue;
    out.push({
      feedUrl: personal.feedUrl,
      podcastTitle: personal.podcastTitle,
      doc: {
        episodeKey,
        personal,
        podcastTitle: personal.podcastTitle || '',
        episodeTitle: personal.episodeTitle || 'Untitled Episode',
        artworkUrl: personal.artworkUrl,
        publishedAt: personal.publishedAt || 0,
        lastActivityAt: personal.updatedAt || personal.createdAt || 0,
      },
    });
  }

  return out;
}

/**
 * Groups all Spruce notes and personal notes into show folders ordered by most recent activity,
 * with each show's documents ordered newest episode first by `publishedAt`.
 */
export function buildNotesLibrary(
  notes: readonly EpisodeNote[],
  podcasts: readonly Podcast[],
  personalNotes: readonly PersonalNote[] = []
): LibraryShow[] {
  const merged = buildDocuments(notes, personalNotes);
  if (merged.length === 0) return [];
  const library = indexLibraryShows(podcasts);
  const groups = new Map<string, { podcast?: Podcast; items: LibraryDocument[] }>();
  for (const entry of merged) {
    const { key, podcast } = libraryShowKey(
      { feedUrl: entry.feedUrl, podcastTitle: entry.podcastTitle },
      library
    );
    const existing = groups.get(key);
    if (existing) existing.items.push(entry.doc);
    else groups.set(key, { podcast, items: [entry.doc] });
  }
  const shows: LibraryShow[] = [];
  for (const [key, group] of groups) {
    shows.push(buildShowEntry(key, group.items, group.podcast));
  }
  return shows.sort(byShowActivityDesc);
}

/** URL-safe route token for `LibraryShow.key` (safe even when feed keys contain `/` or `%`). */
export function encodeShowRouteParam(showKey: string): string {
  const bytes = new TextEncoder().encode(showKey);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/** Decodes a route token from `encodeShowRouteParam` (falls back to raw string for plain keys). */
export function decodeShowRouteParam(param: string | undefined): string {
  if (!param) return '';
  if (param.length % 2 === 0 && /^[0-9a-f]+$/i.test(param)) {
    try {
      const bytes = new Uint8Array(param.length / 2);
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(param.slice(i * 2, i * 2 + 2), 16);
      }
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      // Fall back to plain string if not valid UTF-8 hex
    }
  }
  return param;
}

function docMatchesTerms(
  doc: LibraryDocument,
  showTitleFolded: string,
  terms: readonly string[]
): boolean {
  const parts = [
    foldForSearch(doc.episodeTitle),
    showTitleFolded,
    foldForSearch(doc.podcastTitle),
    doc.note ? foldForSearch(doc.note.summary) : '',
    doc.note ? foldForSearch(doc.note.tags.join(' ')) : '',
    doc.personal ? foldForSearch(personalNoteSearchText(doc.personal)) : '',
  ];
  const haystack = parts.join(' ');
  return terms.every((term) => haystack.includes(term));
}

/** Instant local folded search across Spruce notes and personal notes. */
export function searchLibraryDocuments(
  shows: readonly LibraryShow[],
  query: string
): LibraryDocument[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const hits: LibraryDocument[] = [];
  for (const show of shows) {
    const showTitleFolded = foldForSearch(show.title);
    for (const doc of show.documents) {
      if (docMatchesTerms(doc, showTitleFolded, terms)) hits.push(doc);
    }
  }
  return hits.sort(byDocActivityDesc);
}

/** Instant local folded search returning matching Spruce `EpisodeNote`s. */
export function searchNotesLibrary(
  shows: readonly LibraryShow[],
  query: string
): EpisodeNote[] {
  return searchLibraryDocuments(shows, query)
    .map((d) => d.note)
    .filter((n): n is EpisodeNote => Boolean(n))
    .sort(byActivityDesc);
}

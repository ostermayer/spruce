import { useMemo } from 'react';
import { selectPodcastsById, usePineStore } from '../../store/usePineStore';
import { usePineNotesStore } from '../../engine/notes/notesService';
import { buildNotesLibrary, LibraryShow } from '../../engine/notes/notesLibrary';
import { countNotesByStatus, NotesStatusCounts } from '../../engine/notes/notesListModel';
import { EpisodeNote } from '../../engine/notes/notesModel';
import { Podcast } from '../../models/types';

export interface NotesLibrarySnapshot {
  initialized: boolean;
  notes: EpisodeNote[];
  shows: LibraryShow[];
  counts: NotesStatusCounts;
  podcastsById: Record<string, Podcast>;
}

// Share one derived snapshot across index, show/[show], and processing while store refs match.
let cachedNotesRef: EpisodeNote[] | null = null;
let cachedPodcastsRef: Podcast[] | null = null;
let cachedDerived: {
  shows: LibraryShow[];
  counts: NotesStatusCounts;
  podcastsById: Record<string, Podcast>;
} | null = null;

function deriveSharedLibrary(notes: EpisodeNote[], podcasts: Podcast[]) {
  if (cachedDerived && cachedNotesRef === notes && cachedPodcastsRef === podcasts) {
    return cachedDerived;
  }
  cachedNotesRef = notes;
  cachedPodcastsRef = podcasts;
  cachedDerived = {
    podcastsById: selectPodcastsById(podcasts),
    shows: buildNotesLibrary(notes, podcasts),
    counts: countNotesByStatus(notes),
  };
  return cachedDerived;
}

/** Shared hook feeding Folders, Tree, Show detail, and Processing screens from one model. */
export function useNotesLibrary(): NotesLibrarySnapshot {
  const podcasts = usePineStore((s) => s.podcasts);
  const initialized = usePineNotesStore((s) => s.initialized);
  const notes = usePineNotesStore((s) => s.notes);

  const derived = useMemo(() => deriveSharedLibrary(notes, podcasts), [notes, podcasts]);

  return { initialized, notes, ...derived };
}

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

/** Shared hook feeding Folders, Tree, Show detail, and Processing screens from one model. */
export function useNotesLibrary(): NotesLibrarySnapshot {
  const podcasts = usePineStore((s) => s.podcasts);
  const initialized = usePineNotesStore((s) => s.initialized);
  const notes = usePineNotesStore((s) => s.notes);

  const podcastsById = useMemo(() => selectPodcastsById(podcasts), [podcasts]);
  const shows = useMemo(() => buildNotesLibrary(notes, podcasts), [notes, podcasts]);
  const counts = useMemo(() => countNotesByStatus(notes), [notes]);

  return { initialized, notes, shows, counts, podcastsById };
}

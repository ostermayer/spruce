import { useMemo } from 'react';
import { selectPodcastsById } from '../../store/usePineStore';
import { useFocusGatedNotesStore, useFocusGatedStore } from '../focusGatedStore';
import { usePineNotesStore } from '../../engine/notes/notesService';
import { buildNotesLibrary, LibraryShow } from '../../engine/notes/notesLibrary';
import { countNotesByStatus, NotesStatusCounts } from '../../engine/notes/notesListModel';
import { EpisodeNote, PersonalNote } from '../../engine/notes/notesModel';
import { Podcast } from '../../models/types';

export interface NotesLibrarySnapshot {
  initialized: boolean;
  notes: EpisodeNote[];
  personalNotes: Record<string, PersonalNote>;
  shows: LibraryShow[];
  counts: NotesStatusCounts;
  podcastsById: Record<string, Podcast>;
}

// Share one derived snapshot across index, show/[show], and processing while store refs match.
let cachedNotesRef: EpisodeNote[] | null = null;
let cachedPersonalRef: Record<string, PersonalNote> | null = null;
let cachedPodcastsRef: Podcast[] | null = null;
let cachedDerived: {
  shows: LibraryShow[];
  counts: NotesStatusCounts;
  podcastsById: Record<string, Podcast>;
} | null = null;

function deriveSharedLibrary(
  notes: EpisodeNote[],
  personalNotes: Record<string, PersonalNote>,
  podcasts: Podcast[]
) {
  if (
    cachedDerived &&
    cachedNotesRef === notes &&
    cachedPersonalRef === personalNotes &&
    cachedPodcastsRef === podcasts
  ) {
    return cachedDerived;
  }
  cachedNotesRef = notes;
  cachedPersonalRef = personalNotes;
  cachedPodcastsRef = podcasts;
  cachedDerived = {
    podcastsById: selectPodcastsById(podcasts),
    shows: buildNotesLibrary(notes, podcasts, Object.values(personalNotes)),
    counts: countNotesByStatus(notes),
  };
  return cachedDerived;
}

/** Shared hook feeding Folders, Tree, Show detail, and Processing screens from one model. */
export function useNotesLibrary(isFocused = true): NotesLibrarySnapshot {
  const podcasts = useFocusGatedStore(isFocused, (s) => s.podcasts);
  const initialized = usePineNotesStore((s) => s.initialized);
  const notes = useFocusGatedNotesStore(isFocused, (s) => s.notes);
  const personalNotes = useFocusGatedNotesStore(isFocused, (s) => s.personalNotes);

  const derived = useMemo(
    () => deriveSharedLibrary(notes, personalNotes, podcasts),
    [notes, personalNotes, podcasts]
  );

  return { initialized, notes, personalNotes, ...derived };
}

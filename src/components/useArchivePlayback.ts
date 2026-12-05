import { useMemo } from 'react';
import { Episode, Podcast } from '../models/types';
import { usePineNotesStore } from '../engine/notes/notesService';
import { archivePlaybackShowTitle } from '../engine/notes/archivePlayback';
import { findArchivedCopy } from '../engine/notes/archiveIdentity';
import { archiveLibrary } from '../engine/notes/archiveLibrary';
import { usePineStore } from '../store/usePineStore';

/**
 * True when the listener's Archive holds a copy of this library episode, also one archived
 * before the show's feed moved. Keys are hashes, so this runs only when the Archive or the
 * row changes, and not at all while the Archive is empty.
 */
export function useIsArchivedCopy(episode: Episode, podcast?: Podcast): boolean {
  const archived = usePineNotesStore((s) => s.archivedEpisodes);
  // The same object until a show title or feed changes, so other show updates re-render no row.
  const library = usePineStore((s) => archiveLibrary(s.podcasts));
  const { id, guid, mediaUrl } = episode;
  return useMemo(
    () => findArchivedCopy({ id, guid, mediaUrl }, podcast, archived, library) !== undefined,
    [archived, id, guid, mediaUrl, podcast, library]
  );
}

/** Show title for a session-only archived episode, which has no podcast row. */
export function useArchivePlaybackShowTitle(episode: Episode | undefined): string | undefined {
  return usePineNotesStore((s) =>
    episode ? archivePlaybackShowTitle(episode, s.archivedEpisodes) : undefined
  );
}

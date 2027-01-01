import { fileContentHash } from '../../../modules/spruce-audio-align';
import type { Episode } from '../../models/types';
import type { usePineNotesStore } from '../../engine/notes/notesService';
import { type DownloadContentHash, resolveAlignedContentHash } from '../../engine/playback/smartSkip';

type NotesState = ReturnType<typeof usePineNotesStore.getState>;

/**
 * Content hashes found for an open transcript. The notes store learns a download's hash only when
 * it plays, which is too late for the first Play or tapped line after a restart. Kept apart from
 * the store, because Smart Skip reads its copy there.
 */
const foundById = new Map<string, DownloadContentHash>();

/** The download's content hash, as Smart Skip knows it or as found here; undefined while unknown. */
export function downloadHashOf(notes: NotesState, episode: Episode): string | undefined {
  const { id, downloadedAt } = episode;
  const hashFrom = (noted: DownloadContentHash | undefined) =>
    resolveAlignedContentHash({ noted, downloadedAt, playingLocalFile: true });
  return hashFrom(notes.episodeContentHashById[id]) ?? hashFrom(foundById.get(id));
}

/** The download was aligned once, and only its unknown hash keeps the transcript from using that. */
export function needsDownloadHash(notes: NotesState, episodeKey: string, episode: Episode): boolean {
  if (episode.downloadStatus !== 'downloaded' || !episode.localFileUri) return false;
  if (downloadHashOf(notes, episode) !== undefined) return false;
  return Object.keys(notes.alignedVersionByFile).some((key) => key.startsWith(`${episodeKey}|`));
}

/** Reads the file once in the background. The module keeps the hash, so the play after it does not. */
export async function findDownloadHash({ id, localFileUri, downloadedAt }: Episode): Promise<void> {
  if (!localFileUri) return;
  try {
    foundById.set(id, { contentHash: await fileContentHash(localFileUri), downloadedAt });
  } catch {
    // Unknown stays unknown: the transcript works as it does without an alignment.
  }
}

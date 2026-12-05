import { Episode } from '../../models/types';
import { usePineStore } from '../../store/usePineStore';
import { PineDatabase } from '../../engine/storage/database';
import { deleteLocalMediaFile } from '../../engine/downloads/downloadManager';
import { ArchivedEpisodeItem } from '../../engine/notes/notesService';
import { restoredEpisodeGuid } from '../../engine/notes/archiveIdentity';
import { ArchiveShow } from '../../engine/notes/archiveShows';
import {
  buildRestoredEpisode,
  importedRestoreDescription,
  RESTORED_IN_SHOW_DESCRIPTION,
  RestoredFile,
  restoredMimeType,
  restoredPublishDate,
  withRestoredDownload,
} from '../../engine/notes/archiveRestore';

const MS_PER_SEC = 1000;
const FILE_EXTENSION = /\.[a-z0-9]{2,5}$/i;

export type RestoreTarget =
  | { kind: 'update'; episode: Episode }
  | { kind: 'insert'; podcastId: string }
  | { kind: 'imported'; feedFailed?: boolean };

const EPISODE_LEFT_MESSAGE = 'This episode left your library while it downloaded.';
const SHOW_LEFT_MESSAGE = 'This show left your library while the episode downloaded.';

function libraryHasEpisode(episodeId: string): boolean {
  return usePineStore.getState().episodes.some((e) => e.id === episodeId);
}

function libraryHasShow(podcastId: string): boolean {
  return usePineStore.getState().podcasts.some((p) => p.id === podcastId);
}

/** Runs a database write; on failure the downloaded file goes too, so nothing half-saved stays. */
async function persistOrDiscard(file: RestoredFile, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (err) {
    deleteLocalMediaFile(file.localFileUri);
    throw err;
  }
}

/** The library episode gets the file, then is marked unplayed from the start. Saved before shown. */
async function commitUpdate(episodeId: string, file: RestoredFile): Promise<void> {
  if (!libraryHasEpisode(episodeId)) {
    deleteLocalMediaFile(file.localFileUri);
    throw new Error(EPISODE_LEFT_MESSAGE);
  }
  const now = Date.now();
  await persistOrDiscard(file, () =>
    PineDatabase.updateEpisodeDownloadState({
      episodeId,
      downloadStatus: 'downloaded',
      downloadProgress: 1,
      localFileUri: file.localFileUri,
      fileSizeBytes: file.fileSizeBytes,
      downloadedAt: now,
      downloadedAutomatically: false,
    })
  );
  if (!libraryHasEpisode(episodeId)) {
    deleteLocalMediaFile(file.localFileUri);
    throw new Error(EPISODE_LEFT_MESSAGE);
  }
  usePineStore.setState((s) => ({
    episodes: s.episodes.map((e) => (e.id === episodeId ? withRestoredDownload(e, file, now) : e)),
  }));
  const store = usePineStore.getState();
  // Never jump the player back to the start of the episode it is playing.
  if (store.playback.currentEpisodeId !== episodeId) await store.setEpisodePlayed(episodeId, false);
  store.refreshAppIconBadge();
}

async function commitInsert(item: ArchivedEpisodeItem, podcastId: string, file: RestoredFile): Promise<void> {
  if (!libraryHasShow(podcastId)) {
    deleteLocalMediaFile(file.localFileUri);
    throw new Error(SHOW_LEFT_MESSAGE);
  }
  const restored = buildRestoredEpisode({
    item,
    podcastId,
    file,
    description: RESTORED_IN_SHOW_DESCRIPTION,
    nowMs: Date.now(),
  });
  await persistOrDiscard(file, () => PineDatabase.upsertEpisode(restored));
  // Unsubscribing during the write removes the show's episodes; this one must not come back.
  if (!libraryHasShow(podcastId)) {
    await PineDatabase.deleteEpisode(restored.id).catch(() => {});
    deleteLocalMediaFile(file.localFileUri);
    throw new Error(SHOW_LEFT_MESSAGE);
  }
  usePineStore.setState((s) => ({
    episodes: [restored, ...s.episodes.filter((e) => e.id !== restored.id)],
  }));
  usePineStore.getState().refreshAppIconBadge();
}

/** Imported Media keeps the original date and names the show in the description. */
async function commitImported(item: ArchivedEpisodeItem, show: ArchiveShow, file: RestoredFile): Promise<void> {
  const extension = file.localFileUri.match(FILE_EXTENSION)?.[0] ?? '.mp3';
  let imported: Episode;
  try {
    imported = await usePineStore.getState().importLocalMediaFile({
      uri: file.localFileUri,
      name: `archived${extension}`,
      mimeType: restoredMimeType(file.localFileUri),
      size: file.fileSizeBytes,
    });
  } finally {
    // Imported Media keeps its own copy; the download is only the source.
    deleteLocalMediaFile(file.localFileUri);
  }
  const restored: Episode = {
    ...imported,
    guid: restoredEpisodeGuid(item.episodeKey),
    title: item.episodeTitle?.trim() || imported.title,
    description: importedRestoreDescription(show.title),
    pubDate: restoredPublishDate(item),
    // An unknown archived duration keeps the one the import read from the file.
    durationMs: item.durationSec ? item.durationSec * MS_PER_SEC : imported.durationMs,
    artworkUrl: item.artworkUrl ?? show.artworkUrl,
    updatedAt: Date.now(),
  };
  try {
    // The upsert's update leaves guid alone, so the plain import row is replaced, not updated.
    await PineDatabase.deleteEpisode(imported.id);
    await PineDatabase.upsertEpisode(restored);
  } catch (err) {
    // Without its archive identity the import would be a stray copy; a retry makes a clean one.
    await usePineStore.getState().deleteImportedEpisode(imported.id).catch(() => {});
    throw err;
  }
  usePineStore.setState((s) => ({
    episodes: s.episodes.map((e) => (e.id === restored.id ? restored : e)),
  }));
}

/** Puts a downloaded archive file where the plan says: on the library episode, a new one, or Imported Media. */
export async function commitRestore(
  item: ArchivedEpisodeItem,
  show: ArchiveShow,
  target: RestoreTarget,
  file: RestoredFile
): Promise<void> {
  if (target.kind === 'update') return commitUpdate(target.episode.id, file);
  if (target.kind === 'insert') return commitInsert(item, target.podcastId, file);
  return commitImported(item, show, file);
}

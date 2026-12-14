import { Episode } from '../../models/types';
import { usePineStore } from '../../store/usePineStore';
import { PineDatabase } from '../../engine/storage/database';
import { deleteLocalMediaFile } from '../../engine/downloads/downloadManager';
import { ArchivedEpisodeItem } from '../../engine/notes/notesService';
import { ArchiveKeyChangedError } from '../../engine/notes/archiveLink';
import { walletEpoch } from '../../engine/notes/walletEpoch';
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

/** Why the library's own download of an episode stops an Archive download of it, if it does. */
export function libraryDownloadNotice(episode: Episode | undefined): string | null {
  if (episode?.downloadStatus === 'downloaded') return 'This episode is already downloaded.';
  if (episode?.downloadStatus === 'downloading' || episode?.downloadStatus === 'queued') {
    return 'This episode is already downloading.';
  }
  return null;
}

/** The download fields an Archive restore sets, as they were before it. */
function downloadStateOf(episode: Episode) {
  return {
    downloadStatus: episode.downloadStatus,
    downloadProgress: episode.downloadProgress,
    localFileUri: episode.localFileUri,
    fileSizeBytes: episode.fileSizeBytes,
    downloadedAt: episode.downloadedAt,
    downloadedAutomatically: episode.downloadedAutomatically,
    downloadError: episode.downloadError,
  };
}

/**
 * Takes a restore back after a recovery-key change: the episode's download as it was, in the
 * database and on screen, and only the Archive's own file deleted.
 */
async function undoUpdate(prev: Episode, file: RestoredFile): Promise<never> {
  deleteLocalMediaFile(file.localFileUri);
  const before = downloadStateOf(prev);
  await PineDatabase.updateEpisodeDownloadState({ episodeId: prev.id, ...before }).catch(() => {});
  usePineStore.setState((s) => ({
    episodes: s.episodes.map((e) => (e.id === prev.id ? { ...e, ...before } : e)),
  }));
  throw new ArchiveKeyChangedError();
}

/** The episode as it is right before the restore writes: still there, and not downloaded by the library meanwhile. */
function episodeToUpdate(episodeId: string, file: RestoredFile, epoch: number): Episode {
  const prev = usePineStore.getState().episodes.find((e) => e.id === episodeId);
  const notice = libraryDownloadNotice(prev);
  if (walletEpoch.isCurrent(epoch) && prev && !notice) return prev;
  deleteLocalMediaFile(file.localFileUri);
  if (!walletEpoch.isCurrent(epoch)) throw new ArchiveKeyChangedError();
  throw new Error(notice ?? EPISODE_LEFT_MESSAGE);
}

/**
 * The library episode gets the file, then is marked unplayed from the start. Saved before
 * shown, and taken back if the recovery key changes before the last step is done.
 */
async function commitUpdate(episodeId: string, file: RestoredFile, epoch: number): Promise<void> {
  const prev = episodeToUpdate(episodeId, file, epoch);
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
  if (!walletEpoch.isCurrent(epoch)) return undoUpdate(prev, file);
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
  if (!walletEpoch.isCurrent(epoch)) return undoUpdate(prev, file);
  store.refreshAppIconBadge();
}

async function commitInsert(
  item: ArchivedEpisodeItem,
  podcastId: string,
  file: RestoredFile,
  epoch: number
): Promise<void> {
  if (!walletEpoch.isCurrent(epoch)) {
    deleteLocalMediaFile(file.localFileUri);
    throw new ArchiveKeyChangedError();
  }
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
  // Unsubscribing or switching recovery keys during the write: this episode must not remain.
  if (!walletEpoch.isCurrent(epoch)) {
    await PineDatabase.deleteEpisode(restored.id).catch(() => {});
    deleteLocalMediaFile(file.localFileUri);
    throw new ArchiveKeyChangedError();
  }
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
async function commitImported(
  item: ArchivedEpisodeItem,
  show: ArchiveShow,
  file: RestoredFile,
  epoch: number
): Promise<void> {
  if (!walletEpoch.isCurrent(epoch)) {
    deleteLocalMediaFile(file.localFileUri);
    throw new ArchiveKeyChangedError();
  }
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
  if (!walletEpoch.isCurrent(epoch)) {
    if (imported.localFileUri) deleteLocalMediaFile(imported.localFileUri);
    await PineDatabase.deleteEpisode(imported.id).catch(() => {});
    usePineStore.setState((s) => ({
      episodes: s.episodes.filter((e) => e.id !== imported.id),
    }));
    throw new ArchiveKeyChangedError();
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
  if (!walletEpoch.isCurrent(epoch)) {
    await usePineStore.getState().deleteImportedEpisode(imported.id).catch(() => {});
    throw new ArchiveKeyChangedError();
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
  file: RestoredFile,
  epoch: number
): Promise<void> {
  if (target.kind === 'update') return commitUpdate(target.episode.id, file, epoch);
  if (target.kind === 'insert') return commitInsert(item, target.podcastId, file, epoch);
  return commitImported(item, show, file, epoch);
}

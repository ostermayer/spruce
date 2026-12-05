import { useCallback, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { create } from 'zustand';
import { usePineStore } from '../../store/usePineStore';
import { confirmAction } from '../DowncastUI';
import { ArchivedEpisodeItem, usePineNotesStore } from '../../engine/notes/notesService';
import {
  ARCHIVE_LINK_UNAVAILABLE_MESSAGE,
  archiveKeyForEpisode,
  archivePlaybackEpisodeId,
  planArchivedEpisodePlayback,
} from '../../engine/notes/archivePlayback';
import {
  ArchiveDeleteScope,
  archiveDeletePrompts,
  archiveDeleteRetryDelayMs,
  bulkDeleteFailureNotice,
  runSequentially,
} from '../../engine/notes/archiveDeletion';
import { hapticNotification } from '../../engine/utils/haptics';

const DELETE_FAILED_TITLE = "Couldn't delete";
const DELETE_FAILED_MESSAGE = 'Check your connection and try again.';

/** The library episode when it is still there, else a session-only stream of the copy. */
async function startArchivedPlayback(item: ArchivedEpisodeItem): Promise<void> {
  const store = usePineStore.getState();
  const archived = usePineNotesStore.getState().archivedEpisodes;
  const plan = planArchivedEpisodePlayback(item, store.podcasts, store.episodes, archived);
  const targetId =
    plan.kind === 'library' ? plan.episodeId : archivePlaybackEpisodeId(item.episodeKey);
  if (store.playback.currentEpisodeId === targetId) {
    await store.togglePlayPause();
  } else if (plan.kind === 'library') {
    await store.playEpisode(plan.episodeId);
  } else {
    await store.playArchivedEpisode(item);
  }
}

/** Starts playback with a per-row spinner; the latest tap owns the spinner. */
export function useArchivedEpisodePlayer() {
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const latestKeyRef = useRef<string | null>(null);
  const play = useCallback(async (item: ArchivedEpisodeItem) => {
    latestKeyRef.current = item.episodeKey;
    setLoadingKey(item.episodeKey);
    try {
      await startArchivedPlayback(item);
    } catch (err) {
      Alert.alert(
        "Couldn't play episode",
        err instanceof Error && err.message ? err.message : ARCHIVE_LINK_UNAVAILABLE_MESSAGE
      );
    } finally {
      if (latestKeyRef.current === item.episodeKey) setLoadingKey(null);
    }
  }, []);
  return { loadingKey, play };
}

/**
 * Archive key of the episode playing now; hashed when the episode, the Archive or the shows
 * change, not per tick, so a refreshed Archive that lists a moved feed's copy updates the row.
 */
export function usePlayingArchiveKey(): string | null {
  const playingId = usePineStore((s) =>
    s.playback.isPlaying ? s.playback.currentEpisodeId : null
  );
  const podcasts = usePineStore((s) => s.podcasts);
  const archived = usePineNotesStore((s) => s.archivedEpisodes);
  return useMemo(() => {
    if (!playingId) return null;
    const episode = usePineStore.getState().episodes.find((e) => e.id === playingId);
    if (!episode) return null;
    const podcast = podcasts.find((p) => p.id === episode.podcastId);
    return archiveKeyForEpisode(episode, podcast, archived, podcasts);
  }, [playingId, archived, podcasts]);
}

/** Every Archive delete asks twice: what goes, then that it cannot be undone. */
export function confirmArchiveDelete(scope: ArchiveDeleteScope, onConfirm: () => void): void {
  const [first, second] = archiveDeletePrompts(scope);
  confirmAction(first, () => confirmAction(second, onConfirm));
}

export function deleteArchivedEpisode(item: ArchivedEpisodeItem, title: string): void {
  confirmArchiveDelete({ kind: 'episode', title }, () => {
    usePineNotesStore
      .getState()
      .removeArchivedEpisode(item.episodeKey)
      .catch(() => Alert.alert(DELETE_FAILED_TITLE, DELETE_FAILED_MESSAGE));
  });
}

/** Progress of the bulk delete that is running, if any. Lives outside the screen so leaving it does not lose it. */
export const useArchiveBulkDelete = create<{ progress: { done: number; total: number } | null }>(
  () => ({ progress: null })
);

/** A refresh that started before the last delete could list it again, so refresh once more after. */
async function refreshArchiveWhenIdle(): Promise<void> {
  const notes = usePineNotesStore;
  if (notes.getState().isRefreshingArchive) {
    await new Promise<void>((resolve) => {
      const unsubscribe = notes.subscribe((s) => {
        if (s.isRefreshingArchive) return;
        unsubscribe();
        resolve();
      });
    });
  }
  await notes.getState().refreshArchiveList();
}

async function deleteSequentially(items: readonly ArchivedEpisodeItem[]): Promise<void> {
  const remove = usePineNotesStore.getState().removeArchivedEpisode;
  useArchiveBulkDelete.setState({ progress: { done: 0, total: items.length } });
  try {
    const result = await runSequentially(items, (it) => remove(it.episodeKey), {
      onProgress: (done, total) => useArchiveBulkDelete.setState({ progress: { done, total } }),
      retryDelayMs: archiveDeleteRetryDelayMs,
    });
    const notice = bulkDeleteFailureNotice(result.failed.length, items.length);
    if (notice) Alert.alert(notice.title, notice.message);
    else hapticNotification();
  } finally {
    useArchiveBulkDelete.setState({ progress: null });
    refreshArchiveWhenIdle().catch(() => {});
  }
}

/** One show's archived episodes, or the whole Archive, deleted one at a time after two prompts. */
export function deleteArchivedEpisodes(
  items: readonly ArchivedEpisodeItem[],
  scope: Exclude<ArchiveDeleteScope, { kind: 'episode' }>
): void {
  if (items.length === 0) return;
  if (useArchiveBulkDelete.getState().progress) {
    Alert.alert('Delete in progress', 'Wait for the current delete to finish.');
    return;
  }
  confirmArchiveDelete(scope, () => {
    if (useArchiveBulkDelete.getState().progress) return;
    deleteSequentially(items).catch(() => {});
  });
}

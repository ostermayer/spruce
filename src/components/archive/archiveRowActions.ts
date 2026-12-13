import { useCallback, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { create } from 'zustand';
import { usePineStore } from '../../store/usePineStore';
import { confirmAction } from '../DowncastUI';
import { ArchivedEpisodeItem, usePineNotesStore } from '../../engine/notes/notesService';
import {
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
import { ARCHIVE_PAYMENT_DUE_MESSAGE, ArchivePaymentDueError } from '../../engine/notes/archiveLink';
import { confirmForWallet, walletEpoch } from '../../engine/notes/walletEpoch';
import { alertArchiveFailure } from './archiveFailureAlert';

const DELETE_FAILED_TITLE = "Couldn't delete";
const DELETE_FAILED_MESSAGE = 'Check your connection and try again.';

const PLAY_FAILED_TITLE = "Couldn't play episode";
/** Long enough for a dead stream to fail and its archived copy to be asked for. */
const PAYMENT_REFUSAL_WATCH_MS = 30_000;

/** The player stopped on this episode because its archived copy is unpaid. */
function isPaymentRefused(episodeId: string): boolean {
  const { playback } = usePineStore.getState();
  return (
    playback.currentEpisodeId === episodeId &&
    !playback.isPlaying &&
    playback.playbackError === ARCHIVE_PAYMENT_DUE_MESSAGE
  );
}

/**
 * A stream can start and only then fail (a dead publisher link): its archived copy is asked
 * for afterwards, and a refusal for payment shows only in the player. Shortly after a Play
 * from the Archive, say so here too.
 */
let stopLateRefusalWatch: (() => void) | null = null;

function alertOnLatePaymentRefusal(episodeId: string): void {
  stopLateRefusalWatch?.();
  const store = usePineStore;
  const isRefused = () => store.getState().playback.playbackError === ARCHIVE_PAYMENT_DUE_MESSAGE;
  let wasRefused = isRefused();
  const stop = () => {
    unsubscribe();
    clearTimeout(timer);
    if (stopLateRefusalWatch === stop) stopLateRefusalWatch = null;
  };
  const unsubscribe = store.subscribe((s) => {
    if (s.playback.currentEpisodeId !== episodeId) return stop();
    const refused = isRefused();
    if (refused && !wasRefused) {
      stop();
      alertArchiveFailure(PLAY_FAILED_TITLE, new ArchivePaymentDueError());
    }
    wasRefused = refused;
  });
  const timer = setTimeout(stop, PAYMENT_REFUSAL_WATCH_MS);
  stopLateRefusalWatch = stop;
}

/** The library episode when it is still there, else a session-only stream of the copy. */
async function startArchivedPlayback(item: ArchivedEpisodeItem): Promise<void> {
  const store = usePineStore.getState();
  const archived = usePineNotesStore.getState().archivedEpisodes;
  const plan = planArchivedEpisodePlayback(item, store.podcasts, store.episodes, archived);
  const targetId =
    plan.kind === 'library' ? plan.episodeId : archivePlaybackEpisodeId(item.episodeKey);
  // This row's copy, not a twin (an http and an https copy may differ in what is paid).
  if (plan.kind === 'library') store.preferArchiveCopy(plan.episodeId, item.episodeKey);
  if (store.playback.currentEpisodeId === targetId) {
    await store.togglePlayPause();
    // An unpaid dead source resolves with the credits message in the player: the row says it too.
    if (isPaymentRefused(targetId)) throw new ArchivePaymentDueError();
  } else if (plan.kind === 'library') {
    await store.playEpisode(plan.episodeId);
  } else {
    await store.playArchivedEpisode(item);
  }
  if (usePineStore.getState().playback.currentEpisodeId === targetId) alertOnLatePaymentRefusal(targetId);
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
      alertArchiveFailure(PLAY_FAILED_TITLE, err);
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

/**
 * Deletes an archived copy, and its saved progress with it, for the wallet of `epoch` (taken
 * when the first prompt opened): episode keys are the same in every Archive, so a delete
 * never reaches another key's. After a key change it does nothing and says nothing.
 */
async function removeArchived(episodeKey: string, epoch: number): Promise<void> {
  if (await usePineNotesStore.getState().removeArchivedEpisode(episodeKey, epoch)) {
    usePineStore.getState().forgetArchiveProgress(episodeKey, epoch);
  }
}

export function deleteArchivedEpisode(item: ArchivedEpisodeItem, title: string): void {
  const epoch = walletEpoch.current();
  confirmArchiveDelete({ kind: 'episode', title }, () => {
    removeArchived(item.episodeKey, epoch).catch(() =>
      Alert.alert(DELETE_FAILED_TITLE, DELETE_FAILED_MESSAGE)
    );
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

async function deleteSequentially(items: readonly ArchivedEpisodeItem[], epoch: number): Promise<void> {
  useArchiveBulkDelete.setState({ progress: { done: 0, total: items.length } });
  try {
    const result = await runSequentially(items, (it) => removeArchived(it.episodeKey, epoch), {
      onProgress: (done, total) => useArchiveBulkDelete.setState({ progress: { done, total } }),
      retryDelayMs: archiveDeleteRetryDelayMs,
      // Another key's Archive is not this delete's to touch.
      shouldStop: () => !walletEpoch.isCurrent(epoch),
    });
    if (result.stopped) return;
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
  // For the wallet the first prompt opened under: a key change between the prompts stops it quietly.
  confirmForWallet(
    walletEpoch,
    (onConfirm) => confirmArchiveDelete(scope, onConfirm),
    (epoch) => {
      if (useArchiveBulkDelete.getState().progress) return;
      deleteSequentially(items, epoch).catch(() => {});
    }
  );
}

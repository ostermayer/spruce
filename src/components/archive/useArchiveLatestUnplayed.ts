import { useCallback, useState } from 'react';
import { Alert } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Episode, Podcast } from '../../models/types';
import { usePineStore } from '../../store/usePineStore';
import {
  ArchivedEpisodeItem,
  buildCaptureInputFromStoreEpisode,
  hasUsableCredits,
  isPodcastExcludedFromNotes,
  NotesApiError,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { findArchivedCopy } from '../../engine/notes/archiveIdentity';
import { ArchiveLibrary, archiveLibrary } from '../../engine/notes/archiveLibrary';
import { archiveEachInTurn } from '../../engine/notes/bulkArchive';
import { confirmForWallet, walletEpoch } from '../../engine/notes/walletEpoch';
import { hapticNotification } from '../../engine/utils/haptics';

const MAX_BULK_ARCHIVE_EPISODES = 25;

type CaptureInput = ReturnType<typeof buildCaptureInputFromStoreEpisode>;

/**
 * The newest unplayed episode of each included show not yet archived, up to the bulk limit.
 * "Archived" is the library rows' own answer (`findArchivedCopy` with `library`, every show).
 */
function pickLatestUnplayed(
  podcasts: readonly Podcast[],
  episodes: readonly Episode[],
  archived: readonly ArchivedEpisodeItem[],
  library: ArchiveLibrary,
  excludedFeedUrls: readonly string[]
): CaptureInput[] {
  const candidates: CaptureInput[] = [];
  for (const pod of podcasts) {
    if (isPodcastExcludedFromNotes(pod.feedUrl, excludedFeedUrls)) continue;
    const latest = episodes
      .filter((e) => e.podcastId === pod.id && !e.isPlayed && /^https?:\/\//i.test(e.mediaUrl))
      .sort((a, b) => b.pubDate - a.pubDate)[0];
    if (!latest) continue;
    if (findArchivedCopy(latest, pod, archived, library)) continue;
    candidates.push(buildCaptureInputFromStoreEpisode(latest, pod));
    if (candidates.length >= MAX_BULK_ARCHIVE_EPISODES) break;
  }
  return candidates;
}

function plural(count: number): string {
  return `${count} episode${count === 1 ? '' : 's'}`;
}

/** "Archive Latest Unplayed Episodes": one at a time, stopping when credits run out. */
export function useArchiveLatestUnplayed(subscribedPodcasts: readonly Podcast[], openCredits: () => void) {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);

  const archiveAll = useCallback(
    async (candidates: CaptureInput[], epoch: number) => {
      const archiveEpisodeNow = usePineNotesStore.getState().archiveEpisodeNow;
      setBusy(true);
      // For the wallet confirmed: each request checks it before it is sent, too.
      const { done, outOfCredits, stopped } = await archiveEachInTurn(
        candidates,
        (input) => archiveEpisodeNow(input, epoch),
        {
          isCurrent: () => walletEpoch.isCurrent(epoch),
          isOutOfCredits: (err) => err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS',
          onStart: (archived) => setProgress(`Archiving ${archived + 1} of ${candidates.length}…`),
        }
      );
      setBusy(false);
      setProgress(null);
      // The recovery key changed: this run was the old key's, so it says nothing.
      if (stopped) return;
      hapticNotification(Haptics.NotificationFeedbackType.Success);
      if (outOfCredits) {
        Alert.alert(
          'Add Credits to Continue',
          done > 0 ? `Archived ${plural(done)} before credits ran out.` : 'Add credits to archive episodes.'
        );
        openCredits();
      } else {
        Alert.alert(
          'Archive Updated',
          done > 0 ? `Archived ${plural(done)}.` : "We couldn't archive those episodes right now. Please try again later."
        );
      }
    },
    [openCredits]
  );

  const start = useCallback(() => {
    if (busy) return;
    const notes = usePineNotesStore.getState();
    if (!hasUsableCredits(notes.wallet)) {
      openCredits();
      return;
    }
    const { episodes, podcasts } = usePineStore.getState();
    const candidates = pickLatestUnplayed(
      subscribedPodcasts,
      episodes,
      notes.archivedEpisodes,
      archiveLibrary(podcasts),
      notes.archivePreferences.excludedFeedUrls
    );
    if (candidates.length === 0) {
      Alert.alert('Nothing New to Archive', 'Your latest unplayed episodes are already archived, or no podcasts are turned on.');
      return;
    }
    // The run bills the wallet the prompt opened under; a key change meanwhile ends it quietly.
    confirmForWallet(
      walletEpoch,
      (onConfirm) =>
        Alert.alert(
          'Archive Latest Unplayed Episodes?',
          `This archives the newest unplayed episode from ${candidates.length} podcast${
            candidates.length === 1 ? '' : 's'
          }. Storage is billed monthly from your credits.`,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Archive', onPress: onConfirm },
          ]
        ),
      (epoch) => void archiveAll(candidates, epoch)
    );
  }, [busy, openCredits, subscribedPodcasts, archiveAll]);

  return { busy, progress, start };
}

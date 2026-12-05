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
import { captureEpisodeKey } from '../../engine/notes/archiveIdentity';
import { hapticNotification } from '../../engine/utils/haptics';

const MAX_BULK_ARCHIVE_EPISODES = 25;

type CaptureInput = ReturnType<typeof buildCaptureInputFromStoreEpisode>;

/** The newest unplayed, not yet archived episode of each included show, up to the bulk limit. */
function pickLatestUnplayed(
  podcasts: readonly Podcast[],
  episodes: readonly Episode[],
  archived: readonly ArchivedEpisodeItem[],
  excludedFeedUrls: readonly string[]
): CaptureInput[] {
  const archivedKeys = new Set(archived.map((e) => e.episodeKey));
  const candidates: CaptureInput[] = [];
  for (const pod of podcasts) {
    if (isPodcastExcludedFromNotes(pod.feedUrl, excludedFeedUrls)) continue;
    const latest = episodes
      .filter((e) => e.podcastId === pod.id && !e.isPlayed && /^https?:\/\//i.test(e.mediaUrl))
      .sort((a, b) => b.pubDate - a.pubDate)[0];
    if (!latest) continue;
    const input = buildCaptureInputFromStoreEpisode(latest, pod);
    if (archivedKeys.has(captureEpisodeKey(input))) continue;
    candidates.push(input);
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
    async (candidates: CaptureInput[]) => {
      const archiveEpisodeNow = usePineNotesStore.getState().archiveEpisodeNow;
      setBusy(true);
      let done = 0;
      let outOfCredits = false;
      for (const input of candidates) {
        setProgress(`Archiving ${done + 1} of ${candidates.length}…`);
        try {
          if (await archiveEpisodeNow(input)) done += 1;
        } catch (err) {
          if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
            outOfCredits = true;
            break;
          }
        }
      }
      setBusy(false);
      setProgress(null);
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
    const candidates = pickLatestUnplayed(
      subscribedPodcasts,
      usePineStore.getState().episodes,
      notes.archivedEpisodes,
      notes.archivePreferences.excludedFeedUrls
    );
    if (candidates.length === 0) {
      Alert.alert('Nothing New to Archive', 'Your latest unplayed episodes are already archived, or no podcasts are turned on.');
      return;
    }
    Alert.alert(
      'Archive Latest Unplayed Episodes?',
      `This archives the newest unplayed episode from ${candidates.length} podcast${
        candidates.length === 1 ? '' : 's'
      }. Storage is billed monthly from your credits.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Archive', onPress: () => void archiveAll(candidates) },
      ]
    );
  }, [busy, openCredits, subscribedPodcasts, archiveAll]);

  return { busy, progress, start };
}

/**
 * Handles `spruce://open-episode?feed=...&guid=...&t=...` from a shared clip page: plays the
 * episode at the shared time (subscribing first, after the listener agrees) and opens the
 * player. The link never opens a payment; the listener Zaps from the player. A play the
 * listener replaced while the feed loaded is dropped, and the player is not opened for it.
 */

import { Alert } from 'react-native';
import { router } from 'expo-router';
import { playLibraryEpisodeAt } from '../notes/notesService';
import {
  beginListenerTap,
  isPlayIntentCurrent,
  ListenerTap,
  usePineStore,
} from '../../store/usePineStore';
import {
  findEpisodeByGuid,
  findPodcastByFeedUrl,
  OpenEpisodeLinkParams,
  parseOpenEpisodeUrl,
  resolveLinkStartMs,
} from './openEpisodeLink';

async function findLinkedEpisode(podcastId: string, guid: string, allowRefresh: boolean) {
  const store = usePineStore.getState();
  const episode = findEpisodeByGuid(store.episodes, podcastId, guid);
  if (episode || !allowRefresh) return episode;
  await store.refreshPodcast(podcastId, true).catch(() => {});
  return findEpisodeByGuid(usePineStore.getState().episodes, podcastId, guid);
}

/** Plays the linked episode for `tap`; the tap's hold on the play slot ends once it started. */
async function playLinkedEpisode(
  podcastId: string,
  target: OpenEpisodeLinkParams,
  allowRefresh: boolean,
  tap: ListenerTap
): Promise<void> {
  const episode = await findLinkedEpisode(podcastId, target.guid, allowRefresh);
  if (!isPlayIntentCurrent(tap.intent)) return;
  if (!episode) {
    Alert.alert('Episode Not Found', 'This episode is no longer listed in the podcast feed.');
    return;
  }
  const startMs = resolveLinkStartMs(target.startSec, episode.durationMs);
  const playing = playLibraryEpisodeAt(episode.id, startMs, tap.intent);
  tap.release();
  const played = await playing;
  if (!played) return;
  router.navigate('/player');
}

async function playAsTap(
  podcastId: string,
  target: OpenEpisodeLinkParams,
  allowRefresh: boolean
): Promise<void> {
  // The link is the listener's tap: anything they start while the feed loads wins over it.
  const tap = beginListenerTap();
  try {
    await playLinkedEpisode(podcastId, target, allowRefresh, tap);
  } finally {
    tap.release();
  }
}

function alertOpenFailure(err: unknown): void {
  Alert.alert('Could Not Open Episode', err instanceof Error ? err.message : String(err));
}

function confirmSubscribeAndPlay(target: OpenEpisodeLinkParams): void {
  Alert.alert(
    'Open Shared Clip in Spruce?',
    `Subscribe to this podcast and play from the shared timestamp?\n\n${target.feedUrl}`,
    [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Subscribe & Play',
        onPress: () => {
          // The tap starts at the listener's yes, not while the question waits.
          const tap = beginListenerTap();
          usePineStore
            .getState()
            .subscribeToFeed(target.feedUrl, undefined, { skipAutoDownload: true })
            .then((podcast) => playLinkedEpisode(podcast.id, target, false, tap))
            .catch(alertOpenFailure)
            .finally(() => tap.release());
        },
      },
    ]
  );
}

export function handleOpenEpisodeLink(url: string): void {
  const target = parseOpenEpisodeUrl(url);
  if (!target) return;
  const existing = findPodcastByFeedUrl(usePineStore.getState().podcasts, target.feedUrl);
  if (!existing) {
    confirmSubscribeAndPlay(target);
    return;
  }
  playAsTap(existing.id, target, !existing.isImportedMedia).catch(alertOpenFailure);
}

import { Alert } from 'react-native';
import { beginListenerTap, holdPreviewAction, isPlayIntentCurrent, usePineStore } from '../store/usePineStore';
import type { Episode } from '../models/types';
import { savedPreviewEpisode, type PreviewContent } from '../engine/discovery/previewModel';
import { directoryIdentityOf } from '../engine/discovery/savedShowIdentities';
import type { IdentifiedDirectoryPodcast } from '../engine/discovery/showIdentity';
import { requestDownloadNow } from './downloadNow';

export async function actOnEpisode(
  action: 'play' | 'download', episode: Episode, content: PreviewContent,
  row?: IdentifiedDirectoryPodcast
) {
  const store = usePineStore.getState();
  // Interpret the button the listener saw, even if a previous tap finishes saving first.
  const cancel = !store.silentStreamCacheById[episode.id] &&
    (episode.downloadStatus === 'downloading' || episode.downloadStatus === 'queued');
  const tap = action === 'play' ? beginListenerTap() : null;
  const release = holdPreviewAction(episode.id);
  let started = false;
  try {
    const id = await store.saveHiddenEpisode(content, episode.id, row && directoryIdentityOf(row));
    if (tap && !isPlayIntentCurrent(tap.intent)) return;
    const current = usePineStore.getState();
    const saved = savedPreviewEpisode(current, content.podcast, episode);
    if (!id || saved?.id !== id) throw new Error('This episode is no longer available.');
    if (action === 'play') {
      started = true;
      const playing = id === current.playback.currentEpisodeId
        ? current.togglePlayPause({ warmVideoLookup: true })
        : current.playEpisode(id, { warmVideoLookup: true });
      tap?.release();
      await playing;
    } else if (!current.silentStreamCacheById[id] &&
        (saved.downloadStatus === 'downloading' || saved.downloadStatus === 'queued')) {
      if (cancel) current.cancelDownload(id);
    } else if (!cancel && saved.downloadStatus !== 'downloaded') {
      await requestDownloadNow(id);
    }
  } catch (err) {
    if (!started && tap && !isPlayIntentCurrent(tap.intent)) return;
    Alert.alert(action === 'play' ? 'Playback Error' : 'Download Error', err instanceof Error ? err.message : String(err));
  } finally {
    tap?.release();
    release();
    await store.sweepHiddenShows().catch(() => {});
  }
}

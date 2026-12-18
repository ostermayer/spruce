import { useEffect } from 'react';
import type { Episode } from '../models/types';
import { usePineStore } from '../store/usePineStore';

/** Opening Chapters can retry a policy refusal. Playback ticks never trigger a read. */
export function useEpisodeChapters(
  episode: Episode | undefined,
  visible: boolean,
  chaptersOpen: boolean,
  missingImage?: string
) {
  const load = usePineStore((s) => s.loadChaptersForEpisode);
  const id = episode?.id;
  useEffect(() => {
    if (visible && id) load(id).catch(() => {});
  }, [
    id, visible, chaptersOpen, missingImage, load, episode?.mediaUrl, episode?.chaptersUrl,
    episode?.localFileUri, episode?.downloadedAt, episode?.chapters.length,
  ]);
}

import { useEffect, useRef } from 'react';
import type { Episode } from '../models/types';
import { ChapterScreenState, shouldLoadChapters } from '../engine/parser/embeddedChapters';
import { usePineStore } from '../store/usePineStore';

/** Asks for chapters only on the screen events `shouldLoadChapters` names. Playback ticks never do. */
export function useEpisodeChapters(
  episode: Episode | undefined,
  visible: boolean,
  chaptersOpen: boolean,
  missingImage?: string
) {
  const load = usePineStore((s) => s.loadChaptersForEpisode);
  const last = useRef<ChapterScreenState | undefined>(undefined);
  const id = episode?.id;
  const inline = /^(psc_|note_)/.test(episode?.chapters[0]?.id ?? '');
  const source = episode
    ? [episode.mediaUrl, episode.chaptersUrl, episode.localFileUri, episode.downloadedAt].join('|')
    : undefined;
  useEffect(() => {
    const next = { id, visible, source, inline, chaptersOpen, missingImage };
    const ask = shouldLoadChapters(last.current, next);
    last.current = next;
    if (ask && id) load(id).catch(() => {});
  }, [id, visible, source, inline, chaptersOpen, missingImage, load]);
}

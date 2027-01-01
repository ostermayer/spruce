import type { Episode } from '../../models/types';
import { usePineNotesStore } from '../../engine/notes/notesService';
import { currentInlineTransport } from '../../engine/playback/inlineYoutubeTransport';
import { isPlayingDownloadDivergent, resolveAlignedContentHash } from '../../engine/playback/smartSkip';
import { getMeasuredDurationMs, usePineStore } from '../../store/usePineStore';

type PineState = ReturnType<typeof usePineStore.getState>;
type NotesState = ReturnType<typeof usePineNotesStore.getState>;

/** A slow stream reports its length late. After this the player opens, as it always did. */
const LENGTH_WAIT_LIMIT_MS = 4000;

export const isCurrentEpisode = (state: PineState, episodeId: string | undefined): boolean =>
  episodeId !== undefined && state.playback.currentEpisodeId === episodeId;

/**
 * The length the player measured for this episode's own audio, in ms; 0 while unknown. Also 0
 * for its alternate video and for a YouTube video playing inline: those are other cuts.
 */
export function playingLengthMs(state: PineState, episodeId: string | undefined): number {
  if (episodeId === undefined || !isCurrentEpisode(state, episodeId)) return 0;
  if (state.playback.usingAlternateMedia || currentInlineTransport()) return 0;
  return getMeasuredDurationMs(episodeId);
}

/**
 * Smart Skip's own verdict on the download (`resolveDownloadDaiState`). The store does not tell
 * the screens whether the file or a stream plays, so a stream counts as the download: that can
 * only refuse to follow, never follow wrongly.
 */
export function isOtherCut(notes: NotesState, episodeKey: string, episode: Episode): boolean {
  return isPlayingDownloadDivergent({
    episodeKey,
    contentHash: resolveAlignedContentHash({
      noted: notes.episodeContentHashById[episode.id],
      downloadedAt: episode.downloadedAt,
      playingLocalFile: true,
    }),
    playingLocalFile: true,
    divergentFiles: notes.divergentFiles,
    alignedAdSegmentsByFile: notes.alignedAdSegmentsByFile,
    alignedVersionByFile: notes.alignedVersionByFile,
    alignmentsLoaded: notes.daiAlignmentsLoaded,
  });
}

/**
 * Waits until the player has measured the episode that just started: its length in ms, 0 when
 * the limit passed first, or null when the wait was aborted or another episode took over.
 */
export function waitForPlayingLength(episodeId: string, signal: AbortSignal): Promise<number | null> {
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (lengthMs: number | null) => {
      unsubscribe?.();
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(lengthMs);
    };
    const onAbort = () => finish(null);
    const settled = (state: PineState): boolean => {
      const lengthMs = playingLengthMs(state, episodeId);
      const current = isCurrentEpisode(state, episodeId);
      if (current && lengthMs === 0) return false;
      finish(current ? lengthMs : null);
      return true;
    };
    if (signal.aborted) return finish(null);
    if (settled(usePineStore.getState())) return;
    signal.addEventListener('abort', onAbort);
    timer = setTimeout(() => finish(0), LENGTH_WAIT_LIMIT_MS);
    unsubscribe = usePineStore.subscribe(settled);
  });
}

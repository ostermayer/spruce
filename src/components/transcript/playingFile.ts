import type { Episode } from '../../models/types';
import { usePineNotesStore } from '../../engine/notes/notesService';
import type { PlayingFileFacts } from '../../engine/playback/transcriptFollow';
import { currentInlineTransport } from '../../engine/playback/inlineYoutubeTransport';
import { alignedFileKey, isPlayingDownloadDivergent } from '../../engine/playback/smartSkip';
import { localFileExists } from '../../engine/downloads/downloadManager';
import {
  getMeasuredDurationMs,
  getPlaybackGeneration,
  isPlayingDownloadedFile,
  isPlayLoading,
  usePineStore,
} from '../../store/usePineStore';
import { downloadHashOf } from './downloadHash';

type PineState = ReturnType<typeof usePineStore.getState>;
type NotesState = ReturnType<typeof usePineNotesStore.getState>;

/** A slow stream reports its length late. After this the player opens, as it always did. */
const LENGTH_WAIT_LIMIT_MS = 4000;

export const isCurrentEpisode = (state: PineState, episodeId: string | undefined): boolean =>
  episodeId !== undefined && state.playback.currentEpisodeId === episodeId;

/** The episode plays as its alternate video, or as a YouTube video inline: those are other cuts. */
const playsOtherMedia = (state: PineState): boolean =>
  state.playback.usingAlternateMedia || Boolean(currentInlineTransport());

/**
 * The length the player measured for this episode's own audio, in ms; 0 while unknown, and
 * always 0 for other media.
 */
export function playingLengthMs(state: PineState, episodeId: string | undefined): number {
  if (episodeId === undefined || !isCurrentEpisode(state, episodeId)) return 0;
  if (playsOtherMedia(state)) return 0;
  return getMeasuredDurationMs(episodeId);
}

/**
 * Smart Skip's own verdict on the download (`resolveDownloadDaiState`). A stream has none: the
 * alignments of its episode belong to downloads, often deleted ones, so its length decides.
 */
export function isOtherCut(
  notes: NotesState,
  episodeKey: string,
  episode: Episode,
  playingLocalFile: boolean
): boolean {
  return isPlayingDownloadDivergent({
    episodeKey,
    contentHash: downloadHashOf(notes, episode),
    playingLocalFile,
    divergentFiles: notes.divergentFiles,
    alignedAdSegmentsByFile: notes.alignedAdSegmentsByFile,
    alignedVersionByFile: notes.alignedVersionByFile,
    alignmentsLoaded: notes.daiAlignmentsLoaded,
  });
}

/** This episode's own downloaded file plays: no stream, alternate video or inline YouTube. */
export const playsDownload = (state: PineState, episodeId: string | undefined): boolean =>
  episodeId !== undefined && playingLengthMs(state, episodeId) > 0 && isPlayingDownloadedFile(episodeId);

/** A play of this episode would load its downloaded file: the player has not measured it yet. */
export function wouldLoadDownload(state: PineState, episode: Episode): boolean {
  const isCurrent = isCurrentEpisode(state, episode.id);
  if (isCurrent && (playsOtherMedia(state) || playingLengthMs(state, episode.id) > 0)) return false;
  return episode.downloadStatus === 'downloaded' && localFileExists(episode.localFileUri);
}

/** The downloaded file plays, or is what a play loads while the player has measured nothing yet. */
export const usesDownload = (state: PineState, episode: Episode): boolean =>
  (isCurrentEpisode(state, episode.id) && isPlayingDownloadedFile(episode.id)) || wouldLoadDownload(state, episode);

/** The show runs the alignment found in the download, by the content hash Smart Skip uses too. */
export function alignedRunsOf(notes: NotesState, episodeKey: string, episode: Episode): PlayingFileFacts['alignedRuns'] {
  const contentHash = episode.downloadStatus === 'downloaded' ? downloadHashOf(notes, episode) : undefined;
  return contentHash ? notes.alignedShowRunsByFile[alignedFileKey(episodeKey, contentHash)] : undefined;
}

/**
 * The load that just ended no longer counts: another play was asked for, or a dropped or failed
 * one took the player. A play that landed has left the pending slot, so what loads is a newer one.
 */
const isLoadReplaced = (): boolean => isPlayLoading() || getPlaybackGeneration() === 0;

/**
 * Waits until the player has measured the episode that just started: its length in ms, 0 when
 * the limit passed first or other media plays (that never gets a length here), or null when the
 * wait was aborted or something else took the player.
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
      const current = isCurrentEpisode(state, episodeId) && !isLoadReplaced();
      if (current && lengthMs === 0 && !playsOtherMedia(state)) return false;
      finish(current ? lengthMs : null);
      return true;
    };
    if (signal.aborted) return finish(null);
    if (settled(usePineStore.getState())) return;
    signal.addEventListener('abort', onAbort);
    timer = setTimeout(() => finish(isLoadReplaced() ? null : 0), LENGTH_WAIT_LIMIT_MS);
    unsubscribe = usePineStore.subscribe(settled);
  });
}

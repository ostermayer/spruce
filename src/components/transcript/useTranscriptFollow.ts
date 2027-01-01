import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import { useIsFocused } from 'expo-router';
import type { Episode, Podcast } from '../../models/types';
import { noteKeyForEpisode } from '../../engine/notes/archivePlayback';
import { usePineNotesStore } from '../../engine/notes/notesService';
import {
  activeRow,
  toPlayingSec,
  type PlayingFileFacts,
  type TranscriptClock,
  transcriptLines,
} from '../../engine/playback/transcriptFollow';
import { followView, initialFollowState, reduceFollow } from '../../engine/playback/transcriptFollowState';
import { usePineStore } from '../../store/usePineStore';
import { useAppActive } from '../DowncastUI';
import { useFocusGatedNotesStore, useFocusGatedStore } from '../focusGatedStore';
import { findDownloadHash, needsDownloadHash } from './downloadHash';
import {
  alignedRunsOf,
  isCurrentEpisode,
  isOtherCut,
  playingLengthMs,
  playsDownload,
  usesDownload,
  waitForPlayingLength,
  wouldLoadDownload,
} from './playingFile';
import { useMotionPreferences } from './useMotionPreferences';
import { type ScrollViewRef, useTranscriptScroll } from './useTranscriptScroll';

export interface TranscriptFollowOptions {
  /** The library's episode of this transcript; undefined when it has none. */
  episode: Episode | undefined;
  podcast: Podcast | undefined;
  /** The Transcript tab is open. */
  isOpen: boolean;
  /** Each line's start, in the order the list shows them without a search. */
  startsSec: readonly number[];
  /** Whether the transcript fits a playing file (memoize it). */
  clockFor: (file: PlayingFileFacts) => TranscriptClock | null;
  /** The length of the file the transcript fits; null when no file can ever fit. */
  fittingLengthSec: number | null;
  searching: boolean;
  /** The second a link or bookmark jump points at. */
  targetSec: number | null;
  scrollRef: ScrollViewRef;
  /** Following took over from a jump target. */
  onFollow?: () => void;
}

const toFacts = (
  lengthMs: number,
  otherCut: boolean,
  alignedRuns: PlayingFileFacts['alignedRuns']
): PlayingFileFacts => ({
  playingSec: lengthMs > 0 ? lengthMs / 1000 : undefined,
  otherCut,
  alignedRuns,
});

/** Keeps a transcript on the line that plays. Re-renders on a new line, never on a tick. */
export function useTranscriptFollow(options: TranscriptFollowOptions) {
  const { episode, podcast, isOpen, startsSec, clockFor, searching, targetSec, scrollRef } = options;
  const isFocused = useIsFocused();
  const appActive = useAppActive();
  const { screenReader, reduceMotion } = useMotionPreferences();
  const live = isOpen && isFocused && appActive;
  const episodeId = episode?.id;

  const episodeKey = useMemo(
    () => (episode ? noteKeyForEpisode(episode, podcast) : null),
    [episode, podcast]
  );
  const lines = useMemo(() => transcriptLines(startsSec), [startsSec]);
  const isCurrent = useFocusGatedStore(live, (s) => isCurrentEpisode(s, episodeId));
  const lengthMs = useFocusGatedStore(live, (s) => playingLengthMs(s, episodeId));
  // False until the file is measured, and there is no clock before that either.
  const isDownload = useFocusGatedStore(live, (s) => playsDownload(s, episodeId));
  const otherCut = useFocusGatedNotesStore(live, (s) =>
    episode && episodeKey !== null ? isOtherCut(s, episodeKey, episode, isDownload) : true
  );
  const alignedRuns = useFocusGatedNotesStore(live, (s) =>
    isDownload && episode && episodeKey !== null ? alignedRunsOf(s, episodeKey, episode) : undefined
  );
  const clock = useMemo(
    () => clockFor(toFacts(lengthMs, otherCut, alignedRuns)),
    [clockFor, lengthMs, otherCut, alignedRuns]
  );
  const activeIndex = useFocusGatedStore(live, (s) =>
    clock && isCurrentEpisode(s, episodeId) ? activeRow(lines, clock, s.playback.positionMs / 1000) : -1
  );

  const inputs = { episodeId: episodeId ?? null, isCurrent, isOpen, targetSec };
  const [stored, dispatch] = useReducer(reduceFollow, inputs, initialFollowState);
  // In the same render, so no frame shows the last episode's state.
  const state = reduceFollow(stored, { type: 'inputs', inputs });
  if (state !== stored) dispatch({ type: 'inputs', inputs });
  const { autoScroll, showBackToNow } = followView(state, { activeIndex, searching, screenReader });
  const scroll = useTranscriptScroll(scrollRef, activeIndex, autoScroll, reduceMotion);

  const { onFollow } = options;
  const follow = useCallback(() => {
    dispatch({ type: 'follow' });
    onFollow?.();
  }, [onFollow]);
  const { scrollToRow } = scroll;
  const backToNow = useCallback(() => {
    follow();
    // Following never scrolls for a screen reader, so the tap itself does.
    if (screenReader) scrollToRow(activeIndex);
  }, [follow, screenReader, scrollToRow, activeIndex]);

  const needsHash = useFocusGatedNotesStore(live, (s) =>
    episode && episodeKey !== null ? needsDownloadHash(s, episodeKey, episode) : false
  );
  useEffect(() => {
    if (live && needsHash && episode) void findDownloadHash(episode);
    // Once for each file; the episode object changes with its saved position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, needsHash, episodeId, episode?.localFileUri, episode?.downloadedAt]);

  // Read when a play is asked for or has started. It also keeps the callbacks (and so every row)
  // the same while the episode's saved position changes.
  const latestRef = useRef<LatestOptions>({ ...options, episodeKey, isFocused, follow });
  useLayoutEffect(() => {
    latestRef.current = { ...options, episodeKey, isFocused, follow };
  });
  const afterPlay = useFollowAfterPlay(latestRef, isFocused);
  const playingSecOf = useCallback(
    (startSec: number) => (isOpen && clock ? toPlayingSec(clock, startSec) : null),
    [isOpen, clock]
  );
  return {
    /** The row that plays now, or -1. */
    activeIndex: isOpen ? activeIndex : -1,
    showBackToNow,
    backToNow,
    afterPlay,
    /** Where a line starts in the playing file; null while the transcript cannot be followed. */
    playingSecOf,
    /** Where a play from a line starts, also in a download that is not loaded yet. */
    startSecOf: useCallback(
      (startSec: number) => playingSecOf(startSec) ?? unloadedSecOf(latestRef.current, startSec) ?? startSec,
      [playingSecOf]
    ),
    onRowLayout: scroll.onRowLayout,
    onListLayout: scroll.onListLayout,
    /** For the ScrollView. React Native reports only the listener's own scrolls to these two. */
    scrollProps: useScrollProps(scroll.onViewLayout, dispatch),
  };
}

function useScrollProps(
  onLayout: ReturnType<typeof useTranscriptScroll>['onViewLayout'],
  dispatch: (event: { type: 'drag' }) => void
) {
  return useMemo(() => {
    const onHandScroll = () => dispatch({ type: 'drag' });
    return { onLayout, onScrollBeginDrag: onHandScroll, onScrollToTop: onHandScroll };
  }, [onLayout, dispatch]);
}

interface LatestOptions extends TranscriptFollowOptions {
  episodeKey: string | null;
  isFocused: boolean;
  follow: () => void;
}

/** Whether the transcript fits this episode's file if the file is `lengthMs` long. */
function fitsLength({ episode, episodeKey, clockFor }: LatestOptions, lengthMs: number): boolean {
  if (!episode || episodeKey === null) return false;
  const notes = usePineNotesStore.getState();
  const state = usePineStore.getState();
  const alignedRuns = playsDownload(state, episode.id) ? alignedRunsOf(notes, episodeKey, episode) : undefined;
  const otherCut = isOtherCut(notes, episodeKey, episode, usesDownload(state, episode));
  return clockFor(toFacts(lengthMs, otherCut, alignedRuns)) !== null;
}

/**
 * Where a line starts in the download that a play would load, by its alignment. Null without one:
 * the line's own time is then the best there is.
 */
function unloadedSecOf(options: LatestOptions, startSec: number): number | null {
  const { episode, episodeKey, clockFor, fittingLengthSec } = options;
  if (!episode || episodeKey === null || fittingLengthSec === null) return null;
  if (!wouldLoadDownload(usePineStore.getState(), episode)) return null;
  const notes = usePineNotesStore.getState();
  const facts = toFacts(
    // Not measured yet. The transcript's own length lets the alignment alone decide.
    fittingLengthSec * 1000,
    isOtherCut(notes, episodeKey, episode, true),
    alignedRunsOf(notes, episodeKey, episode)
  );
  const clock = clockFor(facts);
  return clock && toPlayingSec(clock, startSec);
}

/** The started episode, when its transcript is open and could fit; else undefined. */
function followableEpisodeId(options: LatestOptions): string | undefined {
  const { episode, isOpen, fittingLengthSec } = options;
  if (!isOpen || !episode || fittingLengthSec === null) return undefined;
  if (!isCurrentEpisode(usePineStore.getState(), episode.id)) return undefined;
  return fitsLength(options, fittingLengthSec * 1000) ? episode.id : undefined;
}

/**
 * What happens once Play or a tapped line has started this episode: stay and follow when the
 * transcript fits the file, else `openPlayer`, as on every other tab. Whether it fits shows only
 * once the player has measured the file, so a transcript that could fit waits for that.
 */
function useFollowAfterPlay(latestRef: RefObject<LatestOptions>, isFocused: boolean) {
  const waitRef = useRef<AbortController | null>(null);
  useEffect(() => () => waitRef.current?.abort(), [isFocused]);

  return useCallback(async (openPlayer: () => void): Promise<void> => {
    const episodeId = followableEpisodeId(latestRef.current);
    if (episodeId === undefined) return openPlayer();
    // The listener already left this screen: nothing may open over the next one.
    if (!latestRef.current.isFocused) return;
    waitRef.current?.abort();
    const wait = new AbortController();
    waitRef.current = wait;
    const lengthMs = await waitForPlayingLength(episodeId, wait.signal);
    // Another tab was opened meanwhile: nothing may cover it.
    if (lengthMs === null || !latestRef.current.isOpen || !latestRef.current.isFocused) return;
    if (fitsLength(latestRef.current, lengthMs)) latestRef.current.follow();
    else openPlayer();
  }, [latestRef]);
}

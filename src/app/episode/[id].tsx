import { showRoute } from '../../engine/discovery/previewModel';
import React, { ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Linking,
  ScrollView,
  Share,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text, TextInput } from '../../components/ScaledText';
import {
  TextArea,
  useAreaContentAppFactor,
  useChromeAppFactor,
} from '../../theme/textSizeContext';
import { router, useFocusEffect, useIsFocused, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { getPlayIntentMark, usePineStore } from '../../store/usePineStore';
import { useEpisodeChapters } from '../../components/useEpisodeChapters';
import {
  confirmNotesCaptureCost,
  resumeCaptureAfterTopup,
} from '../../components/confirmNotesCapture';
import {
  getBacklogIndex,
  isBacklogEpisode,
  nextPlayedForToggle,
} from '../../engine/library/backlog';
import { PineTheme, usePineTheme } from '../../theme/theme';
import { Chapter, Episode, EpisodeBookmark, TranscriptCue } from '../../models/types';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { BoostZapModal } from '../../components/BoostZapModal';
import { NotesCreditsModal } from '../../components/NotesPaywallModal';
import {
  confirmAction,
  findEpisodeById,
  findPodcastById,
  SegmentedBar,
  useAppActive,
} from '../../components/DowncastUI';
import { ShowNotesView } from '../../components/ShowNotesView';
import {
  activeShowNoteTimestampIndex,
  parseShowNotes,
  showNoteTimestamps,
} from '../../engine/utils/showNotesDocument';
import { fetchTranscriptCues } from '../../engine/parser/feedParser';
import {
  findActiveChapterIndex,
  sortChaptersByStart,
} from '../../engine/playback/chapterNavigation';
import { resolveEffectiveValueBlock } from '../../engine/v4v/value4value';
import {
  buildCaptureInputFromStoreEpisode,
  EpisodeCaptureInput,
  NotesApiError,
  playLibraryEpisodeAt,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { noteKeyForEpisode } from '../../engine/notes/archivePlayback';
import { ARCHIVED_COPY_CAPTURE_NOTICE, isArchiveCopyCapture } from '../../engine/notes/noteCapture';
import {
  formatDurationCompact,
  formatFileSize,
  formatRelativeDate,
  formatTimeMs,
  safeDecodeParam,
} from '../../engine/utils/formatters';
import {
  resolveEpisodeArtwork,
  resolvePodcastArtwork,
} from '../../engine/utils/artwork';
import { deleteBookmarkConfirmation } from '../../engine/utils/confirmationCopy';
import { isUntimedTranscript } from '../../engine/utils/playbackDisplay';
import { appendShareUrl, shareableEpisodeUrl } from '../../engine/utils/shareUrls';
import { useReadableContentStyle } from '../../components/safeLayout';
import {
  type PlayingFileFacts,
  publisherTranscriptClock,
  publisherTranscriptEndSec,
} from '../../engine/playback/transcriptFollow';
import { BackToNowButton } from '../../components/transcript/BackToNowButton';
import { EpisodeTranscriptList } from '../../components/transcript/EpisodeTranscriptList';
import { playLanded } from '../../components/transcript/landedPlay';
import { useTranscriptFollow } from '../../components/transcript/useTranscriptFollow';

type DetailSection = 'notes' | 'chapters' | 'transcript' | 'bookmarks';
const NO_CUES: TranscriptCue[] = [];
const openPlayer = () => router.push('/player');
const stayHere = () => {};
/** With Text Size raising chapters, a chapter title keeps at least this share of its row. */
const CHAPTER_TITLE_MIN_SHARE = '50%';
/** The chapter number's column at 100%. */
const CHAPTER_NUMBER_WIDTH = 22;

const EpisodeShowNotesSection = React.memo(function EpisodeShowNotesSection({
  episode,
  isCurrent,
  theme,
  onJumpToTimestamp,
}: {
  episode: Episode;
  isCurrent: boolean;
  theme: PineTheme;
  onJumpToTimestamp: (ms: number) => void;
}) {
  const notes = useMemo(
    () => parseShowNotes(episode.descriptionHtml, episode.description ?? '', episode.durationMs),
    [episode.descriptionHtml, episode.description, episode.durationMs]
  );
  const timestamps = useMemo(() => showNoteTimestamps(notes), [notes]);
  const activeTimestampIndex = usePineStore((s) => {
    if (!isCurrent || timestamps.length === 0) return -1;
    return activeShowNoteTimestampIndex(timestamps, s.playback.positionMs);
  });

  const textStyle = useMemo(
    () => [styles.notesText, { color: theme.colors.text }],
    [theme.colors.text]
  );
  const linkStyle = useMemo(
    () => ({ color: theme.colors.accent, textDecorationLine: 'underline' as const }),
    [theme.colors.accent]
  );
  const timestampStyle = useMemo(
    () => ({ color: theme.colors.accent, fontWeight: '700' as const }),
    [theme.colors.accent]
  );
  const activeTimestampStyle = useMemo(
    () => ({
      backgroundColor: theme.colors.surfaceHighlight,
      color: theme.colors.text,
      fontWeight: '700' as const,
    }),
    [theme.colors.surfaceHighlight, theme.colors.text]
  );

  const handleOpenUrl = useCallback((url: string) => {
    Linking.openURL(url).catch(() => {});
  }, []);

  const handleTimestampPress = useCallback(
    (ms: number) => {
      onJumpToTimestamp(ms);
    },
    [onJumpToTimestamp]
  );

  return (
    <View style={styles.bodyPad}>
      {notes.blocks.length === 0 ? (
        <Text style={{ color: theme.colors.textSecondary }}>
          No show notes available for this episode.
        </Text>
      ) : (
        <TextArea area="notes">
          <ShowNotesView
            notes={notes}
            activeTimestampIndex={activeTimestampIndex}
            textStyle={textStyle}
            linkStyle={linkStyle}
            timestampStyle={timestampStyle}
            activeTimestampStyle={activeTimestampStyle}
            onOpenUrl={handleOpenUrl}
            onTimestampPress={handleTimestampPress}
          />
        </TextArea>
      )}
    </View>
  );
});

const EpisodeChaptersSection = React.memo(function EpisodeChaptersSection({
  sortedChapters,
  episodePositionMs,
  isCurrent,
  isPlaying,
  theme,
  onJumpToTimestamp,
  detailScrollRef,
  chaptersContainerYRef,
  userDraggingScrollRef,
  scrollPausedUntilRef,
}: {
  sortedChapters: Chapter[];
  episodePositionMs: number;
  isCurrent: boolean;
  isPlaying: boolean;
  theme: PineTheme;
  onJumpToTimestamp: (ms: number) => void;
  detailScrollRef: React.RefObject<ComponentRef<typeof ScrollView> | null>;
  chaptersContainerYRef: React.MutableRefObject<number>;
  userDraggingScrollRef: React.MutableRefObject<boolean>;
  scrollPausedUntilRef: React.MutableRefObject<number>;
}) {
  const chapterRowOffsetsRef = useRef<Record<number, number>>({});
  // Only when Text Size raises chapters does the title keep half the row; at 100% the row is
  // laid out exactly as before Text Size.
  const titleMinWidth = useAreaContentAppFactor('chapters') > 1 ? CHAPTER_TITLE_MIN_SHARE : undefined;
  // The number is chrome: its column grows by Text Size's part of it only, so at 100% it is
  // main's fixed column at every phone size.
  const numberWidth = Math.round(CHAPTER_NUMBER_WIDTH * useChromeAppFactor('chapters'));

  const activeChapterIdx = usePineStore((s) => {
    if (sortedChapters.length === 0) return -1;
    const posMs = isCurrent ? s.playback.positionMs : episodePositionMs;
    return isCurrent || posMs > 0
      ? findActiveChapterIndex(sortedChapters, posMs)
      : -1;
  });

  useEffect(() => {
    scrollPausedUntilRef.current = 0;
  }, [scrollPausedUntilRef]);

  useEffect(() => {
    if (activeChapterIdx < 0) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const attempt = () => {
      if (cancelled) return;
      if (userDraggingScrollRef.current) {
        timer = setTimeout(attempt, 400);
        return;
      }
      const waitMs = scrollPausedUntilRef.current - Date.now();
      if (waitMs > 0) {
        timer = setTimeout(attempt, waitMs + 50);
        return;
      }
      const rowY = chapterRowOffsetsRef.current[activeChapterIdx];
      if (typeof rowY === 'number') {
        const targetY = Math.max(0, chaptersContainerYRef.current + rowY - 120);
        detailScrollRef.current?.scrollTo({ y: targetY, animated: true });
      }
    };
    timer = setTimeout(attempt, 90);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    activeChapterIdx,
    detailScrollRef,
    chaptersContainerYRef,
    userDraggingScrollRef,
    scrollPausedUntilRef,
  ]);

  return (
    <View
      onLayout={(e) => {
        chaptersContainerYRef.current = e.nativeEvent.layout.y;
      }}
    >
      {sortedChapters.length === 0 ? (
        <View style={styles.emptyTab}>
          <Ionicons name="list-outline" size={28} color={theme.colors.textTertiary} />
          <Text style={{ color: theme.colors.textSecondary, marginTop: 8 }}>
            No embedded or timestamped chapters found for this episode.
          </Text>
        </View>
      ) : (
        <TextArea area="chapters">
          {sortedChapters.map((ch, idx) => {
            const isActive = idx === activeChapterIdx;
            return (
              <TouchableOpacity
                key={`${ch.id}_${idx}`}
                onLayout={(e) => {
                  chapterRowOffsetsRef.current[idx] = e.nativeEvent.layout.y;
                }}
                onPress={() => onJumpToTimestamp(ch.startMs)}
                style={[
                  styles.chapterRow,
                  {
                    borderBottomColor: theme.colors.separator,
                    backgroundColor: isActive
                      ? theme.colors.surfaceHighlight
                      : 'transparent',
                    borderLeftWidth: 3,
                    borderLeftColor: isActive ? theme.colors.accent : 'transparent',
                    paddingLeft: 13,
                  },
                ]}
                accessibilityRole="button"
                accessibilityState={{ selected: isActive }}
              >
                <View style={{ width: numberWidth, alignItems: 'center', justifyContent: 'center' }}>
                  {isActive ? (
                    <Ionicons
                      name={isCurrent && isPlaying ? 'volume-high' : 'play'}
                      size={15}
                      color={theme.colors.accent}
                    />
                  ) : (
                    <Text
                      chrome
                      style={[
                        styles.chapterNum,
                        {
                          width: numberWidth,
                          color: theme.colors.textTertiary,
                          fontVariant: ['tabular-nums'],
                        },
                      ]}
                    >
                      {idx + 1}
                    </Text>
                  )}
                </View>
                <View style={{ flex: 1, minWidth: titleMinWidth }}>
                  <Text
                    style={[
                      styles.chapterTitle,
                      {
                        color: theme.colors.text,
                        fontWeight: isActive ? '700' : '500',
                      },
                    ]}
                  >
                    {ch.title}
                  </Text>
                  {ch.href ? (
                    <TouchableOpacity
                      onPress={(e) => {
                        e.stopPropagation();
                        Linking.openURL(ch.href!).catch(() => {});
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          color: theme.colors.accent,
                          fontSize: 12,
                          marginTop: 2,
                          textDecorationLine: 'underline',
                        }}
                      >
                        {ch.href}
                      </Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
                <Text
                  chrome
                  style={[
                    styles.chapterTime,
                    {
                      color: isActive
                        ? theme.colors.accent
                        : theme.colors.textSecondary,
                    },
                  ]}
                >
                  {formatTimeMs(ch.startMs)}
                </Text>
              </TouchableOpacity>
            );
          })}
        </TextArea>
      )}
    </View>
  );
});

const EpisodeBookmarkComposer = React.memo(function EpisodeBookmarkComposer({
  episodeId,
  episodePositionMs,
  isCurrent,
  theme,
}: {
  episodeId: string;
  episodePositionMs: number;
  isCurrent: boolean;
  theme: PineTheme;
}) {
  const [bookmarkNote, setBookmarkNote] = useState('');
  const placeholderSec = usePineStore((s) =>
    isCurrent
      ? Math.floor(Math.max(0, s.playback.positionMs) / 1000)
      : Math.floor(Math.max(0, episodePositionMs) / 1000)
  );

  const handleAddBookmark = useCallback(async () => {
    const state = usePineStore.getState();
    const posMs =
      isCurrent && state.playback.currentEpisodeId === episodeId
        ? state.playback.positionMs
        : episodePositionMs;
    await state.addBookmark(
      episodeId,
      posMs,
      bookmarkNote || `Bookmark at ${formatTimeMs(posMs)}`
    );
    setBookmarkNote('');
  }, [bookmarkNote, episodeId, episodePositionMs, isCurrent]);

  return (
    <View style={styles.bookmarkComposer}>
      <TextInput
        value={bookmarkNote}
        onChangeText={setBookmarkNote}
        placeholder={`Add note at ${formatTimeMs(placeholderSec * 1000)}…`}
        placeholderTextColor={theme.colors.textTertiary}
        style={[
          styles.bookmarkInput,
          {
            color: theme.colors.text,
            backgroundColor: theme.colors.surfaceElevated,
            borderColor: theme.colors.border,
          },
        ]}
      />
      <TouchableOpacity
        onPress={handleAddBookmark}
        style={[styles.bookmarkAddBtn, { backgroundColor: theme.colors.accent }]}
      >
        <Text chrome style={{ color: theme.colors.accentText, fontWeight: '700' }}>
          Save
        </Text>
      </TouchableOpacity>
    </View>
  );
});

export default function EpisodeDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const episodeId = safeDecodeParam(id);
  const isFocused = useIsFocused();
  const appActive = useAppActive();

  const episode = usePineStore((s) => findEpisodeById(s.episodes, episodeId));
  const isSilentStreamCache = usePineStore((s) =>
    Boolean(s.silentStreamCacheById[episodeId])
  );
  const podcast = usePineStore((s) => {
    const ep = findEpisodeById(s.episodes, episodeId);
    return ep ? findPodcastById(s.podcasts, ep.podcastId) : undefined;
  });
  const currentEpisodeId = usePineStore((s) => s.playback.currentEpisodeId);
  const isPlaying = usePineStore((s) => s.playback.isPlaying);
  // A backlog episode (older than the subscription) is added to Unplayed by the toggle.
  const marksPlayed = usePineStore((s) => {
    const ep = findEpisodeById(s.episodes, episodeId);
    return ep
      ? nextPlayedForToggle(
          ep,
          isBacklogEpisode(ep, getBacklogIndex(s.podcasts, s.episodes))
        )
      : false;
  });

  const playEpisode = usePineStore((s) => s.playEpisode);
  const togglePlayPause = usePineStore((s) => s.togglePlayPause);
  const seekToMs = usePineStore((s) => s.seekToMs);
  const downloadEpisode = usePineStore((s) => s.downloadEpisode);
  const deleteDownload = usePineStore((s) => s.deleteDownload);
  const deleteImportedEpisode = usePineStore((s) => s.deleteImportedEpisode);
  const cancelDownload = usePineStore((s) => s.cancelDownload);
  const toggleEpisodePlayed = usePineStore((s) => s.toggleEpisodePlayed);
  const toggleEpisodeStarred = usePineStore((s) => s.toggleEpisodeStarred);
  const deleteBookmark = usePineStore((s) => s.deleteBookmark);

  const theme = usePineTheme();
  const readableContent = useReadableContentStyle();

  const [section, setSection] = useState<DetailSection>('notes');
  const [transcriptCues, setTranscriptCues] = useState<TranscriptCue[] | null>(null);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [zapModalVisible, setZapModalVisible] = useState(false);
  const [notesCreditsVisible, setNotesCreditsVisible] = useState(false);
  const [capturingNote, setCapturingNote] = useState(false);
  // The capture that opened the credits sheet; the top-up finishes exactly that one.
  const pendingCaptureRef = useRef<EpisodeCaptureInput | null>(null);
  const detailScrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const chaptersContainerYRef = useRef(0);
  const userDraggingScrollRef = useRef(false);
  const scrollPausedUntilRef = useRef(0);

  const captureEpisodeNow = usePineNotesStore((s) => s.captureEpisodeNow);

  // Note capture awaits the server; pushing after the user left would stack a stray screen.
  const isScreenFocusedRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      isScreenFocusedRef.current = true;
      return () => {
        isScreenFocusedRef.current = false;
      };
    }, [])
  );

  const effectiveValueBlock = useMemo(
    () => resolveEffectiveValueBlock(episode?.valueBlock, podcast?.valueBlock),
    [episode?.valueBlock, podcast?.valueBlock]
  );

  // The key Notes use; an Archive copy keeps its original note's key.
  const episodeNoteKey = useMemo(
    () => (episode ? noteKeyForEpisode(episode, podcast) : null),
    [episode, podcast]
  );

  const existingEpisodeNote = usePineNotesStore((s) =>
    episodeNoteKey
      ? (s.notesByKey[episodeNoteKey] ?? s.notes.find((n) => n.episodeKey === episodeNoteKey))
      : undefined
  );

  const handleOpenOrCaptureNote = async () => {
    if (!episode || capturingNote) return;
    if (
      existingEpisodeNote &&
      existingEpisodeNote.status !== 'pending_backfill' &&
      existingEpisodeNote.status !== 'failed'
    ) {
      router.push(`/note/${encodeURIComponent(existingEpisodeNote.episodeKey)}`);
      return;
    }
    const captureInput = buildCaptureInputFromStoreEpisode(episode, podcast);
    // Said before the cost question: Notes need audio its feed still lists.
    if (isArchiveCopyCapture(captureInput)) {
      Alert.alert(ARCHIVED_COPY_CAPTURE_NOTICE.title, ARCHIVED_COPY_CAPTURE_NOTICE.message);
      return;
    }
    if (!(await confirmNotesCaptureCost(captureInput))) return;
    await runNoteCapture(captureInput);
  };

  const runNoteCapture = async (captureInput: EpisodeCaptureInput) => {
    setCapturingNote(true);
    try {
      const note = await captureEpisodeNow(captureInput);
      if (isScreenFocusedRef.current) {
        router.push(`/note/${encodeURIComponent(note.episodeKey)}`);
      }
    } catch (err) {
      if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
        pendingCaptureRef.current = captureInput;
        setNotesCreditsVisible(true);
      } else {
        Alert.alert(
          'Notes & Transcripts',
          err instanceof Error ? err.message : String(err)
        );
      }
    } finally {
      setCapturingNote(false);
    }
  };

  const closeNotesCredits = () => {
    pendingCaptureRef.current = null;
    setNotesCreditsVisible(false);
  };

  const handleNotesTopupCompleted = () => {
    const pending = pendingCaptureRef.current;
    closeNotesCredits();
    if (pending) resumeCaptureAfterTopup(pending, runNoteCapture);
  };

  // Track which episode transcript key was already attempted so errors NEVER cause an infinite retry loop
  const attemptedTranscriptKeyRef = useRef<string | null>(null);
  const transcriptAbortRef = useRef<AbortController | null>(null);

  useEpisodeChapters(episode, isFocused && appActive, section === 'chapters');

  const loadTranscript = useCallback(
    (url: string, type?: string) => {
      transcriptAbortRef.current?.abort();
      const controller = new AbortController();
      transcriptAbortRef.current = controller;
      setLoadingTranscript(true);
      setTranscriptError(null);

      fetchTranscriptCues(url, type)
        .then((cues) => {
          if (controller.signal.aborted) return;
          setTranscriptCues(cues);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setTranscriptError(
            err instanceof Error ? err.message : 'Failed to load transcript'
          );
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setLoadingTranscript(false);
          }
        });
    },
    []
  );

  useEffect(() => {
    const key = episode?.transcriptUrl
      ? `${episode.id}:${episode.transcriptUrl}`
      : null;
    if (section !== 'transcript' || !episode?.transcriptUrl || !key) return;
    if (attemptedTranscriptKeyRef.current === key) return;
    attemptedTranscriptKeyRef.current = key;
    loadTranscript(episode.transcriptUrl, episode.transcriptType);
  }, [section, episode?.id, episode?.transcriptUrl, episode?.transcriptType, loadTranscript]);

  useEffect(() => {
    return () => {
      transcriptAbortRef.current?.abort();
    };
  }, []);

  const isCurrent = Boolean(episode && currentEpisodeId === episode.id);

  const sortedChapters = useMemo(
    () => sortChaptersByStart(episode?.chapters ?? []),
    [episode?.chapters]
  );

  const resolvedEpisodeId = episode?.id;
  const jumpToTimestamp = useCallback(
    async (ms: number) => {
      if (!resolvedEpisodeId) return;
      try {
        if (isCurrent) {
          await seekToMs(ms);
          router.push('/player');
        } else {
          await playEpisode(resolvedEpisodeId, { startPositionMs: ms, warmVideoLookup: true });
          router.push('/player');
        }
      } catch (err) {
        Alert.alert(
          'Playback Error',
          err instanceof Error ? err.message : String(err)
        );
      }
    },
    [resolvedEpisodeId, isCurrent, seekToMs, playEpisode]
  );

  const cues = transcriptCues ?? NO_CUES;
  const cueStartsSec = useMemo(() => cues.map((cue) => cue.startMs / 1000), [cues]);
  const clockFor = useCallback(
    (file: PlayingFileFacts) => publisherTranscriptClock({ ...file, cues }),
    [cues]
  );
  const {
    activeIndex: activeCueIndex,
    showBackToNow,
    backToNow,
    afterPlay,
    playingSecOf,
    onRowLayout,
    onListLayout,
    scrollProps,
  } = useTranscriptFollow({
    episode,
    podcast,
    isOpen: section === 'transcript' && cues.length > 0 && !loadingTranscript && !transcriptError,
    startsSec: cueStartsSec,
    clockFor,
    fittingLengthSec: useMemo(() => publisherTranscriptEndSec(cues), [cues]),
    searching: false,
    targetSec: null,
    scrollRef: detailScrollRef,
  });

  const playCue = useCallback(
    async (ms: number) => {
      if (!resolvedEpisodeId) return;
      const playingSec = isCurrent ? playingSecOf(ms / 1000) : null;
      if (isCurrent && playingSec === null) return jumpToTimestamp(ms);
      try {
        const landed = await playLanded(resolvedEpisodeId, () =>
          playingSec === null
            ? playEpisode(resolvedEpisodeId, { startPositionMs: ms, warmVideoLookup: true })
            : // Seeks in place, and plays on when paused.
              playLibraryEpisodeAt(resolvedEpisodeId, Math.round(playingSec * 1000), getPlayIntentMark())
        );
        if (landed) await afterPlay(openPlayer);
      } catch (err) {
        Alert.alert('Playback Error', err instanceof Error ? err.message : String(err));
      }
    },
    [resolvedEpisodeId, isCurrent, playingSecOf, jumpToTimestamp, playEpisode, afterPlay]
  );

  if (!episode) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.background }]}>
        <Text style={{ color: theme.colors.textSecondary }}>Episode not found.</Text>
      </View>
    );
  }

  const podcastArtUri = resolvePodcastArtwork(podcast);
  const artUri = resolveEpisodeArtwork(episode, podcast);

  const handlePlay = () => {
    if (isCurrent) {
      togglePlayPause({ warmVideoLookup: true })
        .then(() => (isPlaying ? undefined : afterPlay(stayHere)))
        .catch(() => {});
    } else {
      playLanded(episode.id, () => playEpisode(episode.id, { warmVideoLookup: true }))
        .then((landed) => {
          if (landed) return afterPlay(openPlayer);
        })
        .catch((err) =>
          Alert.alert('Playback Error', err instanceof Error ? err.message : String(err))
        );
    }
  };

  const isDownloadInFlight =
    (episode.downloadStatus === 'downloading' && !isSilentStreamCache) ||
    episode.downloadStatus === 'queued';
  const downloadButtonLabel = podcast?.isImportedMedia
    ? 'Delete imported file'
    : isDownloadInFlight
      ? 'Cancel download'
      : episode.downloadStatus === 'downloaded'
        ? 'Delete download'
        : 'Download episode';

  const confirmDeleteImportedFile = () => {
    Alert.alert(
      'Delete Imported File',
      'Permanently delete this imported local file from Spruce?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () =>
            deleteImportedEpisode(episode.id)
              .then(() => router.back())
              .catch(() => {}),
        },
      ]
    );
  };

  const confirmDeleteDownload = () => {
    Alert.alert('Delete Download', `Remove local media for "${episode.title}"?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () =>
          deleteDownload(episode.id).catch((e) =>
            Alert.alert('Delete Error', e instanceof Error ? e.message : String(e))
          ),
      },
    ]);
  };

  const startDownload = () => {
    downloadEpisode(episode.id, { automatic: false }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('wi-fi')) {
        Alert.alert('Download Error', msg);
        return;
      }
      Alert.alert('Wi-Fi Only Downloads', msg, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Download Anyway',
          onPress: () =>
            downloadEpisode(episode.id, { bypassWifiCheck: true, automatic: false }).catch(
              () => {}
            ),
        },
      ]);
    });
  };

  const handleDownloadButton = () => {
    if (podcast?.isImportedMedia) confirmDeleteImportedFile();
    else if (isDownloadInFlight) cancelDownload(episode.id);
    else if (episode.downloadStatus === 'downloaded') confirmDeleteDownload();
    else startDownload();
  };

  const handleShare = () => {
    Share.share({
      title: episode.title,
      message: appendShareUrl(episode.title, shareableEpisodeUrl(episode, podcast)),
    }).catch(() => {});
  };

  const confirmDeleteBookmark = (bookmark: EpisodeBookmark) => {
    confirmAction(deleteBookmarkConfirmation(bookmark), () => {
      deleteBookmark(episode.id, bookmark.id).catch(() => {});
    });
  };

  const page = (
    <ScrollView
      ref={detailScrollRef}
      style={{ flex: 1, backgroundColor: theme.colors.background }}
      contentContainerStyle={[{ paddingBottom: 40 }, readableContent]}
      {...scrollProps}
      onScrollBeginDrag={() => {
        userDraggingScrollRef.current = true;
        scrollProps.onScrollBeginDrag();
      }}
      onScrollEndDrag={() => {
        userDraggingScrollRef.current = false;
        scrollPausedUntilRef.current = Date.now() + 4500;
      }}
      onMomentumScrollEnd={() => {
        userDraggingScrollRef.current = false;
      }}
    >
      {/* Top Episode Header */}
      <View
        style={[
          styles.headerCard,
          {
            backgroundColor: theme.colors.surfaceElevated,
            borderBottomColor: theme.colors.separator,
          },
        ]}
      >
        <View style={styles.headerTopRow}>
          <PodcastArtwork
            uri={artUri}
            fallbackUri={podcastArtUri}
            title={podcast?.title ?? episode.title}
            size={80}
            radius={10}
            theme={theme}
            isImportedMedia={podcast?.isImportedMedia}
            isVideo={episode.mediaType === 'video'}
          />
          <View style={styles.headerMetaCol}>
            {podcast ? (
              <TouchableOpacity
                onPress={() => router.push(showRoute(podcast))}
              >
                <Text style={[styles.showLink, { color: theme.colors.accent }]}>
                  {podcast.title}
                </Text>
              </TouchableOpacity>
            ) : null}
            <Text style={[styles.epTitle, { color: theme.colors.text }]}>
              {episode.title}
            </Text>
            <Text style={[styles.epMeta, { color: theme.colors.textSecondary }]}>
              {[
                formatRelativeDate(episode.pubDate),
                episode.durationMs > 0 ? formatDurationCompact(episode.durationMs) : '',
                episode.fileSizeBytes > 0 ? formatFileSize(episode.fileSizeBytes) : '',
                episode.mediaType === 'video' ? 'Video' : 'Audio',
              ]
                .filter(Boolean)
                .join(' • ')}
            </Text>
          </View>
        </View>

        {/* Action Toolbar: Play/Resume gets its own row so long labels never clip */}
        <View style={styles.actionBar}>
          <TouchableOpacity
            onPress={handlePlay}
            style={[styles.playPrimaryBtn, { backgroundColor: theme.colors.accent }]}
            accessibilityRole="button"
          >
            <Ionicons
              name={isCurrent && isPlaying ? 'pause' : 'play'}
              size={18}
              color={theme.colors.accentText}
            />
            <Text
              chrome
              numberOfLines={1}
              style={[styles.playPrimaryText, { color: theme.colors.accentText }]}
            >
              {isCurrent && isPlaying
                ? 'Pause'
                : episode.positionMs > 2000 && !episode.isPlayed
                  ? `Resume (${formatTimeMs(episode.positionMs)})`
                  : 'Play Episode'}
            </Text>
          </TouchableOpacity>

          <View style={styles.actionIconRow}>
            <TouchableOpacity
              onPress={handleDownloadButton}
              style={[styles.toolbarIconBtn, { backgroundColor: theme.colors.surfaceHighlight }]}
              accessibilityRole="button"
              accessibilityLabel={downloadButtonLabel}
            >
              <Ionicons
                name={
                  episode.downloadStatus === 'downloaded'
                    ? 'trash-outline'
                    : isDownloadInFlight
                      ? 'close-circle-outline'
                      : 'cloud-download-outline'
                }
                size={20}
                color={theme.colors.accent}
              />
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => toggleEpisodeStarred(episode.id).catch(() => {})}
              style={[styles.toolbarIconBtn, { backgroundColor: theme.colors.surfaceHighlight }]}
              accessibilityRole="button"
              accessibilityLabel={episode.isStarred ? 'Remove star' : 'Star episode'}
            >
              <Ionicons
                name={episode.isStarred ? 'star' : 'star-outline'}
                size={20}
                color={episode.isStarred ? theme.colors.starred : theme.colors.accent}
              />
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => toggleEpisodePlayed(episode.id).catch(() => {})}
              style={[styles.toolbarIconBtn, { backgroundColor: theme.colors.surfaceHighlight }]}
              accessibilityRole="button"
              accessibilityLabel={marksPlayed ? 'Mark as played' : 'Mark as unplayed'}
            >
              <Ionicons
                name={episode.isPlayed ? 'checkmark-circle' : 'checkmark-circle-outline'}
                size={20}
                color={theme.colors.accent}
              />
            </TouchableOpacity>

            {effectiveValueBlock ? (
              <TouchableOpacity
                onPress={() => setZapModalVisible(true)}
                style={[
                  styles.zapPillBtn,
                  {
                    backgroundColor: 'rgba(245, 158, 11, 0.18)',
                    borderColor: 'rgba(245, 158, 11, 0.45)',
                  },
                ]}
                accessibilityRole="button"
                accessibilityLabel="Episode Zap via Lightning"
              >
                <Ionicons name="flash" size={16} color="#F59E0B" />
                <Text chrome numberOfLines={1} style={styles.zapPillText}>
                  Zap
                </Text>
              </TouchableOpacity>
            ) : null}

            <TouchableOpacity
              onPress={() => {
                handleOpenOrCaptureNote().catch(() => {});
              }}
              disabled={capturingNote}
              style={[
                styles.toolbarIconBtn,
                {
                  backgroundColor:
                    existingEpisodeNote?.status === 'ready'
                      ? theme.colors.accent
                      : theme.colors.surfaceHighlight,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Notes and Transcripts"
              accessibilityState={{ busy: capturingNote, disabled: capturingNote }}
            >
              {capturingNote ? (
                <ActivityIndicator
                  animating={isFocused && appActive}
                  size="small"
                  color={theme.colors.accent}
                />
              ) : (
                <Ionicons
                  name={
                    existingEpisodeNote?.status === 'ready'
                      ? 'document-text'
                      : 'document-text-outline'
                  }
                  size={20}
                  color={
                    existingEpisodeNote?.status === 'ready'
                      ? theme.colors.accentText
                      : theme.colors.accent
                  }
                />
              )}
            </TouchableOpacity>

            <TouchableOpacity
              onPress={handleShare}
              style={[styles.toolbarIconBtn, { backgroundColor: theme.colors.surfaceHighlight }]}
              accessibilityRole="button"
              accessibilityLabel="Share episode"
            >
              <Ionicons name="share-outline" size={20} color={theme.colors.accent} />
            </TouchableOpacity>
          </View>
        </View>
      </View>

      {/* Content Tabs: Show Notes | Chapters | Transcript | Bookmarks */}
      <View style={styles.segmentWrap}>
        <SegmentedBar<DetailSection>
          value={section}
          onChange={setSection}
          theme={theme}
          sizeToLabels
          options={[
            { value: 'notes', label: 'Notes' },
            { value: 'chapters', label: `Chapters (${episode.chapters.length})` },
            { value: 'transcript', label: 'Transcript' },
            { value: 'bookmarks', label: `Marks (${episode.bookmarks.length})` },
          ]}
        />
      </View>

      {section === 'notes' ? (
        <EpisodeShowNotesSection
          episode={episode}
          isCurrent={isCurrent}
          theme={theme}
          onJumpToTimestamp={jumpToTimestamp}
        />
      ) : null}

      {section === 'chapters' ? (
        <EpisodeChaptersSection
          sortedChapters={sortedChapters}
          episodePositionMs={episode.positionMs}
          isCurrent={isCurrent}
          isPlaying={isPlaying}
          theme={theme}
          onJumpToTimestamp={jumpToTimestamp}
          detailScrollRef={detailScrollRef}
          chaptersContainerYRef={chaptersContainerYRef}
          userDraggingScrollRef={userDraggingScrollRef}
          scrollPausedUntilRef={scrollPausedUntilRef}
        />
      ) : null}

      {section === 'transcript' ? (
        <View style={styles.bodyPad} onLayout={onListLayout}>
          {!episode.transcriptUrl ? (
            <View style={styles.emptyTab}>
              <Ionicons
                name="chatbox-ellipses-outline"
                size={28}
                color={theme.colors.textTertiary}
              />
              <Text
                style={{
                  color: theme.colors.textSecondary,
                  marginTop: 8,
                  textAlign: 'center',
                }}
              >
                This episode feed does not include a Podcasting 2.0 transcript tag.
              </Text>
              <TouchableOpacity
                onPress={() => {
                  handleOpenOrCaptureNote().catch(() => {});
                }}
                disabled={capturingNote}
                style={[
                  styles.notesBridgeBtn,
                  { backgroundColor: theme.colors.accentSubtle, borderColor: theme.colors.accent },
                ]}
              >
                <Ionicons
                  name="document-text-outline"
                  size={16}
                  color={theme.colors.accent}
                />
                <Text style={{ color: theme.colors.accent, fontWeight: '700', fontSize: 13 }}>
                  {existingEpisodeNote?.status === 'ready'
                    ? 'Open in Notes & Transcripts →'
                    : 'Generate in Notes & Transcripts'}
                </Text>
              </TouchableOpacity>
            </View>
          ) : loadingTranscript ? (
            <View style={styles.emptyTab}>
              <ActivityIndicator animating={isFocused && appActive} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.textSecondary, marginTop: 8 }}>
                Loading Podcasting 2.0 transcript…
              </Text>
            </View>
          ) : transcriptError ? (
            <View style={styles.emptyTab}>
              <Text style={{ color: theme.colors.destructive, textAlign: 'center' }}>
                {transcriptError}
              </Text>
              <TouchableOpacity
                onPress={() => {
                  if (episode.transcriptUrl) {
                    loadTranscript(episode.transcriptUrl, episode.transcriptType);
                  }
                }}
                style={[
                  styles.bookmarkAddBtn,
                  {
                    backgroundColor: theme.colors.accent,
                    marginTop: 12,
                    paddingVertical: 9,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.accentText, fontWeight: '700' }}>
                  Retry Transcript
                </Text>
              </TouchableOpacity>
            </View>
          ) : transcriptCues && isUntimedTranscript(transcriptCues) ? (
            <TextArea area="transcripts">
              <Text selectable style={[styles.untimedTranscript, { color: theme.colors.text }]}>
                {transcriptCues.map((cue) => cue.text).join('\n\n')}
              </Text>
            </TextArea>
          ) : (
            <TextArea area="transcripts">
              <EpisodeTranscriptList
                cues={cues}
                activeIndex={activeCueIndex}
                theme={theme}
                onRowLayout={onRowLayout}
                onPlayAtMs={playCue}
              />
            </TextArea>
          )}
        </View>
      ) : null}

      {section === 'bookmarks' ? (
        <View style={styles.bodyPad}>
          <EpisodeBookmarkComposer
            episodeId={episode.id}
            episodePositionMs={episode.positionMs}
            isCurrent={isCurrent}
            theme={theme}
          />

          {episode.bookmarks.length > 0 ? (
            <TouchableOpacity
              onPress={() => {
                handleOpenOrCaptureNote().catch(() => {});
              }}
              disabled={capturingNote}
              style={[
                styles.bookmarkNotesCard,
                {
                  backgroundColor: theme.colors.accentSubtle,
                  borderColor: theme.colors.accent,
                },
              ]}
            >
              <Ionicons
                name="document-text-outline"
                size={16}
                color={theme.colors.accent}
              />
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.accent,
                  fontWeight: '700',
                  fontSize: 13,
                  flex: 1,
                }}
              >
                {existingEpisodeNote?.status === 'ready'
                  ? 'View Bookmarks in Notes & Transcripts →'
                  : 'Correlate Bookmarks in Notes & Transcripts →'}
              </Text>
            </TouchableOpacity>
          ) : null}

          {episode.bookmarks.length === 0 ? (
            <View style={styles.emptyTab}>
              <Ionicons name="bookmark-outline" size={28} color={theme.colors.textTertiary} />
              <Text style={{ color: theme.colors.textSecondary, marginTop: 8 }}>
                Save timestamped bookmarks to revisit memorable quotes.
              </Text>
            </View>
          ) : (
            episode.bookmarks.map((bm) => (
              <View
                key={bm.id}
                style={[
                  styles.chapterRow,
                  { borderBottomColor: theme.colors.separator, paddingHorizontal: 0 },
                ]}
              >
                <TouchableOpacity
                  onPress={() => jumpToTimestamp(bm.positionMs)}
                  style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 }}
                >
                  <Text chrome style={[styles.chapterTime, { color: theme.colors.accent }]}>
                    {formatTimeMs(bm.positionMs)}
                  </Text>
                  <Text style={{ color: theme.colors.text, flex: 1, fontSize: 14 }}>
                    {bm.note}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => confirmDeleteBookmark(bm)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={`Delete bookmark at ${formatTimeMs(bm.positionMs)}`}
                >
                  <Ionicons name="trash-outline" size={18} color={theme.colors.destructive} />
                </TouchableOpacity>
              </View>
            ))
          )}
        </View>
      ) : null}

      {effectiveValueBlock ? (
        <BoostZapModal
          visible={zapModalVisible}
          onClose={() => setZapModalVisible(false)}
          valueBlock={effectiveValueBlock}
          podcastTitle={podcast?.title ?? 'Spruce'}
          podcast={podcast}
          episodeTitle={episode.title}
          episodeGuid={episode.guid}
          positionMs={isCurrent ? undefined : episode.positionMs}
          zapTarget="episode"
          theme={theme}
        />
      ) : null}
      <NotesCreditsModal
        visible={notesCreditsVisible}
        theme={theme}
        onClose={closeNotesCredits}
        onTopupCompleted={handleNotesTopupCompleted}
      />
    </ScrollView>
  );

  return (
    <View style={styles.screen}>
      {page}
      {showBackToNow ? <BackToNowButton theme={theme} onPress={backToNow} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  headerCard: {
    padding: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTopRow: { flexDirection: 'row' },
  headerMetaCol: { flex: 1, marginLeft: 12 },
  showLink: { fontSize: 13, fontWeight: '600', marginBottom: 3 },
  epTitle: { fontSize: 16.5, fontWeight: '700', lineHeight: 21 },
  epMeta: { fontSize: 12, marginTop: 5 },
  actionBar: {
    gap: 8,
    marginTop: 14,
  },
  actionIconRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  playPrimaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 40,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 9,
  },
  playPrimaryText: { fontSize: 14, fontWeight: '700', flexShrink: 1 },
  toolbarIconBtn: {
    width: 38,
    height: 38,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  zapPillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    minHeight: 38,
    paddingHorizontal: 11,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
  zapPillText: {
    color: '#F59E0B',
    fontSize: 13.5,
    fontWeight: '700',
  },
  segmentWrap: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 6,
  },
  bodyPad: { paddingHorizontal: 16, paddingTop: 10 },
  notesText: { fontSize: 14.5, lineHeight: 22 },
  emptyTab: { alignItems: 'center', paddingVertical: 36, paddingHorizontal: 20 },
  chapterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  chapterNum: { fontSize: 12, fontWeight: '600', textAlign: 'center' },
  chapterTitle: { fontSize: 16, fontWeight: '500' },
  chapterTime: { fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  untimedTranscript: { fontSize: 14, lineHeight: 20 },
  bookmarkComposer: { flexDirection: 'row', gap: 8, marginBottom: 12 },
  bookmarkInput: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 10,
    minHeight: 38,
    fontSize: 14,
  },
  bookmarkAddBtn: {
    paddingHorizontal: 16,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bookmarkNotesCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 10,
  },
  notesBridgeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
});

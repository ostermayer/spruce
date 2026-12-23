import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Linking,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text, TextInput } from '../../components/ScaledText';
import { TextArea } from '../../theme/textSizeContext';
import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { hapticNotification } from '../../engine/utils/haptics';
import { usePineStore } from '../../store/usePineStore';
import { PineTheme, usePineTheme } from '../../theme/theme';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { SegmentedBar } from '../../components/DowncastUI';
import { NotesCreditsModal } from '../../components/NotesPaywallModal';
import { confirmNotesCaptureCost } from '../../components/confirmNotesCapture';
import {
  formatDurationCompact,
  formatRelativeDate,
  safeDecodeParam,
} from '../../engine/utils/formatters';
import {
  buildCaptureInputFromStoreEpisode,
  copyNoteMarkdown,
  copyPersonalNoteMarkdown,
  correlateBookmarksWithNote,
  CorrelatedBookmark,
  EpisodeNote,
  findLibraryEpisodeForNote,
  formatTimestampSec,
  formatUsdFromMicros,
  NotesApiError,
  NotesStorage,
  NoteTranscriptSegment,
  playOrRedownloadFromNote,
  PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE,
  shareNoteMarkdownFile,
  sharePersonalNoteMarkdownFile,
  stripAdSegmentsFromTranscript,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { failedNoteRecaptureHint } from '../../engine/notes/storedNoteCapture';
import { openMyNotesForNote } from '../../components/notes/myNotesNavigation';
import { READABLE_COLUMN } from '../../components/layoutMath';
import { useHorizontalSafeArea } from '../../components/safeLayout';
import { createSearcher } from '../../engine/search/localSearch';

const searchTranscriptSegments = createSearcher((seg: NoteTranscriptSegment) => ({
  title: seg.text,
  author: seg.speaker,
}));

type ViewerTab = 'notes' | 'transcript';

interface IndexedTranscriptSegment {
  seg: NoteTranscriptSegment;
  index: number;
}

const NoteTranscriptList = React.memo(function NoteTranscriptList({
  segments,
  bookmarksBySegmentIndex,
  highlightedSec,
  theme,
  onSegmentLayout,
  onPlayAtSec,
}: {
  segments: IndexedTranscriptSegment[];
  bookmarksBySegmentIndex: Map<number, CorrelatedBookmark[]>;
  highlightedSec: number | null;
  theme: PineTheme;
  onSegmentLayout: (index: number, seg: NoteTranscriptSegment, y: number) => void;
  onPlayAtSec: (startSec: number) => void;
}) {
  return (
    <>
      {segments.map(({ seg, index }) => {
        const segBookmarks = bookmarksBySegmentIndex.get(index) ?? [];
        const isTarget =
          highlightedSec !== null &&
          highlightedSec >= seg.startSec &&
          highlightedSec <= Math.max(seg.endSec, seg.startSec + 6);
        const hasBookmark = segBookmarks.length > 0;

        return (
          <TouchableOpacity
            key={`${seg.startSec}-${index}`}
            activeOpacity={0.7}
            onLayout={(e) => onSegmentLayout(index, seg, e.nativeEvent.layout.y)}
            onPress={() => onPlayAtSec(seg.startSec)}
            style={[
              styles.cueRow,
              {
                borderBottomColor: theme.colors.separator,
                backgroundColor: isTarget
                  ? theme.colors.accentSubtle
                  : hasBookmark
                    ? 'rgba(240, 178, 58, 0.09)'
                    : 'transparent',
                borderLeftColor: hasBookmark
                  ? theme.colors.starred
                  : isTarget
                    ? theme.colors.accent
                    : 'transparent',
              },
            ]}
          >
            <View style={styles.cueHeader}>
              <Text style={[styles.cueTime, { color: theme.colors.accent }]}>
                [{formatTimestampSec(seg.startSec)}]
              </Text>
              {seg.speaker ? (
                <Text
                  style={[
                    styles.cueSpeaker,
                    { color: theme.colors.textSecondary },
                  ]}
                >
                  {seg.speaker}
                </Text>
              ) : null}
              {segBookmarks.map((cb) => (
                <View
                  key={cb.bookmark.id}
                  style={[
                    styles.cueBookmarkBadge,
                    { backgroundColor: 'rgba(240, 178, 58, 0.22)' },
                  ]}
                >
                  <Ionicons
                    name="bookmark"
                    size={10}
                    color={theme.colors.starred}
                  />
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.cueBookmarkText,
                      { color: theme.colors.starred },
                    ]}
                  >
                    {cb.displayLabel}
                  </Text>
                </View>
              ))}
            </View>
            <Text style={[styles.cueBody, { color: theme.colors.text }]}>
              {seg.text}
            </Text>
          </TouchableOpacity>
        );
      })}
    </>
  );
});

function describeNoteDeletion(note: EpisodeNote): string {
  if (note.status === 'ready') {
    return `Permanently remove the saved note, transcript, and .md file for "${note.episodeTitle}"?`;
  }
  if (note.status === 'queued' || note.status === 'processing') {
    return `Remove "${note.episodeTitle}" from your notes? Notes already being made are still charged.`;
  }
  return `Remove "${note.episodeTitle}" from your notes?`;
}

/**
 * Episode Note & Searchable Transcript Detail Screen (`/note/[id]`):
 *  - Segmented switch: `Notes` | `Transcript`
 *  - 100% On-Device Bookmark <-> Notes & Transcript correlation:
 *      - `Your Bookmarks` section with `[MM:SS]`, label, correlated transcript quote,
 *        Play `[MM:SS]`, and Jump to Transcript!
 *      - Bookmark badges highlighted directly on matching transcript segments!
 *  - Tappable `[MM:SS]` timestamps on highlights, quotes, bookmarks, & transcript segments
 *    jump straight into Pine's audio player (streaming or redownloading MP3 if deleted).
 *  - My Notes personal editor (Rich Text and Markdown), Share `.md`,
 *    Copy Markdown, and Redownload MP3.
 */
export default function NoteDetailScreen() {
  const navigation = useNavigation();
  // A deep link can repeat `tab`; Expo Router then passes a new array on every render.
  const params = useLocalSearchParams<{ id?: string; tab?: string | string[]; t?: string }>();
  const rawId = safeDecodeParam(params.id);
  const tabParam = Array.isArray(params.tab) ? params.tab[0] : params.tab;

  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  const currentEpisodeId = usePineStore((s) => s.playback.currentEpisodeId);
  const isPlaying = usePineStore((s) => s.playback.isPlaying);
  const pausePlayback = usePineStore((s) => s.pausePlayback);
  const togglePlayPause = usePineStore((s) => s.togglePlayPause);
  const theme = usePineTheme();
  const sidePadding = useHorizontalSafeArea();

  const initialized = usePineNotesStore((s) => s.initialized);
  const storeNote = usePineNotesStore((s) =>
    s.notes.find((n) => n.id === rawId || n.episodeKey === rawId || n.episodeId === rawId)
  );
  const personalLookupKey = storeNote?.episodeKey ?? rawId;
  const personalNote = usePineNotesStore((s) => s.personalNotes[personalLookupKey]);
  const initializeNotes = usePineNotesStore((s) => s.initializeNotes);
  const pollPendingJobs = usePineNotesStore((s) => s.pollPendingJobs);
  const retryNote = usePineNotesStore((s) => s.retryNote);
  const deleteNote = usePineNotesStore((s) => s.deleteNote);
  const captureEpisodeNow = usePineNotesStore((s) => s.captureEpisodeNow);
  const savePersonalNote = usePineNotesStore((s) => s.savePersonalNote);

  const [fallbackNote, setFallbackNote] = useState<EpisodeNote | null>(null);
  // Starts true when the note must come from disk, so no "not found" frame shows first.
  const [loadingFallback, setLoadingFallback] = useState(() => !storeNote && !!rawId);

  const initialTab: ViewerTab = tabParam === 'transcript' ? 'transcript' : 'notes';
  const initialTargetSec = useMemo(() => {
    const parsed = Number(params.t);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
  }, [params.t]);

  const [activeTab, setActiveTab] = useState<ViewerTab>(initialTab);
  const [transcriptQuery, setTranscriptQuery] = useState('');
  const [highlightedSec, setHighlightedSec] = useState<number | null>(initialTargetSec);
  const [copiedMd, setCopiedMd] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [capturingSpruce, setCapturingSpruce] = useState(false);
  const [checkingJob, setCheckingJob] = useState(false);
  const [creditsModalVisible, setCreditsModalVisible] = useState(false);

  const scrollRef = useRef<React.ComponentRef<typeof ScrollView> | null>(null);
  const transcriptWrapYRef = useRef<number>(0);
  const segmentYMapRef = useRef<Record<number, number>>({});
  const pendingScrollSecRef = useRef<number | null>(initialTargetSec);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jumpScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    initializeNotes().catch(() => {});
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      if (jumpScrollTimerRef.current) clearTimeout(jumpScrollTimerRef.current);
    };
  }, [initializeNotes]);

  // Keep `activeTab` and `highlightedSec` synchronized when route params change
  // Tracked values are all strings or numbers, so an unchanged route compares equal.
  const [lastRouteParams, setLastRouteParams] = useState({
    tab: tabParam,
    targetSec: initialTargetSec,
    rawId,
  });
  if (
    lastRouteParams.tab !== tabParam ||
    lastRouteParams.targetSec !== initialTargetSec ||
    lastRouteParams.rawId !== rawId
  ) {
    setLastRouteParams({ tab: tabParam, targetSec: initialTargetSec, rawId });
    if (tabParam === 'transcript') {
      setActiveTab('transcript');
    } else if (tabParam === 'notes') {
      setActiveTab('notes');
    }
    if (initialTargetSec !== null) setHighlightedSec(initialTargetSec);
  }
  // A layout effect, so the target is set before the new transcript rows report layout.
  useLayoutEffect(() => {
    if (initialTargetSec !== null) pendingScrollSecRef.current = initialTargetSec;
  }, [tabParam, initialTargetSec, rawId]);

  // A note missing from the store is read from disk; show the spinner in the same render.
  const [lastFallbackLookup, setLastFallbackLookup] = useState({ storeNote, rawId });
  if (lastFallbackLookup.storeNote !== storeNote || lastFallbackLookup.rawId !== rawId) {
    setLastFallbackLookup({ storeNote, rawId });
    setLoadingFallback(!storeNote && !!rawId);
  }
  useEffect(() => {
    if (storeNote || !rawId) return;
    let active = true;
    NotesStorage.getNoteById(rawId)
      .then((found) => {
        if (active) setFallbackNote(found);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingFallback(false);
      });
    return () => {
      active = false;
    };
  }, [storeNote, rawId]);

  const note = storeNote ?? fallbackNote;

  useLayoutEffect(() => {
    navigation.setOptions({
      title: note?.podcastTitle || personalNote?.podcastTitle || 'Episode Note',
      headerBackTitle: 'Notes',
    });
  }, [navigation, note?.podcastTitle, personalNote?.podcastTitle]);

  // Match library episode reactively for bookmarks, download state, and playback state
  const libraryMatch = useMemo(() => {
    if (!note) return { episode: undefined, podcast: undefined };
    return findLibraryEpisodeForNote(note);
  }, [note, episodes, podcasts]);

  const libraryEpisode = libraryMatch.episode;
  const episodeBookmarks = useMemo(
    () => libraryEpisode?.bookmarks ?? [],
    [libraryEpisode?.bookmarks]
  );

  // Defense-in-depth: never render ad/sponsor cues in the Transcript tab (#161)
  const cleanTranscript = useMemo(() => {
    if (!note) return [];
    return stripAdSegmentsFromTranscript(note.transcript, note.adSegments);
  }, [note]);

  // 100% On-Device Bookmark <-> Notes & Transcript correlation!
  const correlatedBookmarks = useMemo<CorrelatedBookmark[]>(() => {
    if (!note || episodeBookmarks.length === 0) return [];
    return correlateBookmarksWithNote(episodeBookmarks, {
      ...note,
      transcript: cleanTranscript,
    });
  }, [episodeBookmarks, note, cleanTranscript]);

  const bookmarksBySegmentIndex = useMemo(() => {
    const map = new Map<number, CorrelatedBookmark[]>();
    for (const cb of correlatedBookmarks) {
      if (cb.matchedSegmentIndex === null) continue;
      const existing = map.get(cb.matchedSegmentIndex) ?? [];
      existing.push(cb);
      map.set(cb.matchedSegmentIndex, existing);
    }
    return map;
  }, [correlatedBookmarks]);

  const filteredTranscript = useMemo(() => {
    if (!note) return [];
    const indexed = cleanTranscript.map((seg, index) => ({ seg, index }));
    if (!transcriptQuery.trim()) return indexed;
    const matching = new Set(
      searchTranscriptSegments(cleanTranscript, transcriptQuery).map((hit) => hit.item)
    );
    return indexed.filter(({ seg }) => matching.has(seg));
  }, [note, cleanTranscript, transcriptQuery]);

  const scrollToSegmentForSec = useCallback(
    (sec: number): boolean => {
      const targetIdx = cleanTranscript.findIndex(
        (s) => sec >= s.startSec && sec <= Math.max(s.endSec, s.startSec + 6)
      );
      if (targetIdx !== undefined && targetIdx >= 0) {
        const y = segmentYMapRef.current[targetIdx];
        if (y !== undefined) {
          scrollRef.current?.scrollTo({
            y: Math.max(0, transcriptWrapYRef.current + y - 90),
            animated: true,
          });
          pendingScrollSecRef.current = null;
          return true;
        }
      }
      return false;
    },
    [cleanTranscript]
  );

  const jumpToTranscriptSecond = useCallback(
    (sec: number) => {
      const floored = Math.floor(sec);
      setActiveTab('transcript');
      setTranscriptQuery('');
      setHighlightedSec(floored);
      pendingScrollSecRef.current = floored;
      if (jumpScrollTimerRef.current) clearTimeout(jumpScrollTimerRef.current);
      jumpScrollTimerRef.current = setTimeout(() => {
        scrollToSegmentForSec(floored);
      }, 180);
    },
    [scrollToSegmentForSec]
  );

  const handlePlayOrRedownload = useCallback(
    async (mode: 'play' | 'download', startPositionSec?: number) => {
      if (!note) return;
      try {
        const res = await playOrRedownloadFromNote(note, {
          mode,
          startPositionSec,
        });
        if (res.action === 'played') {
          router.push('/player');
          return;
        }
        if (res.action === 'downloaded') {
          hapticNotification();
          Alert.alert('Download Started', `Downloading "${note.episodeTitle}"…`);
          return;
        }
        if (res.action === 'already_downloaded') {
          Alert.alert('Already Downloaded', `"${note.episodeTitle}" is already on this device.`);
          return;
        }
        if (res.action === 'private_link_refused') {
          Alert.alert('Episode Unavailable', res.message || PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE);
          return;
        }
        if (res.action === 'needs_resubscribe') {
          Alert.alert(
            'Redownload Episode',
            res.message ||
              `Re-subscribe to "${note.podcastTitle}" to ${
                mode === 'download' ? 'redownload' : 'play'
              } this episode in Spruce?`,
            [
              { text: 'Cancel', style: 'cancel' },
              {
                text: mode === 'download' ? 'Re-Subscribe & Download' : 'Re-Subscribe & Play',
                onPress: async () => {
                  try {
                    const retry = await playOrRedownloadFromNote(note, {
                      mode,
                      startPositionSec,
                      allowResubscribe: true,
                    });
                    if (retry.action === 'played') router.push('/player');
                    else if (retry.action === 'downloaded') {
                      Alert.alert('Download Started', `Downloading "${note.episodeTitle}"…`);
                    } else if (retry.action === 'already_downloaded') {
                      Alert.alert(
                        'Already Downloaded',
                        `"${note.episodeTitle}" is already on this device.`
                      );
                    } else if (retry.action === 'private_link_refused') {
                      Alert.alert(
                        'Episode Unavailable',
                        retry.message || PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE
                      );
                    }
                  } catch (innerErr) {
                    Alert.alert(
                      'Episode Unavailable',
                      innerErr instanceof Error ? innerErr.message : String(innerErr)
                    );
                  }
                },
              },
            ]
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (mode === 'download' && msg.toLowerCase().includes('wi-fi')) {
          Alert.alert('Wi-Fi Only Downloads', msg, [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Download Anyway',
              onPress: () => {
                playOrRedownloadFromNote(note, {
                  mode: 'download',
                  bypassWifiCheck: true,
                })
                  .then((retry) => {
                    if (retry.action === 'private_link_refused') {
                      Alert.alert(
                        'Episode Unavailable',
                        retry.message || PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE
                      );
                    }
                  })
                  .catch(() => {});
              },
            },
          ]);
          return;
        }
        Alert.alert('Action Failed', msg);
      }
    },
    [note]
  );

  const handlePrimaryPlayToggle = useCallback(async () => {
    if (libraryEpisode && currentEpisodeId === libraryEpisode.id) {
      if (isPlaying) {
        await pausePlayback();
      } else {
        await togglePlayPause({ warmVideoLookup: true });
      }
      return;
    }
    await handlePlayOrRedownload('play');
  }, [
    libraryEpisode,
    currentEpisodeId,
    isPlaying,
    pausePlayback,
    togglePlayPause,
    handlePlayOrRedownload,
  ]);

  const handlePlaySegment = useCallback(
    (startSec: number) => {
      handlePlayOrRedownload('play', startSec);
    },
    [handlePlayOrRedownload]
  );

  const handleSegmentLayout = useCallback(
    (index: number, seg: NoteTranscriptSegment, y: number) => {
      segmentYMapRef.current[index] = y;
      const pendingSec = pendingScrollSecRef.current;
      if (
        pendingSec !== null &&
        pendingSec >= seg.startSec &&
        pendingSec <= Math.max(seg.endSec, seg.startSec + 6)
      ) {
        scrollToSegmentForSec(pendingSec);
      }
    },
    [scrollToSegmentForSec]
  );

  const handleOpenMyNotes = useCallback(() => {
    if (note) {
      openMyNotesForNote(note);
    } else if (personalNote) {
      openMyNotesForNote(personalNote);
    }
  }, [note, personalNote]);

  const handleShareMarkdown = useCallback(async () => {
    try {
      if (note) {
        await shareNoteMarkdownFile(note, episodeBookmarks);
      } else if (personalNote) {
        await sharePersonalNoteMarkdownFile(personalNote);
      }
    } catch (err) {
      Alert.alert(
        'Share Error',
        err instanceof Error ? err.message : 'Could not share Markdown file.'
      );
    }
  }, [note, personalNote, episodeBookmarks]);

  const handleCopyMarkdown = useCallback(async () => {
    if (!note && !personalNote) return;
    try {
      const copied = note
        ? await copyNoteMarkdown(note, episodeBookmarks)
        : await copyPersonalNoteMarkdown(personalNote!);
      if (copied) {
        hapticNotification();
        setCopiedMd(true);
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => setCopiedMd(false), 2200);
      }
    } catch (err) {
      Alert.alert(
        'Copy Error',
        err instanceof Error ? err.message : 'Could not copy Markdown.'
      );
    }
  }, [note, personalNote, episodeBookmarks]);

  const handleRetryOrGenerate = useCallback(async () => {
    if (!note) return;
    // A note queued at $0 is charged now, so the first paid capture still states its cost.
    if (!(await confirmNotesCaptureCost(note))) return;
    setRetrying(true);
    try {
      await retryNote(note.episodeKey);
      hapticNotification();
    } catch (err) {
      if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
        setCreditsModalVisible(true);
      } else {
        Alert.alert(
          'Could Not Start Job',
          err instanceof Error ? err.message : String(err)
        );
      }
    } finally {
      setRetrying(false);
    }
  }, [note, retryNote]);

  const handleDeleteNote = useCallback(() => {
    if (!note) return;
    Alert.alert(
      'Delete Note?',
      describeNoteDeletion(note),
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            deleteNote(note.episodeKey)
              .then(() => router.back())
              .catch(() => {});
          },
        },
      ]
    );
  }, [note, deleteNote]);

  const handleGetSpruceNotes = useCallback(async () => {
    if (!personalNote) return;
    const libEp = personalNote.episodeId
      ? episodes.find((e) => e.id === personalNote.episodeId)
      : undefined;
    const libPod =
      (personalNote.podcastId ? podcasts.find((p) => p.id === personalNote.podcastId) : undefined) ??
      (libEp ? podcasts.find((p) => p.id === libEp.podcastId) : undefined);
    if (!libEp) {
      Alert.alert(
        'Episode Not in Library',
        'Subscribe to this show and locate the episode to get Spruce notes.'
      );
      return;
    }
    const input = buildCaptureInputFromStoreEpisode(libEp, libPod);
    if (!(await confirmNotesCaptureCost(input))) return;
    setCapturingSpruce(true);
    try {
      await captureEpisodeNow(input);
      hapticNotification();
    } catch (err) {
      if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
        setCreditsModalVisible(true);
      } else {
        Alert.alert('Could Not Capture Note', err instanceof Error ? err.message : String(err));
      }
    } finally {
      setCapturingSpruce(false);
    }
  }, [personalNote, episodes, podcasts, captureEpisodeNow]);

  const handleDeletePersonalOnly = useCallback(() => {
    if (!personalNote) return;
    Alert.alert(
      'Delete My Notes?',
      `Remove your personal notes for "${personalNote.episodeTitle}"?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            savePersonalNote({
              episodeKey: personalNote.episodeKey,
              markdown: '',
              podcastTitle: personalNote.podcastTitle,
              episodeTitle: personalNote.episodeTitle,
              feedUrl: personalNote.feedUrl,
              artworkUrl: personalNote.artworkUrl,
              publishedAt: personalNote.publishedAt,
              episodeId: personalNote.episodeId,
              podcastId: personalNote.podcastId,
            })
              .then(() => {
                if (router.canGoBack()) router.back();
                else router.replace('/(tabs)/notes');
              })
              .catch(() => {});
          },
        },
      ]
    );
  }, [personalNote, savePersonalNote]);

  if (!note && personalNote) {
    return (
      <View style={[{ flex: 1, backgroundColor: theme.colors.background }, sidePadding]}>
        <ScrollView contentContainerStyle={[{ paddingBottom: 48 }, READABLE_COLUMN]}>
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
                uri={personalNote.artworkUrl}
                title={personalNote.podcastTitle}
                size={74}
                radius={10}
                theme={theme}
              />
              <View style={styles.headerMetaCol}>
                <Text numberOfLines={1} style={[styles.podcastTitle, { color: theme.colors.accent }]}>
                  {personalNote.podcastTitle}
                </Text>
                <Text style={[styles.episodeTitle, { color: theme.colors.text }]}>
                  {personalNote.episodeTitle}
                </Text>
                {personalNote.publishedAt > 0 ? (
                  <Text style={[styles.metaLine, { color: theme.colors.textSecondary }]}>
                    {formatRelativeDate(personalNote.publishedAt)}
                  </Text>
                ) : null}
              </View>
            </View>

            <View style={styles.exportRow}>
              <TouchableOpacity
                onPress={handleOpenMyNotes}
                accessibilityRole="button"
                accessibilityLabel="Edit My Notes"
                style={[
                  styles.exportBtn,
                  { backgroundColor: theme.colors.accentSubtle, borderColor: theme.colors.accent },
                ]}
              >
                <Ionicons name="create-outline" size={15} color={theme.colors.accent} />
                <Text chrome style={[styles.exportBtnText, { color: theme.colors.accent }]}>My Notes</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={handleShareMarkdown}
                accessibilityRole="button"
                accessibilityLabel="Share Markdown"
                style={[
                  styles.exportBtn,
                  { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                ]}
              >
                <Ionicons name="share-outline" size={15} color={theme.colors.accent} />
                <Text chrome style={[styles.exportBtnText, { color: theme.colors.text }]}>Share .md</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={handleCopyMarkdown}
                accessibilityRole="button"
                accessibilityLabel="Copy Markdown"
                style={[
                  styles.exportBtn,
                  { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                ]}
              >
                <Ionicons
                  name={copiedMd ? 'checkmark' : 'copy-outline'}
                  size={15}
                  color={theme.colors.accent}
                />
                <Text chrome style={[styles.exportBtnText, { color: theme.colors.text }]}>
                  {copiedMd ? 'Copied' : 'Copy'}
                </Text>
              </TouchableOpacity>
            </View>
          </View>

          <View style={styles.sectionsWrap}>
            {/* Notes text, as in the ready note's My Notes card. */}
            <TextArea area="notes">
              <View
                style={[
                  styles.sectionCard,
                  { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                ]}
              >
                <View style={styles.myNotesHeaderRow}>
                  <SectionHeading icon="create-outline" title="My Notes" theme={theme} />
                  <TouchableOpacity
                    onPress={handleOpenMyNotes}
                    accessibilityRole="button"
                    accessibilityLabel="Edit My Notes"
                    style={styles.myNotesEditBtn}
                  >
                    <Text chrome style={[styles.myNotesEditText, { color: theme.colors.accent }]}>
                      Edit
                    </Text>
                  </TouchableOpacity>
                </View>
                <Text style={[styles.bodyText, { color: theme.colors.text }]}>
                  {personalNote.markdown}
                </Text>
              </View>
            </TextArea>

            <View
              style={[
                styles.stateCard,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.stateTitle, { color: theme.colors.text }]}>
                Want summary &amp; transcript?
              </Text>
              <TouchableOpacity
                disabled={capturingSpruce}
                onPress={() => {
                  handleGetSpruceNotes().catch(() => {});
                }}
                accessibilityRole="button"
                accessibilityLabel={capturingSpruce ? 'Getting Spruce notes' : 'Get Spruce notes'}
                accessibilityHint="Uses Spruce credits"
                accessibilityState={{ disabled: capturingSpruce, busy: capturingSpruce }}
                style={[styles.stateActionBtn, { backgroundColor: theme.colors.accent }]}
              >
                {capturingSpruce ? (
                  <ActivityIndicator size="small" color={theme.colors.accentText} />
                ) : (
                  <Text style={{ color: theme.colors.accentText, fontWeight: '700' }}>
                    Get Spruce notes
                  </Text>
                )}
              </TouchableOpacity>
              <TouchableOpacity
                onPress={handleDeletePersonalOnly}
                style={[styles.deleteLinkBtn, { alignSelf: 'center' }]}
                accessibilityRole="button"
                accessibilityLabel={`Delete My Notes for ${personalNote.episodeTitle}`}
              >
                <Ionicons name="trash-outline" size={15} color={theme.colors.destructive} />
                <Text style={[styles.deleteLinkText, { color: theme.colors.destructive }]}>
                  Delete My Notes
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </ScrollView>

        <NotesCreditsModal
          visible={creditsModalVisible}
          theme={theme}
          onClose={() => setCreditsModalVisible(false)}
        />
      </View>
    );
  }

  if (!note) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.background }]}>
        {!initialized || loadingFallback ? (
          <ActivityIndicator color={theme.colors.accent} />
        ) : (
          <Text style={{ color: theme.colors.textSecondary }}>Episode note not found.</Text>
        )}
      </View>
    );
  }

  const isCurrentPlaying =
    Boolean(libraryEpisode) &&
    currentEpisodeId === libraryEpisode?.id &&
    isPlaying;
  const isDownloaded = libraryEpisode?.downloadStatus === 'downloaded';
  const isDownloading =
    libraryEpisode?.downloadStatus === 'downloading' ||
    libraryEpisode?.downloadStatus === 'queued';
  const recaptureHint = failedNoteRecaptureHint(note);
  const renderDeleteButton = (alignSelf: 'flex-start' | 'center') => (
    <TouchableOpacity
      onPress={handleDeleteNote}
      style={[styles.deleteLinkBtn, { alignSelf }]}
      accessibilityRole="button"
      accessibilityLabel={`Delete note for ${note.episodeTitle}`}
    >
      <Ionicons name="trash-outline" size={15} color={theme.colors.destructive} />
      <Text style={[styles.deleteLinkText, { color: theme.colors.destructive }]}>
        Delete Note
      </Text>
    </TouchableOpacity>
  );

  return (
    <View style={[{ flex: 1, backgroundColor: theme.colors.background }, sidePadding]}>
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={[{ paddingBottom: 48 }, READABLE_COLUMN]}
        keyboardShouldPersistTaps="handled"
      >
        {/* Top Episode Header Card */}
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
              uri={note.artworkUrl}
              title={note.podcastTitle}
              size={74}
              radius={10}
              theme={theme}
            />
            <View style={styles.headerMetaCol}>
              <Text
                numberOfLines={1}
                style={[styles.podcastTitle, { color: theme.colors.accent }]}
              >
                {note.podcastTitle}
              </Text>
              <Text style={[styles.episodeTitle, { color: theme.colors.text }]}>
                {note.episodeTitle}
              </Text>
              <Text style={[styles.metaLine, { color: theme.colors.textSecondary }]}>
                {[
                  formatRelativeDate(note.listenedAt || note.publishedAt || note.createdAt),
                  note.durationSec > 0 ? formatDurationCompact(note.durationSec * 1000) : '',
                  isDownloaded ? 'Downloaded MP3' : 'Stream / Redownload MP3',
                ]
                  .filter(Boolean)
                  .join(' • ')}
              </Text>
              {note.costMicros !== undefined ? (
                <Text style={[styles.metaSub, { color: theme.colors.textTertiary }]}>
                  {note.costMicros > 0
                    ? formatUsdFromMicros(note.costMicros, { showSubCent: true })
                    : 'Ready'}
                </Text>
              ) : null}
            </View>
          </View>

          {/* Primary Action Toolbar: Play/Pause | Redownload MP3 | My Notes | Share .md | Copy */}
          <View style={styles.actionRow}>
            <TouchableOpacity
              onPress={handlePrimaryPlayToggle}
              style={[styles.playBtn, { backgroundColor: theme.colors.accent }]}
            >
              <Ionicons
                name={isCurrentPlaying ? 'pause' : 'play'}
                size={16}
                color={theme.colors.accentText}
              />
              <Text chrome style={[styles.playBtnText, { color: theme.colors.accentText }]}>
                {isCurrentPlaying ? 'Pause' : 'Play'}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => handlePlayOrRedownload('download')}
              style={[
                styles.iconActionBtn,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={isDownloaded ? 'Episode already downloaded' : 'Redownload episode'}
            >
              {isDownloading ? (
                <ActivityIndicator size="small" color={theme.colors.accent} />
              ) : (
                <Ionicons
                  name={isDownloaded ? 'checkmark-circle' : 'cloud-download-outline'}
                  size={18}
                  color={theme.colors.accent}
                />
              )}
              <Text chrome style={[styles.iconActionLabel, { color: theme.colors.text }]}>
                {isDownloaded ? 'Downloaded' : 'Redownload'}
              </Text>
            </TouchableOpacity>
          </View>

          <View style={styles.exportRow}>
            <TouchableOpacity
              onPress={handleOpenMyNotes}
              accessibilityRole="button"
              accessibilityLabel="My Notes"
              style={[
                styles.exportBtn,
                {
                  backgroundColor: theme.colors.accentSubtle,
                  borderColor: theme.colors.accent,
                },
              ]}
            >
              <Ionicons name="create-outline" size={15} color={theme.colors.accent} />
              <Text chrome style={[styles.exportBtnText, { color: theme.colors.accent }]}>
                My Notes
              </Text>
            </TouchableOpacity>

            {note.status === 'ready' ? (
              <>
                <TouchableOpacity
                  onPress={handleShareMarkdown}
                  accessibilityRole="button"
                  accessibilityLabel="Share Markdown"
                  style={[
                    styles.exportBtn,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Ionicons name="share-outline" size={15} color={theme.colors.accent} />
                  <Text chrome style={[styles.exportBtnText, { color: theme.colors.text }]}>
                    Share .md
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={handleCopyMarkdown}
                  accessibilityRole="button"
                  accessibilityLabel="Copy Markdown"
                  style={[
                    styles.exportBtn,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Ionicons
                    name={copiedMd ? 'checkmark' : 'copy-outline'}
                    size={15}
                    color={theme.colors.accent}
                  />
                  <Text chrome style={[styles.exportBtnText, { color: theme.colors.text }]}>
                    {copiedMd ? 'Copied' : 'Copy'}
                  </Text>
                </TouchableOpacity>
              </>
            ) : null}
          </View>
        </View>

        {/* Segmented Switch: Notes | Transcript */}
        <View style={styles.segmentWrap}>
          <SegmentedBar<ViewerTab>
            value={activeTab}
            onChange={setActiveTab}
            theme={theme}
            options={[
              { value: 'notes', label: 'Notes' },
              {
                value: 'transcript',
                label:
                  cleanTranscript.length > 0
                    ? `Transcript (${cleanTranscript.length})`
                    : 'Transcript',
              },
            ]}
          />
        </View>

        {/* STATUS STATES (Processing / Backfill / Failed) */}
        {note.status === 'queued' || note.status === 'processing' ? (
          <View
            style={[
              styles.stateCard,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <ActivityIndicator size="large" color={theme.colors.accent} />
            <Text style={[styles.stateTitle, { color: theme.colors.text }]}>
              {note.status === 'processing'
                ? 'Generating notes and transcript…'
                : 'Getting your notes ready…'}
            </Text>
            <Text style={[styles.stateBody, { color: theme.colors.textSecondary }]}>
              Generating notes and transcript — usually ready in under a minute.
            </Text>
            <TouchableOpacity
              disabled={checkingJob}
              onPress={() => {
                setCheckingJob(true);
                pollPendingJobs()
                  .catch(() => {})
                  .finally(() => setCheckingJob(false));
              }}
              style={[styles.stateActionBtn, { backgroundColor: theme.colors.accent }]}
            >
              <Text style={{ color: theme.colors.accentText, fontWeight: '700' }}>
                {checkingJob ? 'Checking…' : 'Check Status Now'}
              </Text>
            </TouchableOpacity>
            {renderDeleteButton('center')}
          </View>
        ) : note.status === 'pending_backfill' || note.status === 'failed' ? (
          <View
            style={[
              styles.stateCard,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Ionicons
              name={
                note.status === 'failed'
                  ? 'alert-circle-outline'
                  : 'time-outline'
              }
              size={34}
              color={
                note.status === 'failed'
                  ? theme.colors.destructive
                  : theme.colors.warning
              }
            />
            <Text style={[styles.stateTitle, { color: theme.colors.text }]}>
              {note.status === 'failed'
                ? 'Could Not Generate Notes'
                : 'Queued for Notes & Transcripts'}
            </Text>
            <Text style={[styles.stateBody, { color: theme.colors.textSecondary }]}>
              {note.status === 'failed'
                ? note.errorMessage || 'An error occurred while transcribing this episode.'
                : 'Queued while your credit balance was $0.00. Add credits to generate notes & transcripts whenever you are ready.'}
            </Text>
            {recaptureHint ? (
              <Text style={[styles.stateBody, { color: theme.colors.textSecondary }]}>
                {recaptureHint}
              </Text>
            ) : null}
            <TouchableOpacity
              disabled={retrying}
              onPress={handleRetryOrGenerate}
              style={[styles.stateActionBtn, { backgroundColor: theme.colors.accent }]}
            >
              {retrying ? (
                <ActivityIndicator size="small" color={theme.colors.accentText} />
              ) : (
                <Text style={{ color: theme.colors.accentText, fontWeight: '700' }}>
                  {note.status === 'failed' ? 'Retry Transcription' : 'Generate Notes Now'}
                </Text>
              )}
            </TouchableOpacity>
            {renderDeleteButton('center')}
          </View>
        ) : null}

        {/* READY -> NOTES TAB */}
        {note.status === 'ready' && activeTab === 'notes' ? (
          <TextArea area="notes">
            <View style={styles.sectionsWrap}>
              {/* MY NOTES (always first above Spruce's sections) */}
              <View
                style={[
                  styles.sectionCard,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.myNotesHeaderRow}>
                  <SectionHeading icon="create-outline" title="My Notes" theme={theme} />
                  <TouchableOpacity
                    onPress={handleOpenMyNotes}
                    accessibilityRole="button"
                    accessibilityLabel={personalNote?.markdown.trim() ? 'Edit My Notes' : 'Add your own notes'}
                    style={styles.myNotesEditBtn}
                  >
                    <Text chrome style={[styles.myNotesEditText, { color: theme.colors.accent }]}>
                      {personalNote?.markdown.trim() ? 'Edit' : 'Add'}
                    </Text>
                  </TouchableOpacity>
                </View>
                {personalNote?.markdown.trim() ? (
                  <Text style={[styles.bodyText, { color: theme.colors.text }]}>
                    {personalNote.markdown}
                  </Text>
                ) : (
                  <TouchableOpacity
                    onPress={handleOpenMyNotes}
                    accessibilityRole="button"
                    accessibilityLabel="Add your own notes"
                    style={styles.myNotesPromptBtn}
                  >
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 14 }}>
                      Add your own notes
                    </Text>
                  </TouchableOpacity>
                )}
              </View>

              {/* TL;DR */}
              <View
                style={[
                  styles.sectionCard,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <SectionHeading icon="flash-outline" title="TL;DR" theme={theme} />
                <Text style={[styles.bodyText, { color: theme.colors.text }]}>
                  {note.summary || 'No summary extracted for this episode.'}
                </Text>
              </View>

              {/* YOUR BOOKMARKS (100% On-Device Correlation!) */}
              {correlatedBookmarks.length > 0 ? (
                <View
                  style={[
                    styles.sectionCard,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.starred,
                      borderWidth: 1,
                    },
                  ]}
                >
                  <SectionHeading
                    icon="bookmark"
                    iconColor={theme.colors.starred}
                    title={`Your Bookmarks (${correlatedBookmarks.length})`}
                    subtitle="Matched from your own bookmarks"
                    theme={theme}
                  />

                  {correlatedBookmarks.map((cb) => (
                    <View
                      key={cb.bookmark.id}
                      style={[
                        styles.bookmarkCorrCard,
                        {
                          backgroundColor: theme.colors.surfaceElevated,
                          borderColor: theme.colors.separator,
                        },
                      ]}
                    >
                      <View style={styles.bookmarkCorrTop}>
                        <TouchableOpacity
                          onPress={() => handlePlayOrRedownload('play', cb.positionSec)}
                          style={[
                            styles.tsPill,
                            { backgroundColor: 'rgba(240, 178, 58, 0.18)' },
                          ]}
                        >
                          <Ionicons name="play" size={10} color={theme.colors.starred} />
                          <Text chrome style={[styles.tsPillText, { color: theme.colors.starred }]}>
                            {formatTimestampSec(cb.positionSec)}
                          </Text>
                        </TouchableOpacity>
                        <Text
                          style={[styles.bookmarkCorrLabel, { color: theme.colors.text }]}
                        >
                          {cb.displayLabel}
                        </Text>
                      </View>

                      {cb.contextQuote ? (
                        <Text
                          style={[
                            styles.bookmarkCorrQuote,
                            {
                              color: theme.colors.textSecondary,
                              borderLeftColor: theme.colors.starred,
                            },
                          ]}
                        >
                          “{cb.contextQuote}”
                        </Text>
                      ) : null}

                      {cb.nearestHighlight ? (
                        <Text
                          style={[
                            styles.bookmarkHighlightLink,
                            { color: theme.colors.accent },
                          ]}
                        >
                          Related highlight [{formatTimestampSec(cb.nearestHighlight.timeSec)}]:{' '}
                          {cb.nearestHighlight.text}
                        </Text>
                      ) : null}

                      <View style={styles.bookmarkCorrActions}>
                        <TouchableOpacity
                          onPress={() => handlePlayOrRedownload('play', cb.positionSec)}
                          style={[
                            styles.smallPillBtn,
                            {
                              backgroundColor: theme.colors.accentSubtle,
                            },
                          ]}
                        >
                          <Ionicons name="play" size={12} color={theme.colors.accent} />
                          <Text
                            chrome
                            style={{
                              color: theme.colors.accent,
                              fontSize: 12,
                              fontWeight: '700',
                            }}
                          >
                            Play {formatTimestampSec(cb.positionSec)}
                          </Text>
                        </TouchableOpacity>

                        {cb.matchedSegmentIndex !== null ? (
                          <TouchableOpacity
                            onPress={() => jumpToTranscriptSecond(cb.positionSec)}
                            style={[
                              styles.smallPillBtn,
                              {
                                backgroundColor: theme.colors.surface,
                                borderWidth: StyleSheet.hairlineWidth,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Ionicons
                              name="chatbox-ellipses-outline"
                              size={12}
                              color={theme.colors.text}
                            />
                            <Text
                              chrome
                              style={{
                                color: theme.colors.text,
                                fontSize: 12,
                                fontWeight: '600',
                              }}
                            >
                              Jump to Transcript
                            </Text>
                          </TouchableOpacity>
                        ) : null}
                      </View>
                    </View>
                  ))}
                </View>
              ) : null}

              {/* KEY HIGHLIGHTS */}
              {note.highlights.length > 0 ? (
                <View
                  style={[
                    styles.sectionCard,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <SectionHeading
                    icon="list-outline"
                    title="Key Highlights"
                    subtitle="Tap a timestamp to play"
                    theme={theme}
                  />
                  {note.highlights.map((hl, idx) => (
                    <TouchableOpacity
                      key={`${hl.timeSec}-${idx}`}
                      activeOpacity={0.7}
                      onPress={() => handlePlayOrRedownload('play', hl.timeSec)}
                      style={[
                        styles.highlightRow,
                        idx < note.highlights.length - 1 && {
                          borderBottomWidth: StyleSheet.hairlineWidth,
                          borderBottomColor: theme.colors.separator,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.tsPill,
                          { backgroundColor: theme.colors.accentSubtle },
                        ]}
                      >
                        <Ionicons name="play" size={10} color={theme.colors.accent} />
                        <Text chrome style={[styles.tsPillText, { color: theme.colors.accent }]}>
                          {formatTimestampSec(hl.timeSec)}
                        </Text>
                      </View>
                      <Text style={[styles.highlightText, { color: theme.colors.text }]}>
                        {hl.text}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              ) : null}

              {/* BOOKS, TOOLS & PEOPLE MENTIONED */}
              {note.booksAndTools.length > 0 || note.peopleAndOrgs.length > 0 ? (
                <View
                  style={[
                    styles.sectionCard,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <SectionHeading
                    icon="book-outline"
                    title="Books, Tools & People Mentioned"
                    theme={theme}
                  />

                  {note.booksAndTools.length > 0 ? (
                    <View style={{ gap: 6 }}>
                      <Text style={[styles.subLabel, { color: theme.colors.textSecondary }]}>
                        BOOKS & TOOLS
                      </Text>
                      <View style={styles.chipsWrap}>
                        {note.booksAndTools.map((item, idx) => (
                          <View
                            key={`bt-${idx}`}
                            style={[
                              styles.entityChip,
                              {
                                backgroundColor: theme.colors.accentSubtle,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Text
                              chrome
                              style={[styles.entityChipText, { color: theme.colors.accent }]}
                            >
                              {item}
                            </Text>
                          </View>
                        ))}
                      </View>
                    </View>
                  ) : null}

                  {note.peopleAndOrgs.length > 0 ? (
                    <View style={{ gap: 6, marginTop: note.booksAndTools.length > 0 ? 10 : 0 }}>
                      <Text style={[styles.subLabel, { color: theme.colors.textSecondary }]}>
                        PEOPLE & ORGANIZATIONS
                      </Text>
                      <View style={styles.chipsWrap}>
                        {note.peopleAndOrgs.map((person, idx) => (
                          <View
                            key={`po-${idx}`}
                            style={[
                              styles.entityChip,
                              {
                                backgroundColor: theme.colors.surfaceElevated,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Text chrome style={[styles.entityChipText, { color: theme.colors.text }]}>
                              {person}
                            </Text>
                          </View>
                        ))}
                      </View>
                    </View>
                  ) : null}
                </View>
              ) : null}

              {/* IMPORTANT LINKS & RESOURCES */}
              {note.links.length > 0 ? (
                <View
                  style={[
                    styles.sectionCard,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <SectionHeading
                    icon="link-outline"
                    title="Important Links & Resources"
                    theme={theme}
                  />
                  {note.links.map((link, idx) => (
                    <TouchableOpacity
                      key={`${link.url}-${idx}`}
                      onPress={() => Linking.openURL(link.url).catch(() => {})}
                      style={[
                        styles.linkRow,
                        idx < note.links.length - 1 && {
                          borderBottomWidth: StyleSheet.hairlineWidth,
                          borderBottomColor: theme.colors.separator,
                        },
                      ]}
                    >
                      <View style={{ flex: 1 }}>
                        <Text
                          numberOfLines={1}
                          style={{
                            color: theme.colors.accent,
                            fontSize: 14,
                            fontWeight: '600',
                          }}
                        >
                          {link.label}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={{
                            color: theme.colors.textTertiary,
                            fontSize: 11.5,
                            marginTop: 2,
                          }}
                        >
                          {link.url}
                        </Text>
                      </View>
                      <Ionicons
                        name="open-outline"
                        size={16}
                        color={theme.colors.textTertiary}
                      />
                    </TouchableOpacity>
                  ))}
                </View>
              ) : null}

              {/* FIGURES, STATS & NOTABLE QUOTES */}
              {note.figuresAndQuotes.length > 0 ? (
                <View
                  style={[
                    styles.sectionCard,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <SectionHeading
                    icon="chatbubble-outline"
                    title="Figures, Stats & Notable Quotes"
                    theme={theme}
                  />
                  {note.figuresAndQuotes.map((q, idx) => (
                    <TouchableOpacity
                      key={`q-${idx}`}
                      disabled={q.timeSec === undefined}
                      onPress={() =>
                        q.timeSec !== undefined && handlePlayOrRedownload('play', q.timeSec)
                      }
                      style={[
                        styles.quoteCard,
                        {
                          backgroundColor: theme.colors.surfaceElevated,
                          borderLeftColor: theme.colors.accent,
                        },
                      ]}
                    >
                      <Text style={[styles.quoteText, { color: theme.colors.text }]}>
                        “{q.text}”
                      </Text>
                      <View style={styles.quoteFooter}>
                        {q.speaker ? (
                          <Text
                            style={{
                              color: theme.colors.textSecondary,
                              fontSize: 12,
                              fontWeight: '600',
                            }}
                          >
                            — {q.speaker}
                          </Text>
                        ) : (
                          <View />
                        )}
                        {q.timeSec !== undefined ? (
                          <Text
                            style={{
                              color: theme.colors.accent,
                              fontSize: 12,
                              fontWeight: '700',
                              fontVariant: ['tabular-nums'],
                            }}
                          >
                            [{formatTimestampSec(q.timeSec)}]
                          </Text>
                        ) : null}
                      </View>
                    </TouchableOpacity>
                  ))}
                </View>
              ) : null}

              {/* TAGS & PERMANENT LOCAL STORAGE FOOTER */}
              <View
                style={[
                  styles.storageFooterCard,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                {note.tags.length > 0 ? (
                  <View style={[styles.chipsWrap, { marginBottom: 10 }]}>
                    {note.tags.map((tag, idx) => (
                      <Text
                        key={`tag-${idx}`}
                        style={[
                          styles.tagPill,
                          {
                            color: theme.colors.textSecondary,
                            backgroundColor: theme.colors.surfaceElevated,
                          },
                        ]}
                      >
                        #{tag.replace(/^#+/, '')}
                      </Text>
                    ))}
                  </View>
                ) : null}

                <View style={styles.storageLine}>
                  <Ionicons
                    name="shield-checkmark-outline"
                    size={15}
                    color={theme.colors.accent}
                  />
                  <Text
                    style={{
                      color: theme.colors.textSecondary,
                      fontSize: 12,
                      flex: 1,
                      lineHeight: 17,
                    }}
                  >
                    <Text style={{ color: theme.colors.text, fontWeight: '600' }}>
                      Saved on this device
                    </Text>{' '}
                    — yours to keep, even with no credits left.
                  </Text>
                </View>

                {renderDeleteButton('flex-start')}
              </View>
            </View>
          </TextArea>
        ) : null}

        {/* READY -> SEARCHABLE TRANSCRIPT TAB */}
        {note.status === 'ready' && activeTab === 'transcript' ? (
          <View
            style={styles.transcriptWrap}
            onLayout={(e) => {
              transcriptWrapYRef.current = e.nativeEvent.layout.y;
            }}
          >
            <View
              style={[
                styles.transcriptSearchBox,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Ionicons name="search" size={16} color={theme.colors.textTertiary} />
              <TextInput
                value={transcriptQuery}
                onChangeText={setTranscriptQuery}
                placeholder="Search inside transcript…"
                placeholderTextColor={theme.colors.textTertiary}
                accessibilityLabel="Search transcript"
                style={[styles.transcriptSearchInput, { color: theme.colors.text }]}
              />
              {transcriptQuery.length > 0 ? (
                <TouchableOpacity
                  onPress={() => setTranscriptQuery('')}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Clear transcript search"
                >
                  <Ionicons
                    name="close-circle"
                    size={17}
                    color={theme.colors.textTertiary}
                  />
                </TouchableOpacity>
              ) : null}
            </View>

            <Text
              style={{
                color: theme.colors.textSecondary,
                fontSize: 12,
                paddingHorizontal: 2,
                marginBottom: 4,
              }}
            >
              {transcriptQuery.trim()
                ? `${filteredTranscript.length} matching segment${
                    filteredTranscript.length === 1 ? '' : 's'
                  }`
                : `${cleanTranscript.length} timestamped segments • Tap any line to play`}
            </Text>

            {filteredTranscript.length === 0 ? (
              <View style={styles.emptyTranscript}>
                <Text style={{ color: theme.colors.textSecondary }}>
                  {cleanTranscript.length === 0
                    ? 'No transcript segments stored for this episode.'
                    : `No transcript matches for "${transcriptQuery.trim()}".`}
                </Text>
              </View>
            ) : (
              <TextArea area="transcripts">
                <NoteTranscriptList
                  segments={filteredTranscript}
                  bookmarksBySegmentIndex={bookmarksBySegmentIndex}
                  highlightedSec={highlightedSec}
                  theme={theme}
                  onSegmentLayout={handleSegmentLayout}
                  onPlayAtSec={handlePlaySegment}
                />
              </TextArea>
            )}
          </View>
        ) : null}
      </ScrollView>

      <NotesCreditsModal
        visible={creditsModalVisible}
        theme={theme}
        onClose={() => setCreditsModalVisible(false)}
      />
    </View>
  );
}

function SectionHeading({
  icon,
  iconColor,
  title,
  subtitle,
  theme,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  iconColor?: string;
  title: string;
  subtitle?: string;
  theme: ReturnType<typeof usePineTheme>;
}) {
  return (
    <View style={styles.sectionHeadingRow}>
      <Ionicons name={icon} size={17} color={iconColor ?? theme.colors.accent} />
      <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{title}</Text>
      {subtitle ? (
        <Text style={[styles.sectionSubtitle, { color: theme.colors.textTertiary }]}>
          {subtitle}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  headerCard: {
    padding: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  headerTopRow: { flexDirection: 'row', gap: 12 },
  headerMetaCol: { flex: 1, gap: 3 },
  podcastTitle: { fontSize: 13, fontWeight: '700' },
  episodeTitle: { fontSize: 16.5, fontWeight: '700', lineHeight: 21 },
  metaLine: { fontSize: 12, marginTop: 2 },
  metaSub: { fontSize: 11.5 },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  playBtn: {
    flex: 1,
    minHeight: 40,
    paddingVertical: 6,
    borderRadius: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  playBtnText: { fontSize: 14.5, fontWeight: '700' },
  iconActionBtn: {
    minHeight: 40,
    paddingVertical: 6,
    paddingHorizontal: 13,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  iconActionLabel: { fontSize: 13, fontWeight: '600' },
  exportRow: {
    flexDirection: 'row',
    gap: 8,
  },
  exportBtn: {
    flex: 1,
    minHeight: 36,
    paddingVertical: 6,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingHorizontal: 8,
  },
  exportBtnText: { fontSize: 12.5, fontWeight: '700' },
  segmentWrap: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 6,
  },
  stateCard: {
    margin: 14,
    padding: 22,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    gap: 10,
  },
  stateTitle: { fontSize: 16.5, fontWeight: '700', textAlign: 'center' },
  stateBody: { fontSize: 13.5, lineHeight: 19, textAlign: 'center' },
  stateActionBtn: {
    marginTop: 6,
    paddingHorizontal: 18,
    minHeight: 40,
    paddingVertical: 6,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionsWrap: {
    paddingHorizontal: 14,
    paddingTop: 8,
    gap: 12,
  },
  sectionCard: {
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  sectionHeadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '800',
    flex: 1,
  },
  sectionSubtitle: {
    fontSize: 11.5,
  },
  bodyText: {
    fontSize: 14.5,
    lineHeight: 22,
  },
  bookmarkCorrCard: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 11,
    gap: 7,
  },
  bookmarkCorrTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  bookmarkCorrLabel: {
    flex: 1,
    fontSize: 14,
    fontWeight: '700',
  },
  bookmarkCorrQuote: {
    fontSize: 13,
    lineHeight: 18,
    fontStyle: 'italic',
    borderLeftWidth: 2.5,
    paddingLeft: 9,
  },
  bookmarkHighlightLink: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '600',
  },
  // Wraps: at large text Jump to Transcript moves under Play instead of past the edge.
  bookmarkCorrActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 2,
  },
  smallPillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  highlightRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingVertical: 9,
  },
  tsPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
    marginTop: 1,
  },
  tsPillText: {
    fontSize: 11.5,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  highlightText: {
    flex: 1,
    fontSize: 14,
    lineHeight: 20,
  },
  subLabel: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.4,
  },
  chipsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 7,
  },
  entityChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  entityChipText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  linkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 9,
  },
  quoteCard: {
    borderLeftWidth: 3,
    borderRadius: 8,
    padding: 11,
    gap: 6,
  },
  quoteText: {
    fontSize: 13.5,
    lineHeight: 20,
    fontStyle: 'italic',
  },
  quoteFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  storageFooterCard: {
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
  },
  tagPill: {
    fontSize: 11.5,
    fontWeight: '600',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    overflow: 'hidden',
  },
  storageLine: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  deleteLinkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 12,
  },
  deleteLinkText: { fontSize: 12.5, fontWeight: '600' },
  transcriptWrap: {
    paddingHorizontal: 14,
    paddingTop: 6,
    gap: 6,
  },
  transcriptSearchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 40,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    marginBottom: 4,
  },
  transcriptSearchInput: {
    flex: 1,
    fontSize: 14,
  },
  emptyTranscript: {
    alignItems: 'center',
    paddingVertical: 32,
  },
  cueRow: {
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 3,
    borderRadius: 6,
    gap: 4,
  },
  cueHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 7,
  },
  cueTime: {
    fontSize: 12,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  cueSpeaker: {
    fontSize: 12,
    fontWeight: '700',
  },
  cueBookmarkBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    maxWidth: '75%',
  },
  cueBookmarkText: {
    fontSize: 11,
    fontWeight: '700',
  },
  cueBody: {
    fontSize: 14,
    lineHeight: 21,
  },
  myNotesHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  myNotesEditBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  myNotesEditText: {
    fontSize: 14,
    fontWeight: '600',
  },
  myNotesPromptBtn: {
    minHeight: 44,
    justifyContent: 'center',
  },
});

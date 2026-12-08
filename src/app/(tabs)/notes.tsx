import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityActionEvent,
  AccessibilityActionInfo,
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { hapticImpact, hapticNotification, hapticSelection } from '../../engine/utils/haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { selectPodcastsById, usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { NotesCreditsModal } from '../../components/NotesPaywallModal';
import { confirmNotesCaptureCost } from '../../components/confirmNotesCapture';
import { VoiceSearchButton } from '../../components/VoiceSearchButton';
import { useSuperSearchTerms } from '../../components/useSuperSearch';
import { Episode } from '../../models/types';
import { formatDurationCompact, formatRelativeDate } from '../../engine/utils/formatters';
import { noteRowLabel } from '../../engine/utils/uiLabels';
import {
  BackfillEstimateResult,
  buildCaptureInputFromStoreEpisode,
  collectEpisodeBookmarksMap,
  EpisodeNote,
  exportAllNotesMarkdown,
  exportAudioClipMp3,
  exportNoteToObsidian,
  formatTimestampSec,
  formatUsdFromMicros,
  hasUsableCredits,
  HybridSearchResult,
  NoteAudioClip,
  NotesApiError,
  NoteSearchHit,
  NotesWalletState,
  playClipFromNote,
  playOrRedownloadFromNote,
  searchNotesLocally,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { HybridSearchScheduler } from '../../engine/notes/hybridSearchScheduler';
import { appendRelated, createSearcher } from '../../engine/search/localSearch';
import { superSearchNoteHits } from '../../engine/search/superSearchNotes';
import { ARCHIVED_COPY_CAPTURE_NOTICE, getNotesCaptureBlock } from '../../engine/notes/noteCapture';
import {
  countNotesByStatus,
  describeAiSearchPill,
  filterNotesByStatus,
  NotesFilter,
} from '../../engine/notes/notesListModel';
import { horizontalSafePadding, READABLE_COLUMN } from '../../components/layoutMath';

const BACKFILL_DIALOG_PADDING = 18;
const ESTIMATE_FALLBACK_NOTICE = "Couldn't get the exact price. This is an estimate.";

const NOTE_RETRY_ACTION: AccessibilityActionInfo = { name: 'retry', label: 'Retry notes' };
const NOTE_EXPORT_ACTION: AccessibilityActionInfo = {
  name: 'export',
  label: 'Export as Markdown',
};

function noteFailureText(note: EpisodeNote): string {
  return note.errorMessage || 'Transcription failed.';
}

/** VoiceOver actions for the buttons a note card shows in each status. */
function noteCardActions(status: EpisodeNote['status']): AccessibilityActionInfo[] | undefined {
  if (status === 'failed') return [NOTE_RETRY_ACTION];
  if (status === 'ready') return [NOTE_EXPORT_ACTION];
  return undefined;
}

function canRunPaidSearch(): boolean {
  const live = usePineNotesStore.getState();
  return live.preferences.aiSearchEnabled && hasUsableCredits(live.wallet);
}

/**
 * Pine Notes Bottom Tab (`Notes`):
 *  - Top LLM-enhanced natural-language search ("Ask Your Notes") with offline Stage-1
 *    temporal/BM25 search + online privacy-preserving Stage-2 AI expand & rerank.
 *  - Pay-as-you-go credit balance strip (zero subscriptions, keep notes forever!).
 *  - Missed-Episode Backfill banner & exact pre-calculated cost confirmation modal.
 *  - Filter chips (`All`, `Ready`, `Processing`, `Export All (.md)`).
 *  - Episode Notes list + 1-tap Capture Episode picker from library.
 */
export default function NotesTabScreen() {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();

  const settings = usePineStore((s) => s.settings);
  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  const theme = usePineTheme(settings.theme);

  const initialized = usePineNotesStore((s) => s.initialized);
  const notes = usePineNotesStore((s) => s.notes);
  const wallet = usePineNotesStore((s) => s.wallet);
  const preferences = usePineNotesStore((s) => s.preferences);
  const isPollingJobs = usePineNotesStore((s) => s.isPollingJobs);
  const initializeNotes = usePineNotesStore((s) => s.initializeNotes);
  const refreshWalletBalance = usePineNotesStore((s) => s.refreshWalletBalance);
  const pollPendingJobs = usePineNotesStore((s) => s.pollPendingJobs);
  const updatePreferences = usePineNotesStore((s) => s.updatePreferences);
  const captureEpisodeNow = usePineNotesStore((s) => s.captureEpisodeNow);
  const retryNote = usePineNotesStore((s) => s.retryNote);
  const estimateBackfillForPending = usePineNotesStore(
    (s) => s.estimateBackfillForPending
  );
  const runBackfillForPending = usePineNotesStore((s) => s.runBackfillForPending);
  const dismissPendingBackfill = usePineNotesStore((s) => s.dismissPendingBackfill);
  const searchNotes = usePineNotesStore((s) => s.searchNotes);

  const [filter, setFilter] = useState<NotesFilter>('all');
  const [query, setQuery] = useState('');
  const [hybridResult, setHybridResult] = useState<HybridSearchResult | null>(null);
  const [isAiSearching, setIsAiSearching] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [exportingAll, setExportingAll] = useState(false);

  const [creditsModalVisible, setCreditsModalVisible] = useState(false);
  const [creditsSuggestedUsd, setCreditsSuggestedUsd] = useState<number | undefined>(
    undefined
  );
  const [capturePickerVisible, setCapturePickerVisible] = useState(false);
  const [captureSearch, setCaptureSearch] = useState('');
  const [capturingEpisodeId, setCapturingEpisodeId] = useState<string | null>(null);

  const [backfillModalVisible, setBackfillModalVisible] = useState(false);
  const [backfillEstimate, setBackfillEstimate] = useState<BackfillEstimateResult | null>(
    null
  );
  const [estimatingBackfill, setEstimatingBackfill] = useState(false);
  const [backfillEstimateError, setBackfillEstimateError] = useState<string | null>(null);
  const [runningBackfill, setRunningBackfill] = useState(false);
  const [exportingClipKey, setExportingClipKey] = useState<string | null>(null);

  const searchSeqRef = useRef(0);
  // One paid AI search per user intent: debounced typing, Search, and voice share it.
  const [searchScheduler] = useState(
    () => new HybridSearchScheduler({ canRunPaid: canRunPaidSearch })
  );
  useEffect(() => () => searchScheduler.dispose(), [searchScheduler]);

  useEffect(() => {
    initializeNotes().catch(() => {});
  }, [initializeNotes]);

  const podcastsById = useMemo(() => selectPodcastsById(podcasts), [podcasts]);
  const bookmarksMap = useMemo(() => collectEpisodeBookmarksMap(), [episodes, podcasts]);

  const counts = useMemo(() => countNotesByStatus(notes), [notes]);

  const hasCredits = hasUsableCredits(wallet);

  // Instant Stage-1 local search while typing so the UI never lags
  const readyNotes = useMemo(
    () => notes.filter((n) => n.status === 'ready'),
    [notes]
  );

  const instantLocalHits = useMemo<NoteSearchHit[]>(() => {
    const trimmed = query.trim();
    if (!trimmed) return [];
    return searchNotesLocally(readyNotes, trimmed, {
      bookmarksByEpisodeKey: bookmarksMap,
    });
  }, [readyNotes, query, bookmarksMap]);

  // The paid AI search expands the query itself, so Super Search waits while it can run.
  const superSearchTerms = useSuperSearchTerms(query, !(preferences.aiSearchEnabled && hasCredits));
  const superSearchHits = useMemo(
    () => superSearchNoteHits(readyNotes, query.trim(), superSearchTerms, instantLocalHits, bookmarksMap),
    [readyNotes, query, superSearchTerms, instantLocalHits, bookmarksMap]
  );

  // The scheduler decides `paid`; this only runs the search and reports how it went.
  const runHybridSearch = useCallback(
    async (trimmed: string, paid: boolean, requestId: number) => {
      const seq = ++searchSeqRef.current;
      if (paid) setIsAiSearching(true);
      try {
        const res = await searchNotes(trimmed, { forceLocalOnly: !paid });
        searchScheduler.settled(requestId, res.mode !== 'local');
        if (searchSeqRef.current === seq) setHybridResult(res);
      } catch {
        // Fallback already represented by instantLocalHits
        searchScheduler.settled(requestId, false);
      } finally {
        if (searchSeqRef.current === seq) setIsAiSearching(false);
      }
    },
    [searchNotes, searchScheduler]
  );
  const startHybridSearch = useCallback(
    (trimmed: string, paid: boolean, requestId: number) => {
      runHybridSearch(trimmed, paid, requestId).catch(() => {});
    },
    [runHybridSearch]
  );

  const handleVoiceTranscript = useCallback(
    (text: string, isFinal: boolean) => {
      if (isFinal) searchScheduler.voiceFinal(text, startHybridSearch);
      else searchScheduler.voicePartial(text);
      setQuery(text);
    },
    [searchScheduler, startHybridSearch]
  );

  const handleQueryEdit = useCallback(
    (text: string) => {
      searchScheduler.keyboardEdit(text);
      setQuery(text);
    },
    [searchScheduler]
  );

  // Re-plan the search whenever the text or AI eligibility changes.
  useEffect(() => {
    const trimmed = query.trim();
    // A search for this exact text is running or done, or this render is stale: keep it.
    if (searchScheduler.queryChanged(trimmed, startHybridSearch) === 'keep') return;

    // Invalidate any in-flight search from a prior query on EVERY change (including short queries!)
    searchSeqRef.current += 1;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the reset depends on the scheduler's answer, and queryChanged() starts timers, so render cannot ask it
    setIsAiSearching(false);
    // Clear a stale AI answer from a previous query immediately
    setHybridResult((prev) => (trimmed && prev?.query === trimmed ? prev : null));
  }, [query, preferences.aiSearchEnabled, hasCredits, searchScheduler, startHybridSearch]);

  const openBackfillPrompt = useCallback(async () => {
    setBackfillModalVisible(true);
    setEstimatingBackfill(true);
    setBackfillEstimate(null);
    setBackfillEstimateError(null);
    try {
      setBackfillEstimate(await estimateBackfillForPending());
    } catch (err) {
      setBackfillEstimateError(
        err instanceof Error ? err.message : "Couldn't calculate the cost. Check your connection."
      );
    } finally {
      setEstimatingBackfill(false);
    }
  }, [estimateBackfillForPending]);

  // A top-up queues the backfill prompt for when the credits sheet is off screen: the sheet's
  // receipt shows the amount and the recovery key, and iOS drops a dialog shown over a sheet.
  const backfillAfterCreditsCloseRef = useRef(false);
  const creditsSheetOpenRef = useRef(false);
  // Open, or still closing: a payment that confirms after this can prompt at once.
  const creditsSheetOnScreenRef = useRef(false);
  useEffect(() => {
    creditsSheetOpenRef.current = creditsModalVisible;
    if (creditsModalVisible) creditsSheetOnScreenRef.current = true;
  }, [creditsModalVisible]);

  const handleTopupCompleted = useCallback(
    (updatedWallet: NotesWalletState) => {
      const hasQueued = usePineNotesStore
        .getState()
        .notes.some((n) => n.status === 'pending_backfill');
      const wantsPrompt = updatedWallet.balanceMicros > 0 && hasQueued;
      if (wantsPrompt && !creditsSheetOnScreenRef.current) openBackfillPrompt().catch(() => {});
      else backfillAfterCreditsCloseRef.current = wantsPrompt;
    },
    [openBackfillPrompt]
  );

  const closeCreditsModal = useCallback(() => {
    creditsSheetOpenRef.current = false;
    setCreditsModalVisible(false);
  }, []);

  const handleCreditsDismissed = useCallback(() => {
    // The sheet reopened before the old one finished closing: prompt when the new one closes.
    if (creditsSheetOpenRef.current) return;
    creditsSheetOnScreenRef.current = false;
    if (!backfillAfterCreditsCloseRef.current) return;
    backfillAfterCreditsCloseRef.current = false;
    openBackfillPrompt().catch(() => {});
  }, [openBackfillPrompt]);

  const handleConfirmBackfill = useCallback(async () => {
    setRunningBackfill(true);
    try {
      const res = await runBackfillForPending();
      setBackfillModalVisible(false);
      hapticNotification();
      const parts: string[] = [];
      if (res.readyCount > 0) parts.push(`${res.readyCount} ready now`);
      if (res.queuedCount > 0) parts.push(`${res.queuedCount} transcribing now`);
      if (res.stoppedForCredits) {
        parts.push('paused early because credit balance reached $0.00');
      }
      if (res.stoppedForOutage) {
        parts.push('paused because Notes is briefly unavailable. Try again in a minute');
      }
      if (res.failedCount > 0) parts.push(`${res.failedCount} failed`);
      Alert.alert(
        'Processing Queued Episodes',
        parts.length > 0 ? parts.join(' • ') : 'All queued episodes processed.'
      );
    } catch (err) {
      Alert.alert(
        'Queue Error',
        err instanceof Error ? err.message : 'Could not process queued episodes right now.'
      );
    } finally {
      setRunningBackfill(false);
    }
  }, [runBackfillForPending]);

  const handleExportAll = useCallback(async () => {
    if (counts.ready === 0) {
      Alert.alert('Nothing to Export', 'Generate or capture at least one ready note first.');
      return;
    }
    setExportingAll(true);
    try {
      const res = await exportAllNotesMarkdown(notes);
      hapticNotification();
      Alert.alert(
        'Obsidian Export Ready',
        `Saved ${res.exportedCount} individual .md file${
          res.exportedCount === 1 ? '' : 's'
        } and opened the share sheet.`
      );
    } catch (err) {
      Alert.alert(
        'Export Error',
        err instanceof Error ? err.message : 'Could not export Markdown files.'
      );
    } finally {
      setExportingAll(false);
    }
  }, [counts.ready, notes]);

  const handlePullRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        refreshWalletBalance().catch(() => {}),
        pollPendingJobs().catch(() => {}),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [refreshWalletBalance, pollPendingJobs]);

  const handlePlayOrRedownload = useCallback(
    async (note: EpisodeNote, mode: 'play' | 'download', startPositionSec?: number) => {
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
          Alert.alert('Download Started', `Redownloading "${note.episodeTitle}"…`);
          return;
        }
        if (res.action === 'already_downloaded') {
          Alert.alert('Already Downloaded', `"${note.episodeTitle}" is already on this device.`);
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
                      Alert.alert('Download Started', `Redownloading "${note.episodeTitle}"…`);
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
                }).catch(() => {});
              },
            },
          ]);
          return;
        }
        Alert.alert('Action Failed', msg);
      }
    },
    []
  );

  const handlePlayClip = useCallback(async (note: EpisodeNote, clip: NoteAudioClip) => {
    try {
      const res = await playClipFromNote(note, clip.startSec, clip.endSec);
      if (res.action === 'played') {
        hapticImpact();
        router.push('/player');
        return;
      }
      if (res.action === 'needs_resubscribe') {
        Alert.alert(
          'Play Audio Clip',
          res.message || `Re-subscribe to "${note.podcastTitle}" to play this audio clip in Spruce?`,
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Re-Subscribe & Play Clip',
              onPress: async () => {
                try {
                  const retry = await playClipFromNote(note, clip.startSec, clip.endSec, {
                    allowResubscribe: true,
                  });
                  if (retry.action === 'played') router.push('/player');
                } catch (innerErr) {
                  Alert.alert(
                    'Clip Unavailable',
                    innerErr instanceof Error ? innerErr.message : String(innerErr)
                  );
                }
              },
            },
          ]
        );
      }
    } catch (err) {
      Alert.alert(
        'Clip Playback Error',
        err instanceof Error ? err.message : String(err)
      );
    }
  }, []);

  const handleShareClipMp3 = useCallback(async (note: EpisodeNote, clip: NoteAudioClip) => {
    const clipId = `${note.episodeKey}:${clip.startSec}-${clip.endSec}`;
    setExportingClipKey(clipId);
    try {
      const res = await exportAudioClipMp3(note, clip);
      hapticNotification();
      if (res.method === 'quote_fallback' && res.reason === 'private_feed') {
        // Private feed already opened quote share sheet gracefully
      }
    } catch (err) {
      if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
        setCreditsSuggestedUsd(undefined);
        setCreditsModalVisible(true);
      } else {
        Alert.alert(
          'Clip Export Error',
          err instanceof Error ? err.message : 'Could not export audio clip.'
        );
      }
    } finally {
      setExportingClipKey(null);
    }
  }, []);

  const handleCaptureSelectedEpisode = useCallback(
    async (episodeId: string) => {
      const ep = episodes.find((e) => e.id === episodeId);
      if (!ep) return;
      const pod = podcastsById[ep.podcastId];
      const input = buildCaptureInputFromStoreEpisode(ep, pod);
      const block = getNotesCaptureBlock(input, {
        skipPrivateFeeds: usePineNotesStore.getState().preferences.skipPrivateFeeds,
      });
      if (block === 'archived_copy') {
        Alert.alert(ARCHIVED_COPY_CAPTURE_NOTICE.title, ARCHIVED_COPY_CAPTURE_NOTICE.message);
        return;
      }
      if (block === 'local_media') {
        Alert.alert(
          'Local Episode',
          'Notes can only be made for episodes with a web link. Imported and local files stay on this device.'
        );
        return;
      }
      if (block === 'private_feed') {
        Alert.alert(
          'Private Episode',
          'Notes skip private and password-protected feeds to protect your feed login. To allow them, turn off Skip Private / Authenticated Feeds in Notes settings.'
        );
        return;
      }

      if (!(await confirmNotesCaptureCost(input))) return;
      setCapturingEpisodeId(ep.id);
      try {
        const note = await captureEpisodeNow(input);
        setCapturePickerVisible(false);
        hapticNotification();
        if (note.status === 'ready') {
          router.push(`/note/${encodeURIComponent(note.id)}`);
        }
      } catch (err) {
        if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
          setCapturePickerVisible(false);
          setCreditsSuggestedUsd(undefined);
          setCreditsModalVisible(true);
        } else {
          Alert.alert(
            'Could Not Capture Note',
            err instanceof Error ? err.message : String(err)
          );
        }
      } finally {
        setCapturingEpisodeId(null);
      }
    },
    [episodes, podcastsById, captureEpisodeNow]
  );

  useLayoutEffect(() => {
    navigation.setOptions({
      // Short title so it is never clipped; credits live in the strip under the search bar.
      title: 'Notes',
      headerLeft: () => (
        <TouchableOpacity
          onPress={() => setCapturePickerVisible(true)}
          style={styles.headerBtnLeft}
          accessibilityRole="button"
          accessibilityLabel="Capture episode notes"
        >
          <Ionicons name="add-circle-outline" size={22} color={theme.colors.accent} />
        </TouchableOpacity>
      ),
      headerRight: () => (
        <View style={styles.headerRightRow}>
          <TouchableOpacity
            onPress={() => router.push('/settings/notes')}
            style={styles.headerSettingsBtn}
            accessibilityRole="button"
            accessibilityLabel="Notes & Transcripts settings"
          >
            <Ionicons name="settings-outline" size={20} color={theme.colors.accent} />
          </TouchableOpacity>
        </View>
      ),
    });
  }, [navigation, theme]);

  const filteredNotes = useMemo(() => filterNotesByStatus(notes, filter), [notes, filter]);

  const searchPickableEpisodes = useMemo(
    () =>
      createSearcher((ep: Episode) => ({
        title: ep.title,
        author: podcastsById[ep.podcastId]?.title,
      })),
    [podcastsById]
  );

  const pickableEpisodes = useMemo(() => {
    const eligible = episodes.filter(
      (ep) => !ep.isArchived && !podcastsById[ep.podcastId]?.isImportedMedia
    );
    const matching = captureSearch.trim()
      ? searchPickableEpisodes(eligible, captureSearch, { order: 'original' }).map((hit) => hit.item)
      : eligible;
    return matching
      .sort((a, b) => {
        // Prioritize recently played/in-progress episodes first
        const aRecent = a.playedAt || (a.positionMs > 0 ? a.updatedAt || a.addedAt : 0);
        const bRecent = b.playedAt || (b.positionMs > 0 ? b.updatedAt || b.addedAt : 0);
        if (bRecent !== aRecent) return bRecent - aRecent;
        return (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt);
      })
      .slice(0, 60);
  }, [episodes, podcastsById, captureSearch, searchPickableEpisodes]);

  const isSearching = query.trim().length > 0;
  const activeHybridResult = useMemo<HybridSearchResult | null>(() => {
    const trimmed = query.trim();
    if (!trimmed) return null;
    return hybridResult && hybridResult.query === trimmed ? hybridResult : null;
  }, [query, hybridResult]);

  const activeSearchHits = useMemo<NoteSearchHit[]>(() => {
    if (!isSearching) return [];
    if (activeHybridResult && activeHybridResult.mode !== 'local') {
      return activeHybridResult.hits;
    }
    const direct = activeHybridResult?.hits ?? instantLocalHits;
    return appendRelated(direct, superSearchHits, (hit) => hit.note.id).map((tier) => tier.item);
  }, [isSearching, activeHybridResult, instantLocalHits, superSearchHits]);

  const activeAllTopics = useMemo<string[]>(() => {
    if (!isSearching) return [];
    if (
      activeHybridResult?.allTopicsCovered &&
      activeHybridResult.allTopicsCovered.length > 0
    ) {
      return activeHybridResult.allTopicsCovered;
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const h of activeSearchHits) {
      for (const t of h.topicsCovered ?? []) {
        const key = t.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.push(t);
        }
      }
    }
    return out.slice(0, 12);
  }, [isSearching, hybridResult, query, activeSearchHits]);

  const renderSearchHitCard = ({ item }: { item: NoteSearchHit }) => {
    const note = item.note;
    const dateLabel = formatRelativeDate(note.listenedAt || note.publishedAt || note.createdAt);

    return (
      <View
        style={[
          styles.noteCard,
          {
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <TouchableOpacity
          activeOpacity={0.75}
          onPress={() => router.push(`/note/${encodeURIComponent(note.id)}`)}
          accessibilityRole="button"
          accessibilityLabel={`${noteRowLabel(note.podcastTitle, note.status, note.episodeTitle)}, ${item.matchReason}`}
          style={styles.cardTopRow}
        >
          <PodcastArtwork
            uri={note.artworkUrl}
            title={note.podcastTitle}
            size={54}
            radius={8}
            theme={theme}
          />
          <View style={styles.cardMetaCol}>
            <Text
              numberOfLines={1}
              style={[styles.podcastLabel, { color: theme.colors.accent }]}
            >
              {note.podcastTitle}
            </Text>
            <Text
              numberOfLines={2}
              style={[styles.episodeTitle, { color: theme.colors.text }]}
            >
              {note.episodeTitle}
            </Text>
            <View style={styles.metaPillRow}>
              {dateLabel ? (
                <Text style={[styles.dateText, { color: theme.colors.textSecondary }]}>
                  {dateLabel}
                </Text>
              ) : null}
              <View
                style={[
                  styles.matchBadge,
                  {
                    backgroundColor:
                      item.source === 'ai_rerank'
                        ? theme.colors.accentSubtle
                        : theme.colors.surfaceElevated,
                  },
                ]}
              >
                <Ionicons
                  name={item.source === 'ai_rerank' ? 'sparkles' : 'search'}
                  size={11}
                  color={theme.colors.accent}
                />
                <Text
                  numberOfLines={1}
                  style={[styles.matchBadgeText, { color: theme.colors.accent }]}
                >
                  {item.matchReason}
                </Text>
              </View>
            </View>
          </View>
        </TouchableOpacity>

        {item.topicsCovered && item.topicsCovered.length > 0 ? (
          <View style={styles.topicsWrap}>
            {item.topicsCovered.slice(0, 6).map((topic, idx) => (
              <View
                key={`${note.episodeKey}-topic-${idx}`}
                style={[
                  styles.topicPill,
                  {
                    backgroundColor: theme.colors.accentSubtle,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.topicPillText, { color: theme.colors.accent }]}
                >
                  {topic}
                </Text>
              </View>
            ))}
          </View>
        ) : null}

        {item.matchedQuote && !(item.clips && item.clips.length > 0) ? (
          <View
            style={[
              styles.quoteSnippetBox,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderLeftColor: theme.colors.accent,
              },
            ]}
          >
            {item.bestTimestampSec !== undefined ? (
              <TouchableOpacity
                onPress={() => handlePlayOrRedownload(note, 'play', item.bestTimestampSec)}
                style={[
                  styles.tsInlinePill,
                  { backgroundColor: theme.colors.accentSubtle },
                ]}
              >
                <Ionicons name="play" size={10} color={theme.colors.accent} />
                <Text style={[styles.tsInlineText, { color: theme.colors.accent }]}>
                  {formatTimestampSec(item.bestTimestampSec)}
                </Text>
              </TouchableOpacity>
            ) : null}
            <Text
              numberOfLines={3}
              style={[styles.quoteSnippetText, { color: theme.colors.text }]}
            >
              “{item.matchedQuote}”
            </Text>
          </View>
        ) : null}

        {/* Playable & Exportable Audio Clips Section */}
        {item.clips && item.clips.length > 0 ? (
          <View
            style={[
              styles.clipsSection,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <View style={styles.clipsHeaderRow}>
              <Ionicons name="cut-outline" size={14} color={theme.colors.accent} />
              <Text style={[styles.clipsHeaderText, { color: theme.colors.text }]}>
                Audio Clips ({item.clips.length})
              </Text>
            </View>

            {item.clips.slice(0, 5).map((clip, cIdx) => {
              const clipKey = `${note.episodeKey}:${clip.startSec}-${clip.endSec}`;
              const isExporting = exportingClipKey === clipKey;
              return (
                <View
                  key={`${clipKey}-${cIdx}`}
                  style={[
                    styles.clipRowCard,
                    cIdx > 0 && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: theme.colors.separator,
                      paddingTop: 8,
                    },
                  ]}
                >
                  <View style={styles.clipTopActions}>
                    <TouchableOpacity
                      onPress={() => handlePlayClip(note, clip)}
                      style={[
                        styles.clipPlayPill,
                        { backgroundColor: theme.colors.accent },
                      ]}
                    >
                      <Ionicons name="play" size={11} color={theme.colors.accentText} />
                      <Text
                        style={[
                          styles.clipPlayPillText,
                          { color: theme.colors.accentText },
                        ]}
                      >
                        {formatTimestampSec(clip.startSec)} –{' '}
                        {formatTimestampSec(clip.endSec)}
                      </Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      disabled={isExporting}
                      onPress={() => handleShareClipMp3(note, clip)}
                      style={[
                        styles.clipShareBtn,
                        {
                          backgroundColor: theme.colors.surface,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      {isExporting ? (
                        <ActivityIndicator size={12} color={theme.colors.accent} />
                      ) : (
                        <Ionicons
                          name="share-outline"
                          size={13}
                          color={theme.colors.accent}
                        />
                      )}
                      <Text style={[styles.clipShareText, { color: theme.colors.text }]}>
                        {isExporting ? 'Trimming…' : 'Share Clip (.mp3)'}
                      </Text>
                    </TouchableOpacity>
                  </View>

                  {clip.title ? (
                    <Text
                      numberOfLines={1}
                      style={[styles.clipTitleText, { color: theme.colors.text }]}
                    >
                      {clip.title}
                    </Text>
                  ) : null}

                  {clip.quote ? (
                    <Text
                      numberOfLines={3}
                      style={[styles.clipQuoteText, { color: theme.colors.textSecondary }]}
                    >
                      “{clip.quote}”
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Search Result Direct Actions: View Notes | View Transcript | Play / Redownload MP3 */}
        <View style={styles.hitActionsRow}>
          <TouchableOpacity
            onPress={() => router.push(`/note/${encodeURIComponent(note.id)}`)}
            style={[
              styles.hitActionBtn,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Ionicons name="document-text-outline" size={14} color={theme.colors.accent} />
            <Text style={[styles.hitActionText, { color: theme.colors.text }]}>Notes</Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => {
              const tParam =
                item.bestTimestampSec !== undefined ? `&t=${item.bestTimestampSec}` : '';
              router.push(`/note/${encodeURIComponent(note.id)}?tab=transcript${tParam}`);
            }}
            style={[
              styles.hitActionBtn,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Ionicons name="chatbox-ellipses-outline" size={14} color={theme.colors.accent} />
            <Text style={[styles.hitActionText, { color: theme.colors.text }]}>
              Transcript
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() =>
              handlePlayOrRedownload(note, 'play', item.bestTimestampSec)
            }
            style={[
              styles.hitActionBtn,
              {
                backgroundColor: theme.colors.accent,
                borderColor: theme.colors.accent,
              },
            ]}
          >
            <Ionicons name="play" size={14} color={theme.colors.accentText} />
            <Text
              style={[
                styles.hitActionText,
                { color: theme.colors.accentText, fontWeight: '700' },
              ]}
            >
              Play
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => handlePlayOrRedownload(note, 'download')}
            style={[
              styles.hitIconOnlyBtn,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
              },
            ]}
            accessibilityLabel="Redownload MP3"
          >
            <Ionicons name="cloud-download-outline" size={16} color={theme.colors.accent} />
          </TouchableOpacity>
        </View>
      </View>
    );
  };

  const retryFailedNote = (item: EpisodeNote) => {
    const retryAfterCostCheck = async () => {
      if (!(await confirmNotesCaptureCost(item))) return;
      await retryNote(item.episodeKey);
    };
    retryAfterCostCheck().catch((err) => {
      if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
        setCreditsSuggestedUsd(undefined);
        setCreditsModalVisible(true);
      } else {
        Alert.alert('Retry Failed', err instanceof Error ? err.message : String(err));
      }
    });
  };

  const exportNoteMarkdown = (item: EpisodeNote) => {
    exportNoteToObsidian(item).catch((err) =>
      Alert.alert('Export Error', err instanceof Error ? err.message : String(err))
    );
  };

  // The card is one VoiceOver element, so its inner Retry / Export buttons are also actions.
  const handleNoteCardAction = (item: EpisodeNote, event: AccessibilityActionEvent) => {
    if (event.nativeEvent.actionName === NOTE_RETRY_ACTION.name) retryFailedNote(item);
    if (event.nativeEvent.actionName === NOTE_EXPORT_ACTION.name) exportNoteMarkdown(item);
  };

  const renderNoteCard = ({ item }: { item: EpisodeNote }) => {
    const dateLabel = formatRelativeDate(item.listenedAt || item.publishedAt || item.createdAt);
    const bmCount = bookmarksMap[item.episodeKey]?.length ?? 0;

    return (
      <TouchableOpacity
        activeOpacity={0.75}
        onPress={() => router.push(`/note/${encodeURIComponent(item.id)}`)}
        accessibilityRole="button"
        accessibilityLabel={noteRowLabel(
          item.podcastTitle,
          item.status,
          item.episodeTitle,
          item.status === 'failed' ? noteFailureText(item) : undefined
        )}
        accessibilityActions={noteCardActions(item.status)}
        onAccessibilityAction={(event) => handleNoteCardAction(item, event)}
        style={[
          styles.noteCard,
          {
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.cardTopRow}>
          <PodcastArtwork
            uri={item.artworkUrl}
            title={item.podcastTitle}
            size={56}
            radius={8}
            theme={theme}
          />
          <View style={styles.cardMetaCol}>
            <View style={styles.titleStatusRow}>
              <Text
                numberOfLines={1}
                style={[styles.podcastLabel, { color: theme.colors.accent, flex: 1 }]}
              >
                {item.podcastTitle}
              </Text>
              <StatusPill note={item} theme={theme} />
            </View>

            <Text
              numberOfLines={2}
              style={[styles.episodeTitle, { color: theme.colors.text }]}
            >
              {item.episodeTitle}
            </Text>

            <Text style={[styles.dateText, { color: theme.colors.textSecondary }]}>
              {[
                dateLabel,
                item.durationSec > 0 ? formatDurationCompact(item.durationSec * 1000) : '',
                item.status === 'ready' && item.highlights.length > 0
                  ? `${item.highlights.length} highlights`
                  : '',
                bmCount > 0 ? `${bmCount} bookmark${bmCount === 1 ? '' : 's'}` : '',
              ]
                .filter(Boolean)
                .join(' • ')}
            </Text>
          </View>
        </View>

        {item.status === 'ready' && item.summary ? (
          <Text
            numberOfLines={2}
            style={[styles.summaryPreview, { color: theme.colors.textSecondary }]}
          >
            {item.summary}
          </Text>
        ) : null}

        {item.status === 'failed' ? (
          <View style={styles.failedFooter}>
            <Text
              numberOfLines={2}
              style={[styles.failedText, { color: theme.colors.destructive, flex: 1 }]}
            >
              {noteFailureText(item)}
            </Text>
            <TouchableOpacity
              onPress={(e) => {
                e.stopPropagation();
                retryFailedNote(item);
              }}
              accessibilityRole="button"
              accessibilityLabel={`Retry notes for ${item.episodeTitle}`}
              style={[styles.retryPill, { backgroundColor: theme.colors.accent }]}
            >
              <Text style={{ color: theme.colors.accentText, fontSize: 12, fontWeight: '700' }}>
                Retry
              </Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {item.status === 'ready' ? (
          <View style={styles.cardFooterRow}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              {item.costMicros !== undefined && item.costMicros > 0 ? (
                <Text style={[styles.microTag, { color: theme.colors.textTertiary }]}>
                  {formatUsdFromMicros(item.costMicros, { showSubCent: true })}
                </Text>
              ) : (
                <Text style={[styles.microTag, { color: theme.colors.textTertiary }]}>
                  Ready
                </Text>
              )}
            </View>
            <TouchableOpacity
              onPress={(e) => {
                e.stopPropagation();
                exportNoteMarkdown(item);
              }}
              accessibilityRole="button"
              accessibilityLabel={`Export ${item.episodeTitle} as Markdown`}
              hitSlop={8}
              style={styles.quickExportLink}
            >
              <Ionicons name="share-outline" size={14} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                Obsidian / .md
              </Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </TouchableOpacity>
    );
  };

  const aiPill = describeAiSearchPill(preferences.aiSearchEnabled, hasCredits);
  const filterChips: Array<{ id: NotesFilter; name: string; count: number }> = [
    { id: 'all', name: 'All', count: counts.all },
    { id: 'ready', name: 'Ready', count: counts.ready },
    { id: 'processing', name: 'Processing', count: counts.processing },
    // Shown while failed notes exist, and while selected so the filter is never stranded.
    ...(counts.failed > 0 || filter === 'failed'
      ? [{ id: 'failed' as const, name: 'Failed', count: counts.failed }]
      : []),
  ];

  const renderEstimateRetry = (message: string, color: string) => (
    <View style={styles.dialogLoading}>
      <Text style={[styles.estimateErrorText, { color }]}>{message}</Text>
      <TouchableOpacity
        onPress={() => {
          openBackfillPrompt().catch(() => {});
        }}
        style={[styles.estimateRetryBtn, { borderColor: theme.colors.border }]}
        accessibilityRole="button"
        accessibilityLabel="Retry cost estimate"
      >
        <Text style={{ color: theme.colors.accent, fontWeight: '700' }}>Retry</Text>
      </TouchableOpacity>
    </View>
  );

  const listHeader = (
    <View style={styles.headerStack}>
      {/* LLM-Enhanced Natural-Language Search Bar */}
      <View
        style={[
          styles.searchBarWrap,
          {
            backgroundColor: theme.colors.surface,
            borderColor: isSearching ? theme.colors.accent : theme.colors.border,
          },
        ]}
      >
        <Ionicons
          name={preferences.aiSearchEnabled && hasCredits ? 'sparkles' : 'search'}
          size={17}
          color={theme.colors.accent}
        />
        <TextInput
          value={query}
          onChangeText={handleQueryEdit}
          onSubmitEditing={() => searchScheduler.submit(query, startHybridSearch)}
          returnKeyType="search"
          placeholder="Search"
          accessibilityLabel="Search notes and transcripts"
          placeholderTextColor={theme.colors.textTertiary}
          style={[styles.searchInput, { color: theme.colors.text }]}
        />
        {isAiSearching ? (
          <ActivityIndicator size="small" color={theme.colors.accent} />
        ) : query.length > 0 ? (
          <TouchableOpacity
            onPress={() => handleQueryEdit('')}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Clear search"
          >
            <Ionicons name="close-circle" size={18} color={theme.colors.textTertiary} />
          </TouchableOpacity>
        ) : null}

        <VoiceSearchButton onTranscript={handleVoiceTranscript} size={30} />

        <TouchableOpacity
          onPress={() => {
            const nextVal = !preferences.aiSearchEnabled;
            updatePreferences({ aiSearchEnabled: nextVal }).catch(() => {});
            hapticSelection();
          }}
          style={[
            styles.aiTogglePill,
            {
              backgroundColor:
                aiPill.state === 'on' ? theme.colors.accentSubtle : theme.colors.surfaceElevated,
              borderColor:
                aiPill.state === 'on'
                  ? theme.colors.accent
                  : aiPill.state === 'needs_credits'
                    ? theme.colors.warning
                    : theme.colors.border,
            },
          ]}
          accessibilityRole="switch"
          accessibilityState={{ checked: preferences.aiSearchEnabled }}
          accessibilityLabel={aiPill.accessibilityLabel}
        >
          <Text
            style={[
              styles.aiToggleText,
              {
                color:
                  aiPill.state === 'on'
                    ? theme.colors.accent
                    : aiPill.state === 'needs_credits'
                      ? theme.colors.warning
                      : theme.colors.textSecondary,
              },
            ]}
          >
            {aiPill.label}
          </Text>
        </TouchableOpacity>
      </View>

      {/* The one credits entry point: balance and Add Credits */}
      <TouchableOpacity
        activeOpacity={0.8}
        onPress={() => {
          setCreditsSuggestedUsd(undefined);
          setCreditsModalVisible(true);
        }}
        accessibilityRole="button"
        accessibilityLabel={
          hasCredits
            ? `${formatUsdFromMicros(wallet.balanceMicros)} credits remaining. Add credits`
            : 'Add credits'
        }
        style={[
          styles.creditStrip,
          {
            backgroundColor: hasCredits ? '#0D2B1D' : theme.colors.surface,
            borderColor: hasCredits ? '#1E4D36' : theme.colors.border,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            styles.creditStripNotice,
            {
              color: hasCredits ? '#F2F7F4' : theme.colors.textSecondary,
              fontWeight: hasCredits ? '600' : '500',
            },
          ]}
        >
          {hasCredits
            ? `${formatUsdFromMicros(wallet.balanceMicros)} credits remaining${
                isPollingJobs ? ' • Syncing…' : ''
              }`
            : 'Add credits to start transcribing'}
        </Text>
        <View
          style={[
            styles.creditStripCta,
            {
              backgroundColor: hasCredits ? '#1DB954' : theme.colors.accent,
            },
          ]}
        >
          <Text
            style={{
              color: hasCredits ? '#061A0E' : theme.colors.accentText,
              fontSize: 12,
              fontWeight: '700',
            }}
          >
            Add Credits
          </Text>
        </View>
      </TouchableOpacity>

      {/* Queued episodes stay reachable after "Not Now" or a restart */}
      {!isSearching && counts.pendingBackfill > 0 ? (
        <TouchableOpacity
          activeOpacity={0.8}
          onPress={() => {
            openBackfillPrompt().catch(() => {});
          }}
          style={[
            styles.queuedBanner,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.warning },
          ]}
          accessibilityRole="button"
          accessibilityLabel={`Review ${counts.pendingBackfill} queued episode${
            counts.pendingBackfill === 1 ? '' : 's'
          }`}
        >
          <Ionicons name="time-outline" size={16} color={theme.colors.warning} />
          <Text style={[styles.queuedBannerText, { color: theme.colors.text }]}>
            {counts.pendingBackfill} episode{counts.pendingBackfill === 1 ? '' : 's'} waiting
            for notes
          </Text>
          <Text style={[styles.queuedBannerAction, { color: theme.colors.accent }]}>Review</Text>
        </TouchableOpacity>
      ) : null}

      {/* AI Search Answer Card & Cross-Episode Topics Covered (strictly gated on active query) */}
      {isSearching && (activeHybridResult?.aiAnswer || activeAllTopics.length > 0) ? (
        <View
          style={[
            styles.aiAnswerCard,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.accent,
            },
          ]}
        >
          {activeHybridResult?.aiAnswer ? (
            <>
              <View style={styles.aiAnswerHeader}>
                <Ionicons name="sparkles" size={15} color={theme.colors.accent} />
                <Text style={[styles.aiAnswerHeading, { color: theme.colors.accent }]}>
                  AI Search Summary
                </Text>
                {activeHybridResult.dateRangeLabel ? (
                  <View
                    style={[
                      styles.dateChip,
                      { backgroundColor: theme.colors.accentSubtle },
                    ]}
                  >
                    <Text style={[styles.dateChipText, { color: theme.colors.accent }]}>
                      {activeHybridResult.dateRangeLabel}
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text style={[styles.aiAnswerBody, { color: theme.colors.text }]}>
                {activeHybridResult.aiAnswer}
              </Text>
            </>
          ) : null}

          {activeAllTopics.length > 0 ? (
            <View style={{ gap: 6, marginTop: activeHybridResult?.aiAnswer ? 6 : 0 }}>
              <Text style={[styles.allTopicsLabel, { color: theme.colors.textSecondary }]}>
                TOPICS COVERED ACROSS MATCHES
              </Text>
              <View style={styles.topicsWrap}>
                {activeAllTopics.map((topic, idx) => (
                  <View
                    key={`all-topic-${idx}`}
                    style={[
                      styles.topicPill,
                      {
                        backgroundColor: theme.colors.accentSubtle,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={[styles.topicPillText, { color: theme.colors.accent }]}>
                      {topic}
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Filter Chips & Bulk Export All (.md) (when browsing) */}
      {!isSearching ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipsRow}
        >
          {filterChips.map((chip) => {
            const active = filter === chip.id;
            return (
              <TouchableOpacity
                key={chip.id}
                onPress={() => setFilter(chip.id)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                accessibilityLabel={`Show ${chip.name.toLowerCase()} notes, ${chip.count}`}
                style={[
                  styles.filterChip,
                  {
                    backgroundColor: active
                      ? theme.colors.accent
                      : theme.colors.surface,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.filterChipText,
                    {
                      color: active ? theme.colors.accentText : theme.colors.text,
                      fontWeight: active ? '700' : '500',
                    },
                  ]}
                >
                  {`${chip.name} (${chip.count})`}
                </Text>
              </TouchableOpacity>
            );
          })}

          <TouchableOpacity
            onPress={handleExportAll}
            disabled={exportingAll || counts.ready === 0}
            accessibilityRole="button"
            accessibilityLabel="Export all notes as Markdown"
            accessibilityState={{
              disabled: exportingAll || counts.ready === 0,
              busy: exportingAll,
            }}
            style={[
              styles.filterChip,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
                opacity: counts.ready === 0 ? 0.5 : 1,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 5,
              },
            ]}
          >
            {exportingAll ? (
              <ActivityIndicator size="small" color={theme.colors.accent} />
            ) : (
              <Ionicons name="download-outline" size={14} color={theme.colors.accent} />
            )}
            <Text style={[styles.filterChipText, { color: theme.colors.accent, fontWeight: '600' }]}>
              Export All (.md)
            </Text>
          </TouchableOpacity>
        </ScrollView>
      ) : (
        <View style={styles.searchMetaBar}>
          <Text style={[styles.searchMetaText, { color: theme.colors.textSecondary }]}>
            {activeSearchHits.length} matching note{activeSearchHits.length === 1 ? '' : 's'}
            {activeHybridResult?.mode === 'ai_enhanced'
              ? ' • AI reranked'
              : ' • Instant on-device search'}
          </Text>
        </View>
      )}
    </View>
  );

  return (
    <View
      style={[
        styles.root,
        { backgroundColor: theme.colors.groupedBackground },
        horizontalSafePadding(insets),
      ]}
    >
      {isSearching ? (
        <FlatList
          data={activeSearchHits}
          keyExtractor={(item) => item.note.episodeKey}
          renderItem={renderSearchHitCard}
          ListHeaderComponent={listHeader}
          contentContainerStyle={[styles.listContent, READABLE_COLUMN]}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            <View style={styles.emptyWrap}>
              <Ionicons name="search-outline" size={34} color={theme.colors.textTertiary} />
              <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                No matching notes found
              </Text>
              <Text style={[styles.emptySub, { color: theme.colors.textSecondary }]}>
                Try different keywords or a broader date phrase like “last year” or “in 2025”.
              </Text>
            </View>
          }
        />
      ) : (
        <FlatList
          data={filteredNotes}
          keyExtractor={(item) => item.episodeKey}
          renderItem={renderNoteCard}
          ListHeaderComponent={listHeader}
          contentContainerStyle={[styles.listContent, READABLE_COLUMN]}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={handlePullRefresh}
              tintColor={theme.colors.accent}
            />
          }
          ListEmptyComponent={
            !initialized ? (
              <View style={styles.emptyWrap}>
                <ActivityIndicator color={theme.colors.accent} />
              </View>
            ) : (
              <View style={styles.emptyWrap}>
                <View
                  style={[
                    styles.emptyIconCircle,
                    { backgroundColor: theme.colors.accentSubtle },
                  ]}
                >
                  <Ionicons name="document-text-outline" size={32} color={theme.colors.accent} />
                </View>
                <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                  {filter === 'all'
                    ? 'Podcast Notes & Transcripts'
                    : `No ${filter} notes yet`}
                </Text>
                <Text style={[styles.emptySub, { color: theme.colors.textSecondary }]}>
                  {filter === 'all'
                    ? 'Capture any public episode for searchable transcripts, timestamped highlights, books & links, and Obsidian-ready .md files kept on your device. To get notes as you listen, turn on Automatic Notes in Notes settings.'
                    : 'Switch to All or capture an episode to get started.'}
                </Text>
                <View style={styles.emptyActionsRow}>
                  <TouchableOpacity
                    onPress={() => setCapturePickerVisible(true)}
                    style={[
                      styles.emptyPrimaryBtn,
                      { backgroundColor: theme.colors.accent },
                    ]}
                  >
                    <Ionicons name="add" size={18} color={theme.colors.accentText} />
                      <Text
                        style={{
                          color: theme.colors.accentText,
                          fontWeight: '700',
                          fontSize: 14,
                        }}
                      >
                        Capture Episode
                      </Text>
                    </TouchableOpacity>
                </View>
              </View>
            )
          }
        />
      )}

      {/* Pay-As-You-Go Credits Modal */}
      <NotesCreditsModal
        visible={creditsModalVisible}
        theme={theme}
        suggestedUsd={creditsSuggestedUsd}
        onClose={closeCreditsModal}
        onTopupCompleted={handleTopupCompleted}
        onDismissed={handleCreditsDismissed}
      />

      {/* Automatic Post-Top-Up Queued Episodes Prompt Modal */}
      <Modal
        visible={backfillModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!runningBackfill) setBackfillModalVisible(false);
        }}
      >
        <Pressable
          style={styles.modalBackdrop}
          onPress={() => !runningBackfill && setBackfillModalVisible(false)}
        >
          <Pressable
            style={[
              styles.backfillDialog,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
                ...horizontalSafePadding(insets, BACKFILL_DIALOG_PADDING),
                paddingBottom: Math.max(18, insets.bottom + 8),
              },
            ]}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={styles.dialogHeaderRow}>
              <Text style={[styles.dialogTitle, { color: theme.colors.text }]}>
                Process {counts.pendingBackfill} Queued Episode
                {counts.pendingBackfill === 1 ? '' : 's'}?
              </Text>
              <TouchableOpacity
                disabled={runningBackfill}
                onPress={() => setBackfillModalVisible(false)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Not now, keep episodes queued"
                accessibilityState={{ disabled: runningBackfill }}
              >
                <Ionicons name="close" size={22} color={theme.colors.textSecondary} />
              </TouchableOpacity>
            </View>

            <Text style={[styles.dialogSub, { color: theme.colors.textSecondary }]}>
              {counts.pendingBackfill} episode{counts.pendingBackfill === 1 ? ' is' : 's are'}{' '}
              waiting for notes from when your balance was $0.00.
            </Text>

            {estimatingBackfill ? (
              <View style={styles.dialogLoading}>
                <ActivityIndicator color={theme.colors.accent} />
                <Text style={{ color: theme.colors.textSecondary, marginTop: 8, fontSize: 13 }}>
                  Calculating your cost…
                </Text>
              </View>
            ) : backfillEstimate ? (
              <View
                style={[
                  styles.estimateCard,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.estimateRow}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5 }}>
                    Estimated Total Charge
                  </Text>
                  <Text
                    style={{
                      color: theme.colors.text,
                      fontSize: 18,
                      fontWeight: '800',
                      fontVariant: ['tabular-nums'],
                    }}
                  >
                    ~{formatUsdFromMicros(backfillEstimate.totalEstimatedMicros, { showSubCent: true })}
                  </Text>
                </View>

                <View style={styles.estimateRow}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                    Episodes to process
                  </Text>
                  <Text style={{ color: theme.colors.text, fontWeight: '600', fontSize: 13 }}>
                    {backfillEstimate.cachedCount + backfillEstimate.freshCount} episode
                    {backfillEstimate.cachedCount + backfillEstimate.freshCount === 1 ? '' : 's'}
                  </Text>
                </View>

                <View style={styles.estimateRow}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                    Your Current Balance
                  </Text>
                  <Text
                    style={{
                      color:
                        wallet.balanceMicros >= backfillEstimate.totalEstimatedMicros
                          ? theme.colors.accent
                          : theme.colors.warning,
                      fontWeight: '700',
                      fontSize: 13,
                    }}
                  >
                    {formatUsdFromMicros(wallet.balanceMicros)}
                  </Text>
                </View>
              </View>
            ) : backfillEstimateError ? (
              renderEstimateRetry(backfillEstimateError, theme.colors.destructive)
            ) : null}
            {!estimatingBackfill && backfillEstimate?.fallbackError
              ? renderEstimateRetry(ESTIMATE_FALLBACK_NOTICE, theme.colors.warning)
              : null}

            {backfillEstimate &&
            wallet.balanceMicros < backfillEstimate.totalEstimatedMicros ? (
              <TouchableOpacity
                onPress={() => {
                  const neededUsd = Math.max(
                    2,
                    Math.ceil(backfillEstimate.totalEstimatedUsd)
                  );
                  setBackfillModalVisible(false);
                  setCreditsSuggestedUsd(neededUsd);
                  setCreditsModalVisible(true);
                }}
                style={[styles.dialogPrimaryBtn, { backgroundColor: '#1DB954' }]}
              >
                <Ionicons name="flash" size={17} color="#061A0E" />
                <Text style={{ color: '#061A0E', fontWeight: '800', fontSize: 15 }}>
                  Add Credits
                </Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                disabled={estimatingBackfill || runningBackfill || !backfillEstimate}
                onPress={handleConfirmBackfill}
                style={[
                  styles.dialogPrimaryBtn,
                  { backgroundColor: theme.colors.accent },
                ]}
              >
                {runningBackfill ? (
                  <ActivityIndicator size="small" color={theme.colors.accentText} />
                ) : (
                  <Text
                    style={{
                      color: theme.colors.accentText,
                      fontWeight: '800',
                      fontSize: 15,
                    }}
                  >
                    {backfillEstimate
                      ? `Process Queued (~${formatUsdFromMicros(
                          backfillEstimate.totalEstimatedMicros,
                          { showSubCent: true }
                        )})`
                      : 'Process Queued'}
                  </Text>
                )}
              </TouchableOpacity>
            )}

            <View style={styles.dialogSecondaryRow}>
              <TouchableOpacity
                disabled={runningBackfill}
                onPress={() => setBackfillModalVisible(false)}
                style={styles.dialogLinkBtn}
              >
                <Text style={{ color: theme.colors.textSecondary, fontWeight: '600' }}>
                  Not Now
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                disabled={runningBackfill}
                onPress={() => {
                  Alert.alert(
                    'Clear Queued Episodes?',
                    'Remove queued episodes from the list? Your existing ready notes are untouched.',
                    [
                      { text: 'Cancel', style: 'cancel' },
                      {
                        text: 'Clear',
                        style: 'destructive',
                        onPress: () => {
                          dismissPendingBackfill()
                            .then(() => setBackfillModalVisible(false))
                            .catch(() => {});
                        },
                      },
                    ]
                  );
                }}
                style={styles.dialogLinkBtn}
              >
                <Text style={{ color: theme.colors.destructive, fontWeight: '600' }}>
                  Clear Queued
                </Text>
              </TouchableOpacity>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* Capture Episode Picker Modal */}
      <Modal
        visible={capturePickerVisible}
        animationType="slide"
        presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : 'fullScreen'}
        onRequestClose={() => setCapturePickerVisible(false)}
      >
        <View
          style={[
            styles.pickerRoot,
            {
              backgroundColor: theme.colors.background,
              paddingTop: Math.max(insets.top + 12, 20),
              ...horizontalSafePadding(insets),
            },
          ]}
        >
          <View
            style={[
              styles.pickerHeader,
              { borderBottomColor: theme.colors.separator },
            ]}
          >
            <Text style={[styles.pickerTitle, { color: theme.colors.text }]}>
              Capture Episode Notes
            </Text>
            <TouchableOpacity
              onPress={() => setCapturePickerVisible(false)}
              accessibilityRole="button"
              accessibilityLabel="Close episode picker"
            >
              <Text style={{ color: theme.colors.accent, fontSize: 16, fontWeight: '600' }}>
                Close
              </Text>
            </TouchableOpacity>
          </View>

          <View style={styles.pickerSearchWrap}>
            <TextInput
              value={captureSearch}
              onChangeText={setCaptureSearch}
              placeholder="Filter episodes by title or podcast…"
              accessibilityLabel="Filter episodes to capture"
              placeholderTextColor={theme.colors.textTertiary}
              style={[
                styles.pickerSearchInput,
                {
                  color: theme.colors.text,
                  backgroundColor: theme.colors.surfaceElevated,
                  borderColor: theme.colors.border,
                },
              ]}
            />
          </View>

          <FlatList
            data={pickableEpisodes}
            keyExtractor={(ep) => ep.id}
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom + 24, 32) }}
            ListEmptyComponent={
              <View style={styles.emptyWrap}>
                <Text style={{ color: theme.colors.textSecondary }}>
                  Subscribe to a podcast first to capture episode notes.
                </Text>
              </View>
            }
            renderItem={({ item: ep }) => {
              const pod = podcastsById[ep.podcastId];
              const busy = capturingEpisodeId === ep.id;
              return (
                <TouchableOpacity
                  disabled={busy}
                  onPress={() => handleCaptureSelectedEpisode(ep.id)}
                  style={[
                    styles.pickerRow,
                    { borderBottomColor: theme.colors.separator },
                  ]}
                >
                  <PodcastArtwork
                    uri={ep.artworkUrl || pod?.artworkUrl}
                    title={pod?.title ?? ep.title}
                    size={46}
                    radius={7}
                    theme={theme}
                  />
                  <View style={{ flex: 1, marginLeft: 10 }}>
                    <Text
                      numberOfLines={1}
                      style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}
                    >
                      {pod?.title || 'Podcast'}
                    </Text>
                    <Text
                      numberOfLines={2}
                      style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}
                    >
                      {ep.title}
                    </Text>
                  </View>
                  {busy ? (
                    <ActivityIndicator color={theme.colors.accent} size="small" />
                  ) : (
                    <Ionicons
                      name="sparkles-outline"
                      size={20}
                      color={theme.colors.accent}
                    />
                  )}
                </TouchableOpacity>
              );
            }}
          />
        </View>
      </Modal>
    </View>
  );
}

function StatusPill({
  note,
  theme,
}: {
  note: EpisodeNote;
  theme: ReturnType<typeof usePineTheme>;
}) {
  if (note.status === 'ready') {
    return (
      <View style={[styles.statusPill, { backgroundColor: theme.colors.accentSubtle }]}>
        <Ionicons name="checkmark-circle" size={12} color={theme.colors.accent} />
        <Text style={[styles.statusPillText, { color: theme.colors.accent }]}>Ready</Text>
      </View>
    );
  }
  if (note.status === 'queued' || note.status === 'processing') {
    return (
      <View style={[styles.statusPill, { backgroundColor: theme.colors.surfaceElevated }]}>
        <ActivityIndicator size={10} color={theme.colors.accent} />
        <Text style={[styles.statusPillText, { color: theme.colors.accent }]}>
          {note.status === 'processing' ? 'Transcribing…' : 'Queued'}
        </Text>
      </View>
    );
  }
  if (note.status === 'pending_backfill') {
    return (
      <View style={[styles.statusPill, { backgroundColor: theme.colors.surfaceElevated }]}>
        <Ionicons name="time-outline" size={12} color={theme.colors.warning} />
        <Text style={[styles.statusPillText, { color: theme.colors.warning }]}>
          Queued
        </Text>
      </View>
    );
  }
  return (
    <View style={[styles.statusPill, { backgroundColor: theme.colors.surfaceElevated }]}>
      <Ionicons name="alert-circle-outline" size={12} color={theme.colors.destructive} />
      <Text style={[styles.statusPillText, { color: theme.colors.destructive }]}>Failed</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  headerBtnLeft: { paddingHorizontal: 10, paddingVertical: 4 },
  headerRightRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginRight: 10,
  },
  headerSettingsBtn: {
    padding: 4,
  },
  listContent: {
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 40,
    gap: 10,
  },
  headerStack: {
    gap: 10,
    marginBottom: 4,
  },
  searchBarWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    height: 44,
    borderRadius: 12,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontSize: 14.5,
    paddingVertical: 6,
  },
  aiTogglePill: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
  },
  aiToggleText: {
    fontSize: 11.5,
    fontWeight: '800',
  },
  creditStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  creditStripNotice: {
    flex: 1,
    fontSize: 13,
  },
  creditStripCta: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  aiAnswerCard: {
    padding: 13,
    borderRadius: 12,
    borderWidth: 1,
    gap: 6,
  },
  aiAnswerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  aiAnswerHeading: { fontSize: 12.5, fontWeight: '800', flex: 1 },
  aiAnswerBody: { fontSize: 13.5, lineHeight: 19 },
  dateChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  dateChipText: { fontSize: 11, fontWeight: '700' },
  estimateErrorText: { fontSize: 13.5, textAlign: 'center' },
  estimateRetryBtn: {
    marginTop: 10,
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  queuedBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  queuedBannerText: { flex: 1, fontSize: 13, fontWeight: '500' },
  queuedBannerAction: { fontSize: 13, fontWeight: '700' },
  chipsRow: {
    flexDirection: 'row',
    gap: 8,
    paddingVertical: 2,
  },
  filterChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  filterChipText: { fontSize: 12.5 },
  searchMetaBar: {
    paddingHorizontal: 2,
  },
  searchMetaText: { fontSize: 12, fontWeight: '600' },
  noteCard: {
    borderRadius: 13,
    padding: 13,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 9,
  },
  cardTopRow: {
    flexDirection: 'row',
    gap: 11,
  },
  cardMetaCol: {
    flex: 1,
    gap: 3,
  },
  titleStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  podcastLabel: {
    fontSize: 12,
    fontWeight: '700',
  },
  episodeTitle: {
    fontSize: 15,
    fontWeight: '700',
    lineHeight: 20,
  },
  dateText: {
    fontSize: 11.5,
  },
  summaryPreview: {
    fontSize: 13,
    lineHeight: 18,
  },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2.5,
    borderRadius: 999,
  },
  statusPillText: {
    fontSize: 11,
    fontWeight: '700',
  },
  metaPillRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 2,
  },
  matchBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
    maxWidth: '100%',
  },
  matchBadgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
  quoteSnippetBox: {
    borderLeftWidth: 3,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  tsInlinePill: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2.5,
    borderRadius: 6,
  },
  tsInlineText: {
    fontSize: 11.5,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  quoteSnippetText: {
    fontSize: 13,
    lineHeight: 18,
    fontStyle: 'italic',
  },
  hitActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  hitActionBtn: {
    flex: 1,
    height: 34,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingHorizontal: 8,
  },
  hitActionText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  hitIconOnlyBtn: {
    width: 34,
    height: 34,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardFooterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 2,
  },
  microTag: { fontSize: 11 },
  quickExportLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  failedFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  failedText: { fontSize: 12, lineHeight: 16 },
  retryPill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
  },
  emptyWrap: {
    alignItems: 'center',
    paddingHorizontal: 26,
    paddingVertical: 42,
    gap: 10,
  },
  emptyIconCircle: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '700',
    textAlign: 'center',
  },
  emptySub: {
    fontSize: 13.5,
    lineHeight: 19,
    textAlign: 'center',
  },
  emptyActionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 8,
  },
  emptyPrimaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    height: 40,
    borderRadius: 10,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    justifyContent: 'flex-end',
  },
  backfillDialog: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    padding: BACKFILL_DIALOG_PADDING,
    gap: 12,
  },
  dialogHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  dialogTitle: { fontSize: 18, fontWeight: '800' },
  dialogSub: { fontSize: 13.5, lineHeight: 19 },
  dialogLoading: {
    alignItems: 'center',
    paddingVertical: 20,
  },
  estimateCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  estimateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  dialogPrimaryBtn: {
    height: 46,
    borderRadius: 11,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  dialogSecondaryRow: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    paddingTop: 4,
  },
  dialogLinkBtn: {
    paddingVertical: 8,
    paddingHorizontal: 14,
  },
  pickerRoot: { flex: 1 },
  pickerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  pickerTitle: { fontSize: 17, fontWeight: '700' },
  pickerSearchWrap: { padding: 12 },
  pickerSearchInput: {
    height: 40,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  pickerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  allTopicsLabel: {
    fontSize: 10.5,
    fontWeight: '700',
    letterSpacing: 0.4,
  },
  topicsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  topicPill: {
    paddingHorizontal: 9,
    paddingVertical: 3.5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  topicPillText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  clipsSection: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    gap: 8,
  },
  clipsHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  clipsHeaderText: {
    fontSize: 12.5,
    fontWeight: '800',
  },
  clipRowCard: {
    gap: 5,
  },
  clipTopActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    flexWrap: 'wrap',
  },
  clipPlayPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
  },
  clipPlayPillText: {
    fontSize: 12,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  clipShareBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  clipShareText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  clipTitleText: {
    fontSize: 13,
    fontWeight: '700',
  },
  clipQuoteText: {
    fontSize: 12.5,
    lineHeight: 17.5,
    fontStyle: 'italic',
  },
});

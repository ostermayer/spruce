import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityActionEvent,
  AccessibilityActionInfo,
  ActivityIndicator,
  Alert,
  FlatList,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { type Edge, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar, useVerticalBarEdgeIOS } from 'expo-status-bar';
import { router, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import Slider from '@react-native-community/slider';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { VideoAirPlayButton } from 'expo-video';
import {
  addSystemVolumeListener,
  getNativeAirPlayRoutePickerView,
  getNativeSystemVolumeView,
  getSystemVolume,
  hasNativeSystemVolumeModule,
  setSystemVolume,
} from '../../modules/pine-system-volume';
import { selectPodcastsById, usePineStore } from '../store/usePineStore';
import { getAccentTintOption, usePineTheme } from '../theme/theme';
import {
  resolveEpisodeArtwork,
  resolvePodcastArtwork,
} from '../engine/utils/artwork';
import { hapticImpact } from '../engine/utils/haptics';
import {
  AUDIO_MAX_SPEED,
  AUDIO_MIN_SPEED,
  Chapter,
  EpisodeBookmark,
  SmartSkipMode,
  VIDEO_MAX_SPEED,
} from '../models/types';
import { PodcastArtwork } from '../components/PodcastArtwork';
import { AdjustableControl } from '../components/AdjustableControl';
import { useArchivePlaybackShowTitle } from '../components/useArchivePlayback';
import {
  confirmNotesCaptureCost,
  resumeCaptureAfterSheetClosed,
} from '../components/confirmNotesCapture';
import { VideoPodcastStage } from '../components/VideoPodcastStage';
import { BoostZapModal } from '../components/BoostZapModal';
import { NotesCreditsModal } from '../components/NotesPaywallModal';
import {
  ActionSheetModal,
  confirmAction,
  EpisodeActionsCircleIcon,
} from '../components/DowncastUI';
import { EpisodeActionSheet } from '../components/EpisodeActionSheet';
import { ShowNotesView } from '../components/ShowNotesView';
import { useShowNotes } from '../components/useShowNotes';
import { openMyNotesForEpisode } from '../components/notes/myNotesNavigation';
import { useSmartSpeedPreview } from '../components/useSmartSpeedPreview';
import {
  SMART_SPEED_DESCRIPTIONS,
  SMART_SPEED_LEVEL_ORDER,
} from '../engine/playback/smartSpeedPreview';
import {
  findActiveChapterIndex,
  sortChaptersByStart,
} from '../engine/playback/chapterNavigation';
import { resolvePlayerTapZone } from '../engine/playback/playerGestures';
import { formatAdDurationShort } from '../engine/playback/smartSkip';
import { resolveEffectivePlaybackRules } from '../engine/downloads/retentionRules';
import { resolveEffectiveValueBlock } from '../engine/v4v/value4value';
import {
  buildCaptureInputFromStoreEpisode,
  EpisodeCaptureInput,
  NotesApiError,
  usePineNotesStore,
} from '../engine/notes/notesService';
import { noteKeyForEpisode } from '../engine/notes/archivePlayback';
import { ARCHIVED_COPY_CAPTURE_NOTICE, isArchiveCopyCapture } from '../engine/notes/noteCapture';
import {
  formatDateTimeShort,
  formatDurationCompact,
  formatSpeed,
  formatSpeedFraction,
  formatTimeMs,
} from '../engine/utils/formatters';
import { deleteBookmarkConfirmation } from '../engine/utils/confirmationCopy';
import {
  ARTWORK_STAGE_PADDING_X,
  playerArtworkSize,
  resolveScrubberDurationMs,
} from '../engine/utils/playbackDisplay';
import { appendShareUrl, shareableEpisodeUrl } from '../engine/utils/shareUrls';
import {
  percentValueText,
  playbackPositionValueText,
  speedValueText,
  stepWithinRange,
} from '../engine/utils/uiLabels';
import { fullScreenTopPadding, horizontalSafePadding } from '../components/layoutMath';

type PlayerViewTab = 'notes' | 'artwork' | 'chapters' | 'queue' | 'marks';

const AUDIO_SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
// The speed slider moves in 0.05x steps (20 per 1x); rounding keeps rates free of float noise.
const SPEED_SLIDER_STEP = 0.05;
const SPEED_STEPS_PER_UNIT = 20;
// One VoiceOver swipe up or down on the seek and volume sliders.
const SEEK_A11Y_STEP_MS = 30_000;
const VOLUME_A11Y_STEP = 0.1;
const VIDEO_SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];
// The player draws its own top bar, so only these edges come from the safe area. The sides
// keep controls clear of iPhone Duo's side camera and vertical status bar.
const PLAYER_SAFE_AREA_EDGES: Edge[] = ['bottom', 'left', 'right'];
const SPEED_SHEET_PADDING = 20;
const SPEED_PRESET_COLUMNS = 3;
const SPEED_PRESET_GAP = 8;
const SLEEP_TIMER_MINUTES = [5, 10, 15, 30, 45, 60];

// Native hardware system volume and AirPlay views (iOS MPVolumeView, AVRoutePickerView).
// Resolved once, so the views keep their identity across renders.
const NativeSystemVolumeView = getNativeSystemVolumeView();
const NativeAirPlayView = getNativeAirPlayRoutePickerView();

// Pills sit 6 pt apart, so the horizontal slop stays under half the gap.
const PILL_HIT_SLOP = { top: 6, bottom: 6, left: 3, right: 3 };
const QUEUE_ROW_A11Y_ACTIONS: AccessibilityActionInfo[] = [
  { name: 'remove', label: 'Remove from queue' },
];
const BOOKMARK_ROW_A11Y_ACTIONS: AccessibilityActionInfo[] = [
  { name: 'delete', label: 'Delete bookmark' },
];

function isA11yAction(event: AccessibilityActionEvent, name: string): boolean {
  return event.nativeEvent.actionName === name;
}

// Dedicated neutral dark charcoal player palette (zero green cast, high contrast)
const DC = {
  bg: '#141416',
  chromeBg: '#101012',
  headerBg: '#1B1B1E',
  notesBg: '#1E1E21',
  stripBg: '#17171A',
  bannerBg: '#2A2A2E',
  divider: '#2C2C30',
  text: '#F5F5F7',
  textMuted: '#AEAEB2',
  textSubtle: '#8E8E93',
  scrubberTrack: '#36363B',
  hudBg: 'rgba(152, 152, 158, 0.94)',
  hudText: '#111113',
};

function snapSpeed(rate: number): number {
  return Math.round(rate * SPEED_STEPS_PER_UNIT) / SPEED_STEPS_PER_UNIT;
}

function formatSavedDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  const remSec = s % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return `${hrs}h ${remMin}m`;
}

/**
 * Full-Screen Faithful Downcast Now Playing Screen + Overcast Smart Speed:
 *  - Top quick-skip strip: < | ◀ 30s | ◀ 15s | 30s ▶ | 2m ▶
 *  - Compact header with Podcast + Episode titles, 56px artwork thumb, playlist position & timestamp
 *  - Big scrollable Show Notes right on the main canvas (auto-Video for video podcasts)
 *  - Full-width slim scrubber + elapsed/remaining readout
 *  - Bottom Downcast transport: Continuous Play toggle (with center HUD toast), ⏮, ⏸/▶, ⏭, 1¼X + ⚡ Smart Speed
 *  - Inline volume slider + Sleep Timer, Bookmark, Share/More, and native AirPlay
 */
export default function PlayerScreen() {
  const playback = usePineStore((s) => s.playback);
  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  const playlists = usePineStore((s) => s.playlists);
  const settings = usePineStore((s) => s.settings);

  const togglePlayPause = usePineStore((s) => s.togglePlayPause);
  const seekToMs = usePineStore((s) => s.seekToMs);
  const skipForward = usePineStore((s) => s.skipForward);
  const skipBackward = usePineStore((s) => s.skipBackward);
  const skipToNextChapter = usePineStore((s) => s.skipToNextChapter);
  const skipToPreviousChapter = usePineStore((s) => s.skipToPreviousChapter);
  const playEpisode = usePineStore((s) => s.playEpisode);
  const removeFromQueue = usePineStore((s) => s.removeFromQueue);
  const setPlaybackSpeed = usePineStore((s) => s.setPlaybackSpeed);
  const clearCurrentPodcastSpeedOverride = usePineStore(
    (s) => s.clearCurrentPodcastSpeedOverride
  );
  const cyclePlaybackSpeed = usePineStore((s) => s.cyclePlaybackSpeed);
  const setSmartSpeedEnabled = usePineStore((s) => s.setSmartSpeedEnabled);
  const setVoiceBoostEnabled = usePineStore((s) => s.setVoiceBoostEnabled);
  const setSmartSkipMode = usePineStore((s) => s.setSmartSkipMode);
  const skipActiveAdSegment = usePineStore((s) => s.skipActiveAdSegment);
  const undoLastSmartSkip = usePineStore((s) => s.undoLastSmartSkip);
  const dismissSmartSkipNotice = usePineStore((s) => s.dismissSmartSkipNotice);
  const setPlayerVolume = usePineStore((s) => s.setPlayerVolume);
  const toggleContinuousPlayForActiveContext = usePineStore(
    (s) => s.toggleContinuousPlayForActiveContext
  );
  const setSleepTimer = usePineStore((s) => s.setSleepTimer);
  const extendSleepTimer = usePineStore((s) => s.extendSleepTimer);
  const toggleEpisodeStarred = usePineStore((s) => s.toggleEpisodeStarred);
  const setEpisodePlayed = usePineStore((s) => s.setEpisodePlayed);
  const playNextEpisode = usePineStore((s) => s.playNextEpisode);
  const addBookmark = usePineStore((s) => s.addBookmark);
  const deleteBookmark = usePineStore((s) => s.deleteBookmark);
  const switchCurrentEpisodeMediaVariant = usePineStore(
    (s) => s.switchCurrentEpisodeMediaVariant
  );
  const updateGlobalSettings = usePineStore((s) => s.updateGlobalSettings);
  const notesList = usePineNotesStore((s) => s.notes);
  const personalNotesMap = usePineNotesStore((s) => s.personalNotes);
  const captureEpisodeNow = usePineNotesStore((s) => s.captureEpisodeNow);

  const insets = useSafeAreaInsets();
  const verticalBarEdge = useVerticalBarEdgeIOS();
  const topSafePad = fullScreenTopPadding(
    insets.top,
    verticalBarEdge !== null,
    Platform.OS === 'ios'
  );
  const theme = usePineTheme(settings.theme);
  const darkPlayerAccent = getAccentTintOption(settings.accentTint).dark;
  const playerAccent = darkPlayerAccent.accent;
  const playerAccentText = darkPlayerAccent.accentText;

  const podcastsById = useMemo(() => selectPodcastsById(podcasts), [podcasts]);
  const episodesById = useMemo(
    () => new Map(episodes.map((e) => [e.id, e])),
    [episodes]
  );

  const episode = playback.currentEpisodeId
    ? episodesById.get(playback.currentEpisodeId)
    : undefined;
  const podcast = episode ? podcastsById[episode.podcastId] : undefined;
  const archiveShowTitle = useArchivePlaybackShowTitle(episode);
  const showTitle = podcast?.title ?? archiveShowTitle ?? 'Spruce';
  const activePlaylist = playback.activePlaylistId
    ? playlists.find((p) => p.id === playback.activePlaylistId)
    : undefined;

  const isVideo = playback.activeMediaType === 'video';
  const hasOppositeVariant = Boolean(
    episode?.alternateMediaUrl &&
      episode?.alternateMediaType &&
      episode.alternateMediaType !== episode.mediaType
  );
  const [viewTab, setViewTab] = useState<PlayerViewTab>(isVideo ? 'artwork' : 'notes');
  const [switchingVariant, setSwitchingVariant] = useState(false);

  // Auto-switch to video stage whenever a video episode loads, and notes for audio
  const episodeId = episode?.id ?? null;
  const [lastEpisodeId, setLastEpisodeId] = useState(episodeId);
  const scrubEpisodeIdRef = useRef<string | null>(null);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubValueMs, setScrubValueMs] = useState(0);
  const [artworkStageLayout, setArtworkStageLayout] = useState({ width: 0, height: 0 });
  // The pills and hint under the artwork, measured: a short stage shrinks the artwork to fit them.
  const [artworkCaptionHeight, setArtworkCaptionHeight] = useState(0);
  const [hudMessage, setHudMessage] = useState<string | null>(null);
  const hudTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Set by the stage's onLayout on every resize; taps before the first layout count as center.
  const stageWidthRef = useRef(0);
  const lastInteractivePressAtRef = useRef<number>(0);
  const lastCenterTapAtRef = useRef<number>(0);
  const tapActionTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const chaptersListRef = useRef<FlatList<Chapter> | null>(null);
  const chaptersDraggingRef = useRef(false);
  const chaptersScrollPausedUntilRef = useRef(0);
  const chaptersRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chaptersRetriedIndicesRef = useRef<Set<number>>(new Set());

  if (episodeId !== lastEpisodeId) {
    setLastEpisodeId(episodeId);
    setIsScrubbing(false);
    setScrubValueMs(0);
    if (episodeId) {
      setViewTab(playback.activeMediaType === 'video' ? 'artwork' : 'notes');
    }
  }
  // A scrub or chapter retry belongs to the episode it started on.
  useEffect(() => {
    scrubEpisodeIdRef.current = null;
    chaptersRetriedIndicesRef.current.clear();
  }, [episodeId]);

  const {
    playingMode: smartSpeedPreviewMode,
    previewError: smartSpeedPreviewError,
    togglePreview: toggleSmartSpeedPreview,
    stopPreview: stopSmartSpeedPreview,
  } = useSmartSpeedPreview();

  const [speedSheetVisible, setSpeedSheetVisible] = useState(false);
  const [speedDraft, setSpeedDraft] = useState<number | null>(null);
  const closeSpeedSheet = () => {
    stopSmartSpeedPreview();
    setSpeedDraft(null);
    setSpeedSheetVisible(false);
  };
  useEffect(() => {
    stopSmartSpeedPreview();
  }, [settings.smartSpeed, settings.smartSpeedLevel, stopSmartSpeedPreview]);
  useEffect(() => {
    return () => {
      stopSmartSpeedPreview();
    };
  }, [stopSmartSpeedPreview]);
  const [saveSpeedPerPodcast, setSaveSpeedPerPodcast] = useState(false);
  const [sleepSheetVisible, setSleepSheetVisible] = useState(false);
  const [moreSheetVisible, setMoreSheetVisible] = useState(false);
  const [episodeActionsVisible, setEpisodeActionsVisible] = useState(false);
  const [zapModalVisible, setZapModalVisible] = useState(false);
  const [notesCreditsVisible, setNotesCreditsVisible] = useState(false);
  const [capturingNote, setCapturingNote] = useState(false);
  // The capture that opened the credits sheet. A slow payment can outlast the episode, so
  // the top-up finishes this one, never whatever is playing by then.
  const pendingCaptureRef = useRef<EpisodeCaptureInput | null>(null);
  // A paid-for capture waits for the credits sheet to be off screen: iOS drops an alert
  // shown while the sheet is still closing.
  const resumeAfterCreditsCloseRef = useRef<EpisodeCaptureInput | null>(null);

  // Note capture awaits the server; navigating after the user left would pop the wrong screen.
  const isScreenFocusedRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      isScreenFocusedRef.current = true;
      return () => {
        isScreenFocusedRef.current = false;
      };
    }, [])
  );

  // Native hardware system volume sync (iOS MPVolumeView + Android AudioManager STREAM_MUSIC)
  const useAndroidHardwareVolume =
    Platform.OS === 'android' && hasNativeSystemVolumeModule();
  const [hardwareVolume, setHardwareVolume] = useState<number>(
    () => getSystemVolume() ?? playback.volume
  );
  const isDraggingVolumeRef = useRef(false);

  useEffect(() => {
    if (!useAndroidHardwareVolume) return;
    const sub = addSystemVolumeListener(({ volume }) => {
      if (!isDraggingVolumeRef.current) {
        setHardwareVolume(volume);
      }
    });
    // The listener sends no first value: read once after subscribing, so a press since the
    // first render is not lost.
    const current = getSystemVolume();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one sync with the native volume after subscribing (an external system), as useSyncExternalStore does
    if (current !== null) setHardwareVolume(current);
    return () => {
      sub?.remove();
    };
  }, [useAndroidHardwareVolume]);

  const effectiveValueBlock = useMemo(
    () => resolveEffectiveValueBlock(episode?.valueBlock, podcast?.valueBlock),
    [episode?.valueBlock, podcast?.valueBlock]
  );

  // The key Notes use; an Archive copy keeps its original note's key.
  const episodeNoteKey = useMemo(
    () => (episode ? noteKeyForEpisode(episode, podcast) : null),
    [episode, podcast]
  );

  const existingEpisodeNote = useMemo(
    () =>
      episodeNoteKey
        ? notesList.find((n) => n.episodeKey === episodeNoteKey)
        : undefined,
    [episodeNoteKey, notesList]
  );

  const handleOpenOrCaptureNote = async () => {
    if (!episode || capturingNote) return;
    haptic();
    if (
      existingEpisodeNote &&
      existingEpisodeNote.status !== 'pending_backfill' &&
      existingEpisodeNote.status !== 'failed'
    ) {
      dismissPlayer();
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
      showHud(
        note.status === 'ready'
          ? 'Notes & Transcripts ready'
          : 'Generating Notes & Transcripts…'
      );
      if (!isScreenFocusedRef.current) return;
      dismissPlayer();
      router.push(`/note/${encodeURIComponent(note.episodeKey)}`);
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
    if (pending) resumeAfterCreditsCloseRef.current = pending;
  };

  const handleNotesCreditsDismissed = () => {
    const pending = resumeAfterCreditsCloseRef.current;
    // The sheet reopened before the old one finished closing: resume when the new one closes.
    if (!pending || notesCreditsVisible) return;
    resumeAfterCreditsCloseRef.current = null;
    resumeCaptureAfterSheetClosed(pending, runNoteCapture);
  };

  const effectiveRules = resolveEffectivePlaybackRules(
    podcast,
    settings,
    playback.activeMediaType
  );

  // Auto-dismiss the "Skipped Ad · Undo" pill after remaining 6s TTL (accounts for reopened player!)
  const smartSkipNoticeAt = playback.lastSmartSkipNotice?.atMs ?? null;
  useEffect(() => {
    if (!smartSkipNoticeAt) return;
    const remainingMs = Math.max(0, 6000 - (Date.now() - smartSkipNoticeAt));
    if (remainingMs === 0) {
      dismissSmartSkipNotice();
      return;
    }
    const timer = setTimeout(() => {
      dismissSmartSkipNotice();
    }, remainingMs);
    return () => clearTimeout(timer);
  }, [smartSkipNoticeAt, dismissSmartSkipNotice]);

  const handleSwitchMediaVariant = async () => {
    if (switchingVariant || !hasOppositeVariant) return;
    haptic();
    setSwitchingVariant(true);
    try {
      const nextType = await switchCurrentEpisodeMediaVariant();
      if (nextType === 'video') {
        setViewTab('artwork');
        showHud('Switched to Video');
      } else if (nextType === 'audio') {
        showHud('Switched to Audio Only');
      }
    } catch (err) {
      Alert.alert(
        'Stream Switch Error',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setSwitchingVariant(false);
    }
  };

  const dismissPlayer = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)/podcasts');
    }
  };

  const showHud = (msg: string) => {
    setHudMessage(msg);
    if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
    hudTimerRef.current = setTimeout(() => setHudMessage(null), 1300);
  };

  /** A control whose change didn't save says so, instead of looking like the tap did nothing. */
  const alertControlNotChanged = (title: string) => () => Alert.alert(title, 'Try again.');

  const haptic = () => {
    hapticImpact();
  };

  const quickSkipBySeconds = (deltaSeconds: number, label: string) => {
    haptic();
    const cur = usePineStore.getState().playback;
    const maxMs =
      cur.durationMs > 0
        ? cur.durationMs
        : episode?.durationMs || Number.MAX_SAFE_INTEGER;
    const target = Math.max(0, Math.min(maxMs, cur.positionMs + deltaSeconds * 1000));
    seekToMs(target).catch(() => {});
    showHud(label);
  };

  const effectivePositionMs = isScrubbing ? scrubValueMs : playback.positionMs;
  const sortedChapters = useMemo(
    () => sortChaptersByStart(episode?.chapters ?? []),
    [episode?.chapters]
  );
  const activeChapterIdx = useMemo(
    () => findActiveChapterIndex(sortedChapters, effectivePositionMs),
    [sortedChapters, effectivePositionMs]
  );
  const activeChapter =
    activeChapterIdx >= 0 ? sortedChapters[activeChapterIdx] : undefined;

  // Reset user scroll pause & pending retry timers when switching to/from Chapters tab
  useEffect(() => {
    if (viewTab === 'chapters') {
      chaptersScrollPausedUntilRef.current = 0;
      chaptersDraggingRef.current = false;
      chaptersRetriedIndicesRef.current.clear();
    } else if (chaptersRetryTimerRef.current) {
      clearTimeout(chaptersRetryTimerRef.current);
      chaptersRetryTimerRef.current = null;
    }
  }, [viewTab]);

  // Auto-scroll the Chapters list cleanly whenever the active chapter changes while open
  // (schedules a wake-up catch-up timer if the user is mid-cooldown instead of dropping the scroll!)
  useEffect(() => {
    chaptersRetriedIndicesRef.current.clear();
    if (
      viewTab !== 'chapters' ||
      activeChapterIdx < 0 ||
      activeChapterIdx >= sortedChapters.length
    ) {
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const attemptScroll = () => {
      if (cancelled) return;
      if (chaptersDraggingRef.current) {
        timer = setTimeout(attemptScroll, 400);
        return;
      }
      const waitMs = chaptersScrollPausedUntilRef.current - Date.now();
      if (waitMs > 0) {
        timer = setTimeout(attemptScroll, waitMs + 50);
        return;
      }
      try {
        chaptersListRef.current?.scrollToIndex({
          index: activeChapterIdx,
          animated: true,
          viewPosition: 0.35,
        });
      } catch {
        // Handled safely via onScrollToIndexFailed
      }
    };

    timer = setTimeout(attemptScroll, 60);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [viewTab, activeChapterIdx, sortedChapters.length]);

  useEffect(() => {
    return () => {
      if (chaptersRetryTimerRef.current) clearTimeout(chaptersRetryTimerRef.current);
      if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
      for (const t of tapActionTimersRef.current) clearTimeout(t);
      tapActionTimersRef.current.clear();
    };
  }, []);

  const showNotes = useShowNotes(
    episode,
    episode?.durationMs || playback.durationMs || undefined,
    effectivePositionMs
  );

  const markInteractivePress = () => {
    lastInteractivePressAtRef.current = Date.now();
  };

  // Downcast Touch Gestures:
  //  - Tap left / right side of player stage: Media-Skip Backward / Forward by settings interval
  //  - Double-tap center (or 2-finger double-tap anywhere): Play / Pause
  //  - 2-finger (or optional 1-finger) horizontal swipe: Media-Skip Backward / Forward
  const playerGesture = useMemo(() => {
    const scheduleGuardedTapAction = (action: () => void) => {
      const timer = setTimeout(() => {
        tapActionTimersRef.current.delete(timer);
        if (Date.now() - lastInteractivePressAtRef.current < 180) return;
        action();
      }, 45);
      tapActionTimersRef.current.add(timer);
    };

    const stageTap = Gesture.Tap()
      .numberOfTaps(1)
      .maxDuration(260)
      .maxDistance(14)
      .runOnJS(true)
      .enabled(settings.gesturesEnabled)
      // eslint-disable-next-line react-hooks/refs -- RNGH stores this gesture callback and calls it on touch events, never during render
      .onEnd((evt, success) => {
        if (!success || evt.numberOfPointers > 1) return;
        const zone = resolvePlayerTapZone(evt.x, stageWidthRef.current);

        if (zone === 'center') {
          // eslint-disable-next-line react-hooks/purity -- RNGH stores this gesture callback and calls it on touch events, never during render
          const now = Date.now();
          if (now - lastCenterTapAtRef.current <= 320) {
            lastCenterTapAtRef.current = 0;
            scheduleGuardedTapAction(() => {
              hapticImpact();
              const willPlay = !usePineStore.getState().playback.isPlaying;
              togglePlayPause().catch(() => {});
              showHud(willPlay ? 'Playing' : 'Paused');
            });
          } else {
            lastCenterTapAtRef.current = now;
          }
          return;
        }

        lastCenterTapAtRef.current = 0;
        if (zone === 'left') {
          scheduleGuardedTapAction(() => {
            hapticImpact();
            skipBackward().catch(() => {});
            showHud(`-${effectiveRules.skipBackwardSeconds}s`);
          });
        } else {
          scheduleGuardedTapAction(() => {
            hapticImpact();
            skipForward().catch(() => {});
            showHud(`+${effectiveRules.skipForwardSeconds}s`);
          });
        }
      });

    const doubleTapTwoFingers = Gesture.Tap()
      .numberOfTaps(2)
      .minPointers(2)
      .maxDuration(320)
      .runOnJS(true)
      .enabled(settings.gesturesEnabled)
      // eslint-disable-next-line react-hooks/refs -- RNGH stores this gesture callback and calls it on touch events, never during render
      .onEnd((_evt, success) => {
        if (!success) return;
        hapticImpact();
        const willPlay = !usePineStore.getState().playback.isPlaying;
        togglePlayPause().catch(() => {});
        showHud(willPlay ? 'Playing' : 'Paused');
      });

    const swipeSkip = Gesture.Pan()
      .minPointers(settings.singleFingerSwipeSkip ? 1 : 2)
      .activeOffsetX([-32, 32])
      .failOffsetY([-18, 18])
      .runOnJS(true)
      .enabled(settings.gesturesEnabled)
      // eslint-disable-next-line react-hooks/refs -- RNGH stores this gesture callback and calls it on touch events, never during render
      .onEnd((evt) => {
        if (evt.translationX > 45) {
          hapticImpact();
          skipForward().catch(() => {});
          showHud(`+${effectiveRules.skipForwardSeconds}s`);
        } else if (evt.translationX < -45) {
          hapticImpact();
          skipBackward().catch(() => {});
          showHud(`-${effectiveRules.skipBackwardSeconds}s`);
        }
      });

    return Gesture.Race(
      swipeSkip,
      Gesture.Simultaneous(doubleTapTwoFingers, stageTap)
    );
  }, [
    settings.gesturesEnabled,
    settings.singleFingerSwipeSkip,
    settings.hapticFeedback,
    effectiveRules.skipForwardSeconds,
    effectiveRules.skipBackwardSeconds,
    togglePlayPause,
    skipForward,
    skipBackward,
  ]);

  // Both layouts share the root SafeAreaView, so the key keeps one sheet instance across them:
  // the episode can end while the sheet closes, and a new instance never reports that dismissal.
  const notesCreditsSheet = (
    <NotesCreditsModal
      key="notes-credits-sheet"
      visible={notesCreditsVisible}
      theme={theme}
      onClose={closeNotesCredits}
      onTopupCompleted={handleNotesTopupCompleted}
      onDismissed={handleNotesCreditsDismissed}
    />
  );

  if (!episode) {
    return (
      <SafeAreaView
        style={[styles.safe, { backgroundColor: DC.bg }]}
        edges={PLAYER_SAFE_AREA_EDGES}
      >
        <StatusBar style="light" />
        <View
          style={[
            styles.topSkipBar,
            {
              paddingTop: topSafePad,
              backgroundColor: DC.chromeBg,
              borderBottomColor: DC.divider,
            },
          ]}
        >
          <TouchableOpacity
            accessibilityRole="button"
            onPress={dismissPlayer}
            style={styles.backChevronBtn}
            accessibilityLabel="Close Player"
          >
            <Ionicons name="chevron-back" size={26} color={DC.text} />
          </TouchableOpacity>
          <Text style={[styles.emptyTitle, { color: DC.text }]}>Now Playing</Text>
          <View style={{ width: 44 }} />
        </View>
        <View style={styles.emptyCenter}>
          <Ionicons name="radio-outline" size={44} color={DC.textSubtle} />
          <Text style={{ color: DC.textMuted, marginTop: 12, fontSize: 15 }}>
            No episode currently loaded.
          </Text>
        </View>
        {notesCreditsSheet}
    </SafeAreaView>
    );
  }

  const maxAllowedSpeed = isVideo ? VIDEO_MAX_SPEED : AUDIO_MAX_SPEED;
  const speedPresets = isVideo ? VIDEO_SPEED_PRESETS : AUDIO_SPEED_PRESETS;
  const displayedModalSpeed = speedDraft ?? playback.playbackSpeed;

  const knownDurationMs = resolveScrubberDurationMs(playback.durationMs, episode.durationMs);
  const hasDuration = knownDurationMs > 0;
  const displayPosMs = effectivePositionMs;
  const rawRemainingMs = hasDuration ? Math.max(0, knownDurationMs - displayPosMs) : 0;
  const effectiveSpeed = Math.max(0.5, playback.playbackSpeed || 1);
  const remainingMs = Math.round(rawRemainingMs / effectiveSpeed);

  // VoiceOver / TalkBack swipe up or down on a slider; dragging keeps its own handlers.
  const seekByA11yStep = (deltaMs: number) => {
    const currentMs = usePineStore.getState().playback.positionMs;
    seekToMs(stepWithinRange(currentMs, deltaMs, 0, knownDurationMs)).catch(() => {});
  };
  const volumeLevel = useAndroidHardwareVolume ? hardwareVolume : playback.volume;
  const stepVolumeByA11y = (delta: number) => {
    const next = stepWithinRange(volumeLevel, delta, 0, 1);
    if (useAndroidHardwareVolume) {
      setHardwareVolume(next);
      setSystemVolume(next);
    } else {
      setPlayerVolume(next);
    }
  };
  const commitSpeed = (rate: number) => {
    setSpeedDraft(null);
    setPlaybackSpeed(snapSpeed(rate), saveSpeedPerPodcast).catch(() => {});
  };
  const stepSpeedByA11y = (delta: number) => {
    commitSpeed(stepWithinRange(displayedModalSpeed, delta, AUDIO_MIN_SPEED, maxAllowedSpeed));
  };

  const podcastArtworkUri = resolvePodcastArtwork(podcast);
  const artworkUri =
    activeChapter?.imageUrl || resolveEpisodeArtwork(episode, podcast);

  const queueIdx = playback.queueEpisodeIds.indexOf(episode.id);
  const queueLen = playback.queueEpisodeIds.length;
  const contextLabel = activePlaylist
    ? `${activePlaylist.name.toLowerCase()}${queueIdx >= 0 ? ` (${queueIdx + 1} of ${queueLen})` : ''}`
    : `${showTitle}${queueIdx >= 0 && queueLen > 1 ? ` (${queueIdx + 1} of ${queueLen})` : ''}`;

  const dateLabel = formatDateTimeShort(episode.pubDate || episode.addedAt);

  const continuousPlayActive = activePlaylist
    ? activePlaylist.continuousPlay
    : settings.continuousPlayback;

  const sleepBadgeLabel =
    playback.sleepTimer.type === 'duration' && playback.sleepRemainingMs
      ? formatTimeMs(playback.sleepRemainingMs)
      : playback.sleepTimer.type === 'end_of_episode'
        ? 'End Ep'
        : playback.sleepTimer.type === 'end_of_chapter'
          ? 'End Ch'
          : null;

  const shortBackSec = effectiveRules.skipBackwardSeconds;
  const longBackSec = Math.max(30, shortBackSec * 2);
  const shortFwdSec = effectiveRules.skipForwardSeconds;
  const longFwdSec = 120;

  const confirmDeleteBookmark = (bookmark: EpisodeBookmark) => {
    confirmAction(deleteBookmarkConfirmation(bookmark), () => {
      deleteBookmark(episode.id, bookmark.id).catch(() => {});
    });
  };

  return (
    <SafeAreaView
      style={[styles.safe, { backgroundColor: DC.chromeBg }]}
      edges={PLAYER_SAFE_AREA_EDGES}
    >
      <StatusBar style="light" />

      {/* 1. Downcast Top Quick-Skip Bar: < | ◀ 30s | ◀ 15s | 30s ▶ | 2m ▶ */}
      <View
        style={[
          styles.topSkipBar,
          {
            paddingTop: topSafePad,
            backgroundColor: DC.chromeBg,
            borderBottomColor: DC.divider,
          },
        ]}
      >
        <TouchableOpacity
          accessibilityRole="button"
          onPress={dismissPlayer}
          hitSlop={10}
          style={styles.backChevronBtn}
          accessibilityLabel="Close Player"
        >
          <Ionicons name="chevron-back" size={28} color={DC.text} />
        </TouchableOpacity>

        <View style={styles.quickSkipsRow}>
          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => quickSkipBySeconds(-longBackSec, `-${longBackSec}s`)}
            hitSlop={8}
            style={styles.quickSkipBtn}
            accessibilityLabel={`Skip back ${longBackSec} seconds`}
          >
            <Ionicons name="caret-back" size={12} color={DC.textMuted} />
            <Text style={styles.quickSkipText}>{longBackSec}s</Text>
          </TouchableOpacity>

          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => quickSkipBySeconds(-shortBackSec, `-${shortBackSec}s`)}
            hitSlop={8}
            style={styles.quickSkipBtn}
            accessibilityLabel={`Skip back ${shortBackSec} seconds`}
          >
            <Ionicons name="caret-back" size={12} color={DC.textMuted} />
            <Text style={styles.quickSkipText}>{shortBackSec}s</Text>
          </TouchableOpacity>

          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => quickSkipBySeconds(shortFwdSec, `+${shortFwdSec}s`)}
            hitSlop={8}
            style={styles.quickSkipBtn}
            accessibilityLabel={`Skip forward ${shortFwdSec} seconds`}
          >
            <Text style={styles.quickSkipText}>{shortFwdSec}s</Text>
            <Ionicons name="caret-forward" size={12} color={DC.textMuted} />
          </TouchableOpacity>

          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => quickSkipBySeconds(longFwdSec, '+2m')}
            hitSlop={8}
            style={styles.quickSkipBtn}
            accessibilityLabel="Skip forward 2 minutes"
          >
            <Text style={styles.quickSkipText}>2m</Text>
            <Ionicons name="caret-forward" size={12} color={DC.textMuted} />
          </TouchableOpacity>
        </View>

        {settings.showActionsButton ? (
          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => {
              haptic();
              setEpisodeActionsVisible(true);
            }}
            hitSlop={8}
            style={styles.topActionBtn}
            accessibilityLabel="Episode Actions"
          >
            <EpisodeActionsCircleIcon size={21} color={DC.text} />
          </TouchableOpacity>
        ) : null}
      </View>

      {/* 2. Downcast Compact Metadata Header with Artwork Thumbnail on Right */}
      <View style={[styles.metaHeader, { backgroundColor: DC.headerBg }]}>
        <TouchableOpacity
          accessibilityRole="button"
          activeOpacity={0.75}
          onPress={() => {
            if (podcast) {
              dismissPlayer();
              router.push(`/podcast/${encodeURIComponent(podcast.id)}`);
            }
          }}
          style={styles.metaTextCol}
        >
          <Text numberOfLines={1} style={styles.metaPodcastTitle}>
            {showTitle}
          </Text>
          <Text numberOfLines={2} style={styles.metaEpisodeTitle}>
            {episode.title}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          accessibilityRole="button"
          activeOpacity={0.8}
          onPress={() => {
            haptic();
            setViewTab((prev) => (prev === 'artwork' ? 'notes' : 'artwork'));
          }}
          accessibilityLabel="Toggle Artwork or Video View"
        >
          <PodcastArtwork
            uri={artworkUri}
            fallbackUri={podcastArtworkUri}
            title={podcast?.title ?? episode.title}
            size={56}
            radius={6}
            theme={theme}
            isImportedMedia={podcast?.isImportedMedia}
            isVideo={isVideo}
          />
        </TouchableOpacity>
      </View>

      {/* 3. Downcast Sub-strip: playlist position on left, timestamp on right */}
      <View style={[styles.contextStrip, { backgroundColor: DC.stripBg, borderBottomColor: DC.divider }]}>
        <Text numberOfLines={1} style={styles.contextStripText}>
          {contextLabel}
        </Text>
        <Text numberOfLines={1} style={styles.contextStripDate}>
          {dateLabel}
        </Text>
      </View>

      {/* 4. Subtle Compact View Pills (Notes | Artwork/Video | Chapters | Queue | Marks) */}
      <View style={[styles.pillBar, { backgroundColor: DC.stripBg, borderBottomColor: DC.divider }]}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.pillRow}
        >
          {(
            [
              { key: 'notes', label: 'Notes' },
              { key: 'artwork', label: isVideo ? 'Video' : 'Artwork' },
              {
                key: 'chapters',
                label:
                  sortedChapters.length > 0
                    ? `Chapters (${sortedChapters.length})`
                    : 'Chapters',
              },
              { key: 'queue', label: `Queue (${queueLen})` },
              {
                key: 'marks',
                label:
                  episode.bookmarks.length > 0
                    ? `Marks (${episode.bookmarks.length})`
                    : 'Marks',
              },
            ] as Array<{ key: PlayerViewTab; label: string }>
          ).map((tab) => {
            const active = viewTab === tab.key;
            return (
              <TouchableOpacity
                key={tab.key}
                onPress={() => setViewTab(tab.key)}
                hitSlop={PILL_HIT_SLOP}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                style={[
                  styles.pillBtn,
                  active && { backgroundColor: DC.bannerBg, borderColor: playerAccent },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.pillText,
                    { color: active ? DC.text : DC.textMuted },
                  ]}
                >
                  {tab.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      {/* 5. Main Stage: Scrollable Show Notes by default (+ universal center HUD overlay!) */}
      <View
        style={[styles.stageArea, { backgroundColor: DC.notesBg }]}
        onLayout={(e) => {
          const w = e.nativeEvent.layout.width;
          if (w > 0) stageWidthRef.current = w;
        }}
      >
        {viewTab === 'notes' ? (
          <GestureDetector gesture={playerGesture}>
            <ScrollView
              style={styles.stageScroll}
              contentContainerStyle={styles.notesContent}
              showsVerticalScrollIndicator
            >
              {hasOppositeVariant && !isVideo ? (
                <TouchableOpacity
                  accessibilityRole="button"
                  onPress={() => {
                    markInteractivePress();
                    handleSwitchMediaVariant();
                  }}
                  disabled={switchingVariant}
                  style={[styles.switchVideoBanner, { backgroundColor: DC.bannerBg }]}
                >
                  <Ionicons name="videocam-outline" size={14} color={playerAccent} />
                  <Text style={styles.activeChapterText}>
                    {switchingVariant ? 'Switching to Video…' : 'Switch to Video Stream'}
                  </Text>
                </TouchableOpacity>
              ) : null}

              {activeChapter ? (
                <TouchableOpacity
                  accessibilityRole="button"
                  onPress={() => {
                    markInteractivePress();
                    setViewTab('chapters');
                  }}
                  style={[
                    styles.activeChapterBanner,
                    { backgroundColor: DC.bannerBg, borderColor: DC.divider },
                  ]}
                >
                  <Ionicons
                    name={playback.isPlaying ? 'volume-high' : 'list'}
                    size={14}
                    color={playerAccent}
                  />
                  <Text numberOfLines={1} style={styles.activeChapterText}>
                    Ch {activeChapterIdx + 1}/{sortedChapters.length}: {activeChapter.title}
                  </Text>
                </TouchableOpacity>
              ) : null}

              {showNotes.notes.blocks.length === 0 ? (
                <View style={styles.emptyNotesWrap}>
                  <Text style={styles.emptyNotesText}>
                    No show notes available for this episode.
                  </Text>
                </View>
              ) : (
                <ShowNotesView
                  notes={showNotes.notes}
                  activeTimestampIndex={showNotes.activeTimestampIndex}
                  selectable
                  textStyle={styles.notesBody}
                  linkStyle={[styles.notesLink, { color: playerAccent }]}
                  timestampStyle={[styles.notesTimestamp, { color: playerAccent }]}
                  activeTimestampStyle={{
                    backgroundColor: DC.bannerBg,
                    color: DC.text,
                    fontWeight: '700',
                  }}
                  onOpenUrl={(url) => {
                    markInteractivePress();
                    Linking.openURL(url).catch(() => {});
                  }}
                  onTimestampPress={(ms, label) => {
                    markInteractivePress();
                    haptic();
                    seekToMs(ms).catch(() => {});
                    showHud(`Jumped to ${label}`);
                  }}
                />
              )}
            </ScrollView>
          </GestureDetector>
        ) : null}

        {viewTab === 'artwork' ? (
          isVideo ? (
            <View style={styles.videoContainer}>
              <VideoPodcastStage
                canSwitchToAudio={hasOppositeVariant && !switchingVariant}
                onSwitchToAudio={handleSwitchMediaVariant}
              />
              {activeChapter ? (
                <Text numberOfLines={1} style={styles.videoChapterLabel}>
                  Chapter {activeChapterIdx + 1}: {activeChapter.title}
                </Text>
              ) : null}
            </View>
          ) : (
            <GestureDetector gesture={playerGesture}>
              <View
                style={styles.artworkStage}
                onLayout={(e) => {
                  const { width, height } = e.nativeEvent.layout;
                  setArtworkStageLayout({ width, height });
                }}
              >
                <View style={styles.artworkShadow}>
                  <PodcastArtwork
                    uri={artworkUri}
                    fallbackUri={podcastArtworkUri}
                    title={podcast?.title ?? episode.title}
                    size={playerArtworkSize(
                      artworkStageLayout.width,
                      artworkStageLayout.height,
                      artworkCaptionHeight
                    )}
                    radius={12}
                    theme={theme}
                    isImportedMedia={podcast?.isImportedMedia}
                  />
                </View>
                <View
                  style={styles.artworkCaption}
                  onLayout={(e) => setArtworkCaptionHeight(e.nativeEvent.layout.height)}
                >
                  {hasOppositeVariant ? (
                    <TouchableOpacity
                      accessibilityRole="button"
                      onPress={() => {
                        markInteractivePress();
                        handleSwitchMediaVariant();
                      }}
                      disabled={switchingVariant}
                      style={[
                        styles.switchVideoPill,
                        { backgroundColor: DC.bannerBg, borderColor: playerAccent },
                      ]}
                      accessibilityLabel="Switch to Video Stream"
                    >
                      {switchingVariant ? (
                        <ActivityIndicator size="small" color={playerAccent} />
                      ) : (
                        <Ionicons name="videocam-outline" size={15} color={playerAccent} />
                      )}
                      <Text style={styles.switchVideoPillText}>
                        {switchingVariant ? 'Switching…' : 'Switch to Video'}
                      </Text>
                    </TouchableOpacity>
                  ) : null}
                  {activeChapter ? (
                    <TouchableOpacity
                      accessibilityRole="button"
                      onPress={() => {
                        markInteractivePress();
                        setViewTab('chapters');
                      }}
                      style={[
                        styles.artworkChapterPill,
                        { backgroundColor: DC.bannerBg, borderColor: DC.divider },
                      ]}
                    >
                      <Ionicons name="list" size={13} color={playerAccent} />
                      <Text
                        numberOfLines={1}
                        style={styles.artworkChapterText}
                      >
                        {activeChapterIdx + 1}/{sortedChapters.length}: {activeChapter.title}
                      </Text>
                    </TouchableOpacity>
                  ) : null}
                  {settings.gesturesEnabled ? (
                    <Text style={styles.gestureHint}>
                      Tap sides: -{shortBackSec}s / +{shortFwdSec}s • Double-tap center: Play/Pause
                    </Text>
                  ) : null}
                </View>
              </View>
            </GestureDetector>
          )
        ) : null}

        {viewTab === 'chapters' ? (
          <FlatList
            ref={chaptersListRef}
            style={styles.stageScroll}
            data={sortedChapters}
            extraData={`${activeChapterIdx}|${playback.isPlaying}`}
            keyExtractor={(ch, idx) => `${ch.id}_${idx}`}
            onScrollBeginDrag={() => {
              chaptersDraggingRef.current = true;
            }}
            onScrollEndDrag={() => {
              chaptersDraggingRef.current = false;
              chaptersScrollPausedUntilRef.current = Date.now() + 4500;
            }}
            onMomentumScrollEnd={() => {
              chaptersDraggingRef.current = false;
            }}
            onScrollToIndexFailed={(info) => {
              if (
                info.index < 0 ||
                info.index >= sortedChapters.length ||
                chaptersRetriedIndicesRef.current.has(info.index)
              ) {
                return;
              }
              chaptersRetriedIndicesRef.current.add(info.index);
              const estOffset = Math.max(0, info.averageItemLength * info.index);
              chaptersListRef.current?.scrollToOffset({
                offset: estOffset,
                animated: true,
              });
              if (chaptersRetryTimerRef.current) {
                clearTimeout(chaptersRetryTimerRef.current);
              }
              chaptersRetryTimerRef.current = setTimeout(() => {
                chaptersRetryTimerRef.current = null;
                if (info.index < 0 || info.index >= sortedChapters.length) return;
                try {
                  chaptersListRef.current?.scrollToIndex({
                    index: info.index,
                    animated: true,
                    viewPosition: 0.35,
                  });
                } catch {
                  // ignore if list unmounted
                }
              }, 120);
            }}
            ListEmptyComponent={
              <View style={styles.emptyCenter}>
                <Ionicons name="list-outline" size={32} color={DC.textSubtle} />
                <Text style={{ color: DC.textMuted, marginTop: 8 }}>
                  No chapters found for this episode.
                </Text>
              </View>
            }
            renderItem={({ item: ch, index: idx }) => {
              const isActive = idx === activeChapterIdx;
              return (
                <TouchableOpacity
                  onPress={() => {
                    haptic();
                    chaptersScrollPausedUntilRef.current = 0;
                    seekToMs(ch.startMs).catch(() => {});
                  }}
                  style={[
                    styles.listItemRow,
                    {
                      backgroundColor: isActive ? DC.bannerBg : 'transparent',
                      borderBottomColor: DC.divider,
                      borderLeftWidth: 3,
                      borderLeftColor: isActive ? playerAccent : 'transparent',
                      paddingLeft: 13,
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isActive }}
                  accessibilityLabel={`Chapter ${idx + 1}: ${ch.title}, starts at ${formatTimeMs(ch.startMs)}${isActive ? ', currently playing' : ''}`}
                >
                  <View style={{ width: 26, alignItems: 'flex-start', justifyContent: 'center' }}>
                    {isActive ? (
                      <Ionicons
                        name={playback.isPlaying ? 'volume-high' : 'play'}
                        size={15}
                        color={playerAccent}
                      />
                    ) : (
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '600',
                          fontVariant: ['tabular-nums'],
                          color: DC.textSubtle,
                        }}
                      >
                        {idx + 1}
                      </Text>
                    )}
                  </View>
                  <View style={{ flex: 1, marginRight: 10 }}>
                    <Text
                      numberOfLines={2}
                      style={{
                        fontSize: 14.5,
                        fontWeight: isActive ? '700' : '500',
                        color: DC.text,
                      }}
                    >
                      {ch.title}
                    </Text>
                    {ch.href ? (
                      <TouchableOpacity
                        accessibilityRole="button"
                        onPress={(e) => {
                          e.stopPropagation();
                          Linking.openURL(ch.href!).catch(() => {});
                        }}
                      >
                        <Text
                          numberOfLines={1}
                          style={{ fontSize: 12, color: playerAccent, marginTop: 2 }}
                        >
                          {ch.href}
                        </Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                  <Text
                    style={{
                      fontSize: 12.5,
                      fontWeight: isActive ? '700' : '600',
                      fontVariant: ['tabular-nums'],
                      color: isActive ? playerAccent : DC.textMuted,
                    }}
                  >
                    {formatTimeMs(ch.startMs)}
                  </Text>
                </TouchableOpacity>
              );
            }}
          />
        ) : null}

        {viewTab === 'queue' ? (
          <FlatList
            style={styles.stageScroll}
            data={playback.queueEpisodeIds}
            extraData={episode.id}
            keyExtractor={(qId, idx) => `${qId}_${idx}`}
            ListEmptyComponent={
              <View style={styles.emptyCenter}>
                <Text style={{ color: DC.textMuted }}>Queue is empty.</Text>
              </View>
            }
            renderItem={({ item: qId }) => {
              const qEp = episodesById.get(qId);
              if (!qEp) return null;
              const qPod = podcastsById[qEp.podcastId];
              const isCur = qId === episode.id;
              return (
                <TouchableOpacity
                  onPress={() => {
                    if (!isCur) {
                      playEpisode(qId, {
                        playlistId: playback.activePlaylistId,
                        queueIds: playback.queueEpisodeIds,
                      }).catch((err) =>
                        Alert.alert(
                          'Playback Error',
                          err instanceof Error ? err.message : String(err)
                        )
                      );
                    }
                  }}
                  style={[
                    styles.listItemRow,
                    {
                      backgroundColor: isCur ? DC.bannerBg : 'transparent',
                      borderBottomColor: DC.divider,
                      borderLeftWidth: 3,
                      borderLeftColor: isCur ? playerAccent : 'transparent',
                      paddingLeft: 13,
                    },
                  ]}
                  accessibilityRole="button"
                  // iOS reads the row as one element, so its nested remove button needs an action.
                  accessibilityActions={isCur ? undefined : QUEUE_ROW_A11Y_ACTIONS}
                  onAccessibilityAction={(event) => {
                    if (isA11yAction(event, 'remove')) removeFromQueue(qId);
                  }}
                >
                  <PodcastArtwork
                    uri={resolveEpisodeArtwork(qEp, qPod)}
                    fallbackUri={resolvePodcastArtwork(qPod)}
                    title={qPod?.title ?? qEp.title}
                    size={40}
                    radius={6}
                    theme={theme}
                    isImportedMedia={qPod?.isImportedMedia}
                    isVideo={qEp.mediaType === 'video'}
                  />
                  <View style={{ flex: 1, marginHorizontal: 10 }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 14,
                        fontWeight: isCur ? '700' : '500',
                        color: DC.text,
                      }}
                    >
                      {qEp.title}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={{ fontSize: 12, color: DC.textMuted, marginTop: 1 }}
                    >
                      {qPod?.title}
                      {qEp.durationMs > 0
                        ? ` • ${formatDurationCompact(qEp.durationMs)}`
                        : ''}
                    </Text>
                  </View>
                  {!isCur ? (
                    <TouchableOpacity
                      onPress={() => removeFromQueue(qId)}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel={`Remove ${qEp.title} from queue`}
                    >
                      <Ionicons
                        name="close-circle-outline"
                        size={20}
                        color={DC.textSubtle}
                      />
                    </TouchableOpacity>
                  ) : (
                    <Ionicons name="volume-high" size={18} color={playerAccent} />
                  )}
                </TouchableOpacity>
              );
            }}
          />
        ) : null}

        {viewTab === 'marks' ? (
          <FlatList
            style={styles.stageScroll}
            data={episode.bookmarks}
            keyExtractor={(bm) => bm.id}
            ListHeaderComponent={
              <View>
                <TouchableOpacity
                  accessibilityRole="button"
                  onPress={async () => {
                    haptic();
                    const pos = playback.positionMs;
                    await addBookmark(episode.id, pos, `Saved at ${formatTimeMs(pos)}`);
                    showHud(`Saved mark at ${formatTimeMs(pos)}`);
                  }}
                  style={[styles.addMarkBtn, { borderBottomColor: DC.divider }]}
                >
                  <Ionicons name="bookmark-outline" size={18} color={playerAccent} />
                  <Text style={{ color: playerAccent, fontWeight: '600', fontSize: 14 }}>
                    Add Bookmark at {formatTimeMs(playback.positionMs)}
                  </Text>
                </TouchableOpacity>
                {episode.bookmarks.length > 0 ? (
                  <TouchableOpacity
                    accessibilityRole="button"
                    onPress={() => {
                      handleOpenOrCaptureNote().catch(() => {});
                    }}
                    disabled={capturingNote}
                    style={[
                      styles.bookmarksNoteBanner,
                      {
                        backgroundColor: DC.bannerBg,
                        borderBottomColor: DC.divider,
                      },
                    ]}
                  >
                    <Ionicons
                      name="document-text-outline"
                      size={16}
                      color={playerAccent}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        color: DC.text,
                        fontWeight: '600',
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
              </View>
            }
            ListEmptyComponent={
              <View style={styles.emptyCenter}>
                <Ionicons name="bookmark-outline" size={30} color={DC.textSubtle} />
                <Text style={{ color: DC.textMuted, marginTop: 8 }}>
                  No bookmarks saved for this episode yet.
                </Text>
              </View>
            }
            renderItem={({ item: bm }) => (
              <TouchableOpacity
                onPress={() => {
                  haptic();
                  seekToMs(bm.positionMs).catch(() => {});
                  showHud(`Jumped to ${formatTimeMs(bm.positionMs)}`);
                }}
                style={[styles.listItemRow, { borderBottomColor: DC.divider }]}
                accessibilityRole="button"
                accessibilityHint="Jumps to this bookmark"
                accessibilityActions={BOOKMARK_ROW_A11Y_ACTIONS}
                onAccessibilityAction={(event) => {
                  if (isA11yAction(event, 'delete')) confirmDeleteBookmark(bm);
                }}
              >
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: '700',
                    color: playerAccent,
                    fontVariant: ['tabular-nums'],
                    width: 64,
                  }}
                >
                  {formatTimeMs(bm.positionMs)}
                </Text>
                <Text numberOfLines={2} style={{ flex: 1, fontSize: 14, color: DC.text }}>
                  {bm.note}
                </Text>
                <TouchableOpacity
                  onPress={() => confirmDeleteBookmark(bm)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={`Delete bookmark at ${formatTimeMs(bm.positionMs)}`}
                >
                  <Ionicons name="trash-outline" size={18} color={DC.textSubtle} />
                </TouchableOpacity>
              </TouchableOpacity>
            )}
          />
        ) : null}

        {/* Smart Skip Floating Controls: Manual "Skip Ad" button OR Auto "Skipped Ad · Undo" pill */}
        {effectiveRules.smartSkipMode === 'manual' &&
        playback.activeAdSegment &&
        !isScrubbing ? (
          <View pointerEvents="box-none" style={styles.smartSkipFloatingWrap}>
            <TouchableOpacity
              onPress={() => {
                haptic();
                skipActiveAdSegment().catch(() => {});
              }}
              activeOpacity={0.85}
              style={[
                styles.manualSkipAdBtn,
                {
                  backgroundColor: playerAccent,
                  borderColor: 'rgba(255,255,255,0.22)',
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Skip active sponsor ad"
            >
              <Ionicons name="play-skip-forward" size={16} color={playerAccentText} />
              <Text style={[styles.manualSkipAdText, { color: playerAccentText }]}>
                {playback.activeAdSegment.sponsor
                  ? `Skip ${playback.activeAdSegment.sponsor} Ad`
                  : 'Skip Ad'}
                {' '}
                (
                {formatAdDurationShort(
                  Math.max(1, playback.activeAdSegment.endSec - playback.positionMs / 1000)
                )}
                )
              </Text>
            </TouchableOpacity>
          </View>
        ) : playback.lastSmartSkipNotice ? (
          <View pointerEvents="box-none" style={styles.smartSkipFloatingWrap}>
            <View style={styles.smartSkipUndoPill}>
              <Ionicons name="play-skip-forward" size={14} color={playerAccent} />
              <Text numberOfLines={1} style={styles.smartSkipUndoLabel}>
                {playback.lastSmartSkipNotice.sponsor
                  ? `Skipped ${playback.lastSmartSkipNotice.sponsor} Ad (${formatAdDurationShort(playback.lastSmartSkipNotice.savedSec)})`
                  : `Skipped Ad (${formatAdDurationShort(playback.lastSmartSkipNotice.savedSec)})`}
              </Text>
              <TouchableOpacity
                onPress={() => {
                  haptic();
                  undoLastSmartSkip().catch(() => {});
                }}
                hitSlop={8}
                style={styles.smartSkipUndoBtn}
                accessibilityRole="button"
                accessibilityLabel="Undo skipped ad"
              >
                <Text style={[styles.smartSkipUndoBtnText, { color: playerAccent }]}>
                  Undo
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : null}

        {/* Exact Downcast Center Translucent HUD Toast (works across Notes, Artwork & Video!) */}
        {hudMessage ? (
          <View pointerEvents="none" style={styles.hudCenterOverlay}>
            <View style={styles.hudBox}>
              <Text style={styles.hudBoxText}>{hudMessage}</Text>
            </View>
          </View>
        ) : null}
      </View>

      {playback.playbackError ? (
        <View style={[styles.errorBar, { backgroundColor: theme.colors.destructive }]}>
          <Text numberOfLines={2} style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>
            {playback.playbackError}
          </Text>
        </View>
      ) : null}

      {/* 6. Bottom Downcast Dock: Full-width Scrubber + Transport + Volume + Utilities */}
      <View style={[styles.bottomDock, { backgroundColor: DC.chromeBg }]}>
        {/* Full-width Slim Scrubber */}
        <View style={styles.scrubberWrap}>
          <AdjustableControl
            label="Playback position"
            valueText={playbackPositionValueText(displayPosMs, knownDurationMs)}
            disabled={!hasDuration}
            onIncrement={() => seekByA11yStep(SEEK_A11Y_STEP_MS)}
            onDecrement={() => seekByA11yStep(-SEEK_A11Y_STEP_MS)}
          >
            <Slider
              style={styles.edgeSlider}
              disabled={!hasDuration}
              minimumValue={0}
              maximumValue={hasDuration ? knownDurationMs : 1}
              value={hasDuration ? Math.min(displayPosMs, knownDurationMs) : 0}
              minimumTrackTintColor={playerAccent}
              maximumTrackTintColor={DC.scrubberTrack}
              thumbTintColor={playerAccent}
              onSlidingStart={(val) => {
                if (!hasDuration) return;
                scrubEpisodeIdRef.current = episode.id;
                setIsScrubbing(true);
                setScrubValueMs(val);
              }}
              onValueChange={(val) => {
                if (hasDuration && scrubEpisodeIdRef.current === episode.id) {
                  setScrubValueMs(val);
                }
              }}
              onSlidingComplete={(val) => {
                const startedForId = scrubEpisodeIdRef.current;
                scrubEpisodeIdRef.current = null;
                setIsScrubbing(false);
                if (!hasDuration || startedForId !== episode.id) return;
                seekToMs(Math.round(val)).catch(() => {});
              }}
            />
          </AdjustableControl>
          <View style={styles.timeRow}>
            <Text style={styles.timeText}>{formatTimeMs(displayPosMs)}</Text>
            {playback.isBuffering ? (
              <Text style={[styles.centerStatusText, { color: playerAccent }]}>
                Buffering…
              </Text>
            ) : settings.smartSpeed && playback.smartSpeedTrimming ? (
              <View style={styles.trimPulseBadge}>
                <Ionicons name="flash" size={11} color={playerAccent} />
                <Text style={[styles.centerStatusText, { color: playerAccent }]}>
                  Trimming silence
                </Text>
              </View>
            ) : null}
            <Text style={styles.timeText}>
              {hasDuration
                ? settings.showRemainingTime
                  ? `-${formatTimeMs(remainingMs)}`
                  : formatTimeMs(knownDurationMs)
                : '--:--'}
            </Text>
          </View>
        </View>

        {/* Primary Transport Row: Continuous Play | ⏮ | ⏸/▶ | ⏭ | 1¼X + ⚡ */}
        <View style={styles.transportRow}>
          {/* Continuous Play Toggle (Circled in user screenshot!) */}
          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => {
              haptic();
              toggleContinuousPlayForActiveContext()
                .then((nextEnabled) =>
                  showHud(nextEnabled ? 'Continuous play enabled' : 'Continuous play disabled')
                )
                .catch(alertControlNotChanged("Couldn't Change Continuous Play"));
            }}
            hitSlop={10}
            style={styles.sideControlBtn}
            accessibilityLabel={
              continuousPlayActive
                ? 'Continuous play enabled'
                : 'Continuous play disabled'
            }
          >
            <Ionicons
              name="repeat"
              size={25}
              color={continuousPlayActive ? playerAccent : DC.textSubtle}
            />
          </TouchableOpacity>

          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => {
              haptic();
              skipToPreviousChapter().catch(() => {});
            }}
            hitSlop={8}
            style={styles.transportBtn}
            accessibilityLabel="Previous Chapter or Episode"
          >
            <Ionicons name="play-skip-back" size={30} color={DC.text} />
          </TouchableOpacity>

          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => {
              haptic();
              togglePlayPause().catch((err) =>
                Alert.alert(
                  'Playback Error',
                  err instanceof Error ? err.message : String(err)
                )
              );
            }}
            hitSlop={8}
            style={styles.playPauseBtn}
            accessibilityLabel={playback.isPlaying ? 'Pause' : 'Play'}
          >
            {playback.isBuffering ? (
              <ActivityIndicator size="large" color={DC.text} />
            ) : (
              <Ionicons
                name={playback.isPlaying ? 'pause' : 'play'}
                size={42}
                color={DC.text}
                style={!playback.isPlaying ? { marginLeft: 4 } : undefined}
              />
            )}
          </TouchableOpacity>

          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => {
              haptic();
              skipToNextChapter().catch(() => {});
            }}
            hitSlop={8}
            style={styles.transportBtn}
            accessibilityLabel="Next Chapter or Episode"
          >
            <Ionicons name="play-skip-forward" size={30} color={DC.text} />
          </TouchableOpacity>

          {/* Speed (1¼X) + Overcast Smart Speed (⚡) Right Next To Each Other */}
          <View style={styles.speedSmartCluster}>
            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => {
                haptic();
                setSpeedDraft(null);
                setSaveSpeedPerPodcast(
                  Boolean(
                    podcast &&
                      podcast.settings.playbackSpeed !== null &&
                      podcast.settings.playbackSpeed !== undefined
                  )
                );
                setSpeedSheetVisible(true);
              }}
              onLongPress={() => {
                haptic();
                cyclePlaybackSpeed()
                  .then((next) => showHud(`Speed ${formatSpeedFraction(next)}`))
                  .catch(alertControlNotChanged("Couldn't Change Speed"));
              }}
              delayLongPress={280}
              hitSlop={6}
              style={styles.speedFractionBtn}
              accessibilityLabel={`Playback speed ${formatSpeed(playback.playbackSpeed)}. Tap for speed and Smart Speed controls, hold to cycle presets`}
            >
              <Text style={[styles.speedFractionText, { color: playerAccent }]}>
                {formatSpeedFraction(playback.playbackSpeed)}
              </Text>
            </TouchableOpacity>

            {!isVideo ? (
              <TouchableOpacity
                accessibilityRole="button"
                onPress={() => {
                  haptic();
                  const next = !settings.smartSpeed;
                  setSmartSpeedEnabled(next)
                    .then(() => showHud(next ? 'Smart Speed enabled' : 'Smart Speed disabled'))
                    .catch(alertControlNotChanged("Couldn't Change Smart Speed"));
                }}
                hitSlop={6}
                style={[
                  styles.smartSpeedMiniBtn,
                  settings.smartSpeed && {
                    backgroundColor: DC.bannerBg,
                    borderColor: playerAccent,
                  },
                ]}
                accessibilityLabel={
                  settings.smartSpeed
                    ? 'Smart Speed silence trimming on'
                    : 'Smart Speed silence trimming off'
                }
              >
                <Ionicons
                  name={settings.smartSpeed ? 'flash' : 'flash-outline'}
                  size={13}
                  color={settings.smartSpeed ? playerAccent : DC.textSubtle}
                />
              </TouchableOpacity>
            ) : null}
          </View>
        </View>

        {/* Inline Hardware-Synced System Volume Slider (iOS MPVolumeView / Android AudioManager) */}
        <View style={styles.volumeRow}>
          <Ionicons name="volume-low" size={16} color={DC.textSubtle} />
          {NativeSystemVolumeView ? (
            <NativeSystemVolumeView
              style={styles.volumeSlider}
              minimumTrackTintColor={playerAccent}
              maximumTrackTintColor={DC.scrubberTrack}
              thumbTintColor="#FFFFFF"
            />
          ) : (
            <AdjustableControl
              label="Volume"
              valueText={percentValueText(volumeLevel)}
              onIncrement={() => stepVolumeByA11y(VOLUME_A11Y_STEP)}
              onDecrement={() => stepVolumeByA11y(-VOLUME_A11Y_STEP)}
              style={styles.volumeControl}
            >
              {useAndroidHardwareVolume ? (
                <Slider
                  style={styles.volumeTrack}
                  minimumValue={0}
                  maximumValue={1}
                  value={hardwareVolume}
                  minimumTrackTintColor={playerAccent}
                  maximumTrackTintColor={DC.scrubberTrack}
                  thumbTintColor="#FFFFFF"
                  onSlidingStart={() => {
                    isDraggingVolumeRef.current = true;
                  }}
                  onValueChange={(val) => {
                    setHardwareVolume(val);
                    setSystemVolume(val);
                  }}
                  onSlidingComplete={(val) => {
                    isDraggingVolumeRef.current = false;
                    setHardwareVolume(val);
                    setSystemVolume(val);
                  }}
                />
              ) : (
                <Slider
                  style={styles.volumeTrack}
                  minimumValue={0}
                  maximumValue={1}
                  value={playback.volume}
                  minimumTrackTintColor={playerAccent}
                  maximumTrackTintColor={DC.scrubberTrack}
                  thumbTintColor="#FFFFFF"
                  onValueChange={(val) => setPlayerVolume(val)}
                />
              )}
            </AdjustableControl>
          )}
          <Ionicons name="volume-high" size={18} color={DC.textSubtle} />
        </View>

        {/* Downcast Bottom Utility Icons: Sleep Timer | Bookmark | Pine Notes | Share/More | AirPlay */}
        <View style={styles.bottomUtilityRow}>
          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => setSleepSheetVisible(true)}
            hitSlop={8}
            style={styles.bottomUtilBtn}
            accessibilityLabel="Sleep Timer"
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Ionicons
                name={sleepBadgeLabel ? 'timer' : 'timer-outline'}
                size={23}
                color={sleepBadgeLabel ? playerAccent : DC.textMuted}
              />
              {sleepBadgeLabel ? (
                <Text style={[styles.sleepInlineLabel, { color: playerAccent }]}>
                  {sleepBadgeLabel}
                </Text>
              ) : null}
            </View>
          </TouchableOpacity>

          <TouchableOpacity
            accessibilityRole="button"
            onPress={async () => {
              haptic();
              const pos = playback.positionMs;
              await addBookmark(episode.id, pos, `Saved at ${formatTimeMs(pos)}`);
              showHud(`Bookmarked ${formatTimeMs(pos)}`);
            }}
            hitSlop={8}
            style={styles.bottomUtilBtn}
            accessibilityLabel="Bookmark Timestamp"
          >
            <Ionicons name="bookmark-outline" size={21} color={DC.textMuted} />
          </TouchableOpacity>

          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => {
              haptic();
              openMyNotesForEpisode(episode, podcast);
            }}
            hitSlop={8}
            style={styles.bottomUtilBtn}
            accessibilityLabel="My Notes"
          >
            <Ionicons
              name="create-outline"
              size={22}
              color={
                (existingEpisodeNote && personalNotesMap[existingEpisodeNote.episodeKey]) ||
                personalNotesMap[noteKeyForEpisode(episode, podcast)]
                  ? playerAccent
                  : DC.textMuted
              }
            />
          </TouchableOpacity>

          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => {
              handleOpenOrCaptureNote().catch(() => {});
            }}
            disabled={capturingNote}
            hitSlop={8}
            style={styles.bottomUtilBtn}
            accessibilityLabel="Notes and Transcripts"
          >
            {capturingNote ? (
              <ActivityIndicator size="small" color={playerAccent} />
            ) : (
              <Ionicons
                name={
                  existingEpisodeNote?.status === 'ready'
                    ? 'document-text'
                    : 'document-text-outline'
                }
                size={22}
                color={
                  existingEpisodeNote?.status === 'ready'
                    ? playerAccent
                    : DC.textMuted
                }
              />
            )}
          </TouchableOpacity>

          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => setMoreSheetVisible(true)}
            hitSlop={8}
            style={styles.bottomUtilBtn}
            accessibilityLabel="Share and Episode Options"
          >
            <Ionicons name="share-outline" size={23} color={DC.textMuted} />
          </TouchableOpacity>

          {effectiveValueBlock ? (
            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => {
                haptic();
                setZapModalVisible(true);
              }}
              hitSlop={8}
              style={styles.bottomUtilBtn}
              accessibilityLabel="Zap Episode via Lightning"
            >
              <View style={styles.zapIconBadge}>
                <Ionicons name="flash" size={15} color="#F59E0B" />
                <Text style={styles.zapPillLabel}>Zap</Text>
              </View>
            </TouchableOpacity>
          ) : null}

          <View style={styles.bottomUtilBtn}>
            {Platform.OS === 'ios' ? (
              NativeAirPlayView ? (
                <NativeAirPlayView
                  tint={DC.textMuted}
                  activeTint={playerAccent}
                  prioritizeVideoDevices={isVideo}
                  style={{ width: 26, height: 26 }}
                />
              ) : (
                <VideoAirPlayButton
                  tint={DC.textMuted}
                  activeTint={playerAccent}
                  style={{ width: 26, height: 26 }}
                />
              )
            ) : (
              <TouchableOpacity
                accessibilityRole="button"
                onPress={() =>
                  Alert.alert(
                    'Audio Output',
                    'Use your Android system media output switcher in Quick Settings to cast or route to Bluetooth devices.'
                  )
                }
                hitSlop={8}
                accessibilityLabel="Audio output"
              >
                <Ionicons name="radio-outline" size={23} color={DC.textMuted} />
              </TouchableOpacity>
            )}
          </View>
        </View>
      </View>

      {/* Speed & Overcast Smart Speed Modal */}
      <Modal
        visible={speedSheetVisible}
        transparent
        animationType="fade"
        onRequestClose={closeSpeedSheet}
      >
        {/* Not accessibility elements: an accessible Pressable merges the sheet into one label. */}
        <Pressable
          accessible={false}
          importantForAccessibility="no"
          style={styles.modalBackdrop}
          onPress={closeSpeedSheet}
        >
          <Pressable
            accessible={false}
            importantForAccessibility="no"
            accessibilityViewIsModal
            onAccessibilityEscape={closeSpeedSheet}
            style={[
              styles.speedSheet,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
                maxHeight: '88%',
                ...horizontalSafePadding(insets, SPEED_SHEET_PADDING),
                paddingBottom: Math.max(20, insets.bottom + 12),
              },
            ]}
            onPress={(e) => e.stopPropagation()}
          >
            <ScrollView
              showsVerticalScrollIndicator={false}
              bounces={false}
              contentContainerStyle={{ paddingBottom: 6 }}
            >
              <Text style={[styles.sheetTitle, { color: theme.colors.text }]}>
                Playback Speed: {formatSpeed(displayedModalSpeed)} ({formatSpeedFraction(displayedModalSpeed)})
              </Text>
            <Text
              style={{ color: theme.colors.textSecondary, fontSize: 12.5, marginTop: 2 }}
            >
              0.5x – {formatSpeed(maxAllowedSpeed)} with automatic voice pitch correction
            </Text>

            <AdjustableControl
              label="Playback speed"
              valueText={speedValueText(displayedModalSpeed)}
              onIncrement={() => stepSpeedByA11y(SPEED_SLIDER_STEP)}
              onDecrement={() => stepSpeedByA11y(-SPEED_SLIDER_STEP)}
            >
              <Slider
                style={{ width: '100%', height: 42, marginTop: 10 }}
                minimumValue={AUDIO_MIN_SPEED}
                maximumValue={maxAllowedSpeed}
                step={SPEED_SLIDER_STEP}
                value={Math.min(maxAllowedSpeed, displayedModalSpeed)}
                minimumTrackTintColor={theme.colors.accent}
                maximumTrackTintColor={theme.colors.scrubberTrack}
                thumbTintColor={theme.colors.accent}
                onValueChange={(val) => setSpeedDraft(snapSpeed(val))}
                onSlidingComplete={commitSpeed}
              />
            </AdjustableControl>

            <View style={styles.presetGrid}>
              {speedPresets.map((rate) => {
                const active = Math.abs(displayedModalSpeed - rate) < 0.02;
                return (
                  <View key={rate} style={styles.presetCell}>
                    <TouchableOpacity
                      accessibilityRole="button"
                      onPress={() => {
                        haptic();
                        setSpeedDraft(null);
                        setPlaybackSpeed(rate, saveSpeedPerPodcast).catch(() => {});
                      }}
                      style={[
                        styles.presetChip,
                        {
                          backgroundColor: active
                            ? theme.colors.accent
                            : theme.colors.surface,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.accentText : theme.colors.text,
                          fontWeight: '700',
                          fontSize: 13,
                        }}
                      >
                        {formatSpeedFraction(rate)}
                      </Text>
                    </TouchableOpacity>
                  </View>
                );
              })}
            </View>

            {/* Studio Broadcast Voice Boost (Audio on iOS; Audio + Video on Android DynamicsProcessing) */}
            {!(Platform.OS === 'ios' && isVideo) ? (
              <View
                style={[
                  styles.smartSpeedCard,
                  {
                    backgroundColor: effectiveRules.voiceBoost
                      ? theme.colors.surfaceHighlight
                      : theme.colors.surface,
                    borderColor: effectiveRules.voiceBoost
                      ? theme.colors.accent
                      : theme.colors.border,
                  },
                ]}
              >
                <Ionicons
                  name={effectiveRules.voiceBoost ? 'mic' : 'mic-outline'}
                  size={20}
                  color={
                    effectiveRules.voiceBoost
                      ? theme.colors.accent
                      : theme.colors.textSecondary
                  }
                />
                <View style={{ flex: 1, marginHorizontal: 10 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '700' }}>
                    Voice Boost &amp; Leveling
                  </Text>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12, marginTop: 2 }}>
                    Levels loud voices down and quiet voices up automatically
                  </Text>
                </View>
                <Switch
                  value={effectiveRules.voiceBoost}
                  onValueChange={(v) => {
                    haptic();
                    setVoiceBoostEnabled(
                      v,
                      podcast?.settings.voiceBoost !== null &&
                        podcast?.settings.voiceBoost !== undefined
                    ).catch(() => {});
                    showHud(v ? 'Voice Boost & Leveling on' : 'Voice Boost & Leveling off');
                  }}
                  trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                  thumbColor={effectiveRules.voiceBoost ? theme.colors.accentText : '#FFFFFF'}
                />
              </View>
            ) : null}

            {/* Overcast-Style Dead-Air Trimming (Smart Speed) right next to Speed */}
            {!isVideo ? (
              <View
                style={[
                  styles.smartSpeedCardCol,
                  {
                    backgroundColor: settings.smartSpeed
                      ? theme.colors.surfaceHighlight
                      : theme.colors.surface,
                    borderColor: settings.smartSpeed
                      ? theme.colors.accent
                      : theme.colors.border,
                  },
                ]}
              >
                <View style={styles.smartSpeedTopRow}>
                  <Ionicons
                    name={settings.smartSpeed ? 'flash' : 'flash-outline'}
                    size={20}
                    color={
                      settings.smartSpeed
                        ? theme.colors.accent
                        : theme.colors.textSecondary
                    }
                  />
                  <View style={{ flex: 1, marginHorizontal: 10 }}>
                    <Text
                      style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '700' }}
                    >
                      Smart Speed (Trim Silence)
                    </Text>
                    <Text
                      style={{ color: theme.colors.textSecondary, fontSize: 12, marginTop: 2 }}
                    >
                      {(() => {
                        const lvl = settings.smartSpeedLevel ?? 'gentle';
                        const desc = SMART_SPEED_DESCRIPTIONS[lvl].detail;
                        return settings.smartSpeedSavedSeconds >= 5
                          ? `${desc} • Saved ${formatSavedDuration(settings.smartSpeedSavedSeconds)}`
                          : desc;
                      })()}
                    </Text>
                  </View>
                  <Switch
                    value={settings.smartSpeed}
                    onValueChange={(v) => {
                      haptic();
                      if (!v) stopSmartSpeedPreview();
                      setSmartSpeedEnabled(v).catch(() => {});
                      showHud(v ? 'Smart Speed enabled' : 'Smart Speed disabled');
                    }}
                    trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                    thumbColor={settings.smartSpeed ? theme.colors.accentText : '#FFFFFF'}
                  />
                </View>

                {settings.smartSpeed ? (
                  <>
                    <View style={styles.smartSpeedChipsRow}>
                      {SMART_SPEED_LEVEL_ORDER.map((levelId) => {
                        const info = SMART_SPEED_DESCRIPTIONS[levelId];
                        const active = (settings.smartSpeedLevel ?? 'gentle') === levelId;
                        return (
                          <TouchableOpacity
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            key={levelId}
                            onPress={() => {
                              haptic();
                              stopSmartSpeedPreview();
                              updateGlobalSettings({ smartSpeedLevel: levelId }).catch(
                                () => {}
                              );
                              showHud(`Smart Speed: ${info.shortLabel}`);
                            }}
                            style={[
                              styles.smartSpeedLevelChip,
                              {
                                backgroundColor: active
                                  ? theme.colors.accent
                                  : theme.colors.surfaceElevated,
                                borderColor: active
                                  ? theme.colors.accent
                                  : theme.colors.border,
                              },
                            ]}
                          >
                            <Text
                              style={{
                                fontSize: 12,
                                fontWeight: '700',
                                color: active
                                  ? theme.colors.accentText
                                  : theme.colors.textSecondary,
                              }}
                            >
                              {info.shortLabel}
                            </Text>
                          </TouchableOpacity>
                        );
                      })}
                    </View>

                    <View style={styles.smartSpeedPreviewRow}>
                      <Text style={{ fontSize: 12, color: theme.colors.textSecondary }}>
                        Pacing example:
                      </Text>
                      {(
                        [
                          { slot: 'off', mode: 'off' as const, label: 'Off' },
                          {
                            slot: 'level',
                            mode: settings.smartSpeedLevel ?? 'gentle',
                            label:
                              SMART_SPEED_DESCRIPTIONS[settings.smartSpeedLevel ?? 'gentle']
                                .shortLabel,
                          },
                        ]
                      ).map((btn) => {
                        const playing = smartSpeedPreviewMode === btn.mode;
                        return (
                          <TouchableOpacity
                            key={btn.slot}
                            hitSlop={6}
                            accessibilityRole="button"
                            accessibilityLabel={
                              playing
                                ? `Stop ${btn.label} pacing example`
                                : `Hear ${btn.label} pacing example`
                            }
                            onPress={() => {
                              haptic();
                              toggleSmartSpeedPreview(btn.mode);
                            }}
                            style={[
                              styles.smartSpeedPreviewBtn,
                              {
                                backgroundColor: playing
                                  ? theme.colors.accent
                                  : theme.colors.surfaceElevated,
                                borderColor: playing
                                  ? theme.colors.accent
                                  : theme.colors.border,
                              },
                            ]}
                          >
                            <Ionicons
                              name={playing ? 'stop' : 'volume-high-outline'}
                              size={13}
                              color={playing ? theme.colors.accentText : theme.colors.text}
                            />
                            <Text
                              style={{
                                fontSize: 12,
                                fontWeight: '600',
                                color: playing ? theme.colors.accentText : theme.colors.text,
                              }}
                            >
                              {playing ? 'Stop' : btn.label}
                            </Text>
                          </TouchableOpacity>
                        );
                      })}
                    </View>
                    {smartSpeedPreviewError ? (
                      <Text
                        style={{
                          fontSize: 12,
                          color: theme.colors.destructive,
                          marginTop: 6,
                          fontWeight: '600',
                        }}
                      >
                        {smartSpeedPreviewError}
                      </Text>
                    ) : null}
                  </>
                ) : null}
              </View>
            ) : null}

            {/* Smart Skip (Auto / Manual / Off) — works for both Audio & Video */}
            <View
              style={[
                styles.smartSpeedCardCol,
                {
                  backgroundColor:
                    effectiveRules.smartSkipMode !== 'off'
                      ? theme.colors.surfaceHighlight
                      : theme.colors.surface,
                  borderColor:
                    effectiveRules.smartSkipMode !== 'off'
                      ? theme.colors.accent
                      : theme.colors.border,
                },
              ]}
            >
              <View style={styles.smartSpeedTopRow}>
                <Ionicons
                  name={
                    effectiveRules.smartSkipMode !== 'off'
                      ? 'play-skip-forward'
                      : 'play-skip-forward-outline'
                  }
                  size={20}
                  color={
                    effectiveRules.smartSkipMode !== 'off'
                      ? theme.colors.accent
                      : theme.colors.textSecondary
                  }
                />
                <View style={{ flex: 1, marginLeft: 10 }}>
                  <Text
                    style={{
                      color: theme.colors.text,
                      fontSize: 15,
                      fontWeight: '600',
                    }}
                  >
                    Smart Skip (Ads)
                  </Text>
                  <Text
                    style={{ color: theme.colors.textSecondary, fontSize: 12, marginTop: 2 }}
                  >
                    {effectiveRules.smartSkipMode === 'auto'
                      ? 'Auto Smart Skip — jumps past detected sponsor reads'
                      : effectiveRules.smartSkipMode === 'manual'
                        ? 'Manual Smart Skip — shows a Skip Ad button on the player'
                        : 'Off — sponsor reads play normally'}
                  </Text>
                </View>
              </View>

              <View style={styles.smartSpeedChipsRow}>
                {(
                  [
                    { id: 'auto', label: 'Auto' },
                    { id: 'manual', label: 'Manual' },
                    { id: 'off', label: 'Off' },
                  ] as Array<{ id: SmartSkipMode; label: string }>
                ).map((opt) => {
                  const active = effectiveRules.smartSkipMode === opt.id;
                  const hasPodOverride =
                    podcast?.settings.smartSkipMode !== null &&
                    podcast?.settings.smartSkipMode !== undefined;
                  return (
                    <TouchableOpacity
                      accessibilityRole="button"
                      key={opt.id}
                      onPress={() => {
                        haptic();
                        setSmartSkipMode(opt.id, hasPodOverride).catch(() => {});
                        showHud(
                          opt.id === 'auto'
                            ? 'Auto Smart Skip enabled'
                            : opt.id === 'manual'
                              ? 'Manual Smart Skip enabled'
                              : 'Smart Skip off'
                        );
                      }}
                      style={[
                        styles.smartSpeedLevelChip,
                        {
                          backgroundColor: active
                            ? theme.colors.accent
                            : theme.colors.surfaceElevated,
                          borderColor: active
                            ? theme.colors.accent
                            : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '600',
                          color: active
                            ? theme.colors.accentText
                            : theme.colors.textSecondary,
                        }}
                      >
                        {opt.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>

            <View
              style={[styles.perShowRow, { borderTopColor: theme.colors.separator }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 14, flex: 1 }}>
                Override speed for “{podcast?.title ?? 'this podcast'}” only
              </Text>
              <Switch
                value={saveSpeedPerPodcast}
                onValueChange={(v) => {
                  setSaveSpeedPerPodcast(v);
                  if (v) {
                    setPlaybackSpeed(playback.playbackSpeed, true).catch(() => {});
                  } else {
                    clearCurrentPodcastSpeedOverride().catch(() => {});
                  }
                }}
                trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                thumbColor={saveSpeedPerPodcast ? theme.colors.accentText : '#FFFFFF'}
              />
            </View>
            </ScrollView>

            <TouchableOpacity
              accessibilityRole="button"
              onPress={closeSpeedSheet}
              style={[styles.doneBtn, { backgroundColor: theme.colors.accent }]}
            >
              <Text
                style={{ color: theme.colors.accentText, fontWeight: '700', fontSize: 15 }}
              >
                Done
              </Text>
            </TouchableOpacity>
          </Pressable>
        </Pressable>
      </Modal>

      {/* Sleep Timer Sheet */}
      <ActionSheetModal
        visible={sleepSheetVisible}
        title="Sleep Timer"
        subtitle={
          sleepBadgeLabel
            ? `Active: ${sleepBadgeLabel} (fades out gently before pausing)`
            : 'Automatically pause playback with a gentle fade-out'
        }
        items={[
          ...(playback.sleepTimer.type === 'duration'
            ? [
                {
                  label: 'Extend Timer (+5 minutes)',
                  icon: 'add-circle-outline' as const,
                  onPress: () => extendSleepTimer(5),
                },
              ]
            : []),
          ...(playback.sleepTimer.type !== 'off'
            ? [
                {
                  label: 'Turn Off Sleep Timer',
                  icon: 'close-circle-outline' as const,
                  destructive: true,
                  onPress: () => setSleepTimer({ type: 'off' }),
                },
              ]
            : []),
          ...SLEEP_TIMER_MINUTES.map((mins) => ({
            label: `${mins} Minutes`,
            icon: 'timer-outline' as const,
            onPress: () => {
              setSleepTimer({
                type: 'duration',
                endsAtMs: Date.now() + mins * 60000,
                durationMinutes: mins,
              });
              showHud(`Sleep timer: ${mins}m`);
            },
          })),
          {
            label: 'End of Current Episode',
            icon: 'stop-circle-outline' as const,
            selected: playback.sleepTimer.type === 'end_of_episode',
            onPress: () => {
              setSleepTimer({ type: 'end_of_episode' });
              showHud('Sleep at end of episode');
            },
          },
          ...(episode.chapters.length > 0
            ? [
                {
                  label: 'End of Current Chapter',
                  icon: 'list-outline' as const,
                  selected: playback.sleepTimer.type === 'end_of_chapter',
                  onPress: () => {
                    setSleepTimer({ type: 'end_of_chapter' });
                    showHud('Sleep at end of chapter');
                  },
                },
              ]
            : []),
        ]}
        onClose={() => setSleepSheetVisible(false)}
        theme={theme}
      />

      {/* Share & More Player Actions Sheet */}
      <ActionSheetModal
        visible={moreSheetVisible}
        title={episode.title}
        items={[
          ...(effectiveValueBlock
            ? [
                {
                  label: 'Episode Zap (Lightning)',
                  icon: 'flash-outline' as const,
                  onPress: () => setTimeout(() => setZapModalVisible(true), 60),
                },
              ]
            : []),
          {
            label:
              existingEpisodeNote?.status === 'ready'
                ? 'Open Notes & Transcripts'
                : 'Generate Notes & Transcripts',
            icon: 'document-text-outline',
            onPress: () => {
              setTimeout(() => {
                handleOpenOrCaptureNote().catch(() => {});
              }, 60);
            },
          },
          {
            label: 'Share Episode & Current Timestamp',
            icon: 'share-outline',
            onPress: () => {
              Share.share({
                title: episode.title,
                message: appendShareUrl(
                  `Listening to "${episode.title}" (${podcast?.title ?? ''}) at ${formatTimeMs(playback.positionMs)}`,
                  shareableEpisodeUrl(episode, podcast)
                ),
              }).catch(() => {});
            },
          },
          {
            label: episode.isStarred ? 'Remove Star' : 'Star / Lock Episode',
            icon: episode.isStarred ? 'star' : 'star-outline',
            onPress: () => {
              toggleEpisodeStarred(episode.id).catch(() => {});
              showHud(episode.isStarred ? 'Star removed' : 'Episode starred');
            },
          },
          {
            label: 'Episode Details, Transcript & Bookmarks',
            icon: 'document-text-outline',
            onPress: () => {
              dismissPlayer();
              router.push(`/episode/${encodeURIComponent(episode.id)}`);
            },
          },
          ...(podcast
            ? [
                {
                  label: 'Per-Podcast Settings',
                  icon: 'settings-outline' as const,
                  onPress: () => {
                    dismissPlayer();
                    router.push(`/podcast/${encodeURIComponent(podcast.id)}/settings`);
                  },
                },
              ]
            : []),
          {
            label: 'Mark Played & Play Next',
            icon: 'checkmark-done-outline',
            onPress: async () => {
              try {
                await setEpisodePlayed(episode.id, true);
                await playNextEpisode();
              } catch (err) {
                Alert.alert(
                  'Playback Error',
                  err instanceof Error ? err.message : String(err)
                );
              }
            },
          },
          {
            label: 'All Episode Actions…',
            icon: 'ellipsis-horizontal-circle-outline',
            onPress: () => setTimeout(() => setEpisodeActionsVisible(true), 60),
          },
        ]}
        onClose={() => setMoreSheetVisible(false)}
        theme={theme}
      />

      <EpisodeActionSheet
        episodeId={episode.id}
        visible={episodeActionsVisible}
        onClose={() => setEpisodeActionsVisible(false)}
        theme={theme}
      />

      {effectiveValueBlock ? (
        <BoostZapModal
          visible={zapModalVisible}
          onClose={() => setZapModalVisible(false)}
          valueBlock={effectiveValueBlock}
          podcastTitle={showTitle}
          feedUrl={podcast?.feedUrl ?? ''}
          episodeTitle={episode.title}
          episodeGuid={episode.guid}
          positionMs={playback.positionMs}
          zapTarget="episode"
          theme={theme}
        />
      ) : null}
      {notesCreditsSheet}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topSkipBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingBottom: 6,
    minHeight: 48,
    zIndex: 30,
    elevation: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backChevronBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickSkipsRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingHorizontal: 2,
  },
  quickSkipBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    minWidth: 50,
    minHeight: 44,
    paddingHorizontal: 6,
    paddingVertical: 8,
  },
  quickSkipText: {
    color: DC.text,
    fontSize: 15,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  topActionBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyTitle: {
    flex: 1,
    textAlign: 'center',
    fontSize: 16,
    fontWeight: '600',
  },
  metaHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 12,
  },
  metaTextCol: {
    flex: 1,
  },
  metaPodcastTitle: {
    color: DC.textMuted,
    fontSize: 14,
    fontWeight: '400',
  },
  metaEpisodeTitle: {
    color: DC.text,
    fontSize: 16,
    fontWeight: '600',
    marginTop: 2,
    lineHeight: 21,
  },
  contextStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  contextStripText: {
    color: DC.textMuted,
    fontSize: 12,
    flex: 1,
    marginRight: 10,
  },
  contextStripDate: {
    color: DC.textMuted,
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  pillBar: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  pillRow: {
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 6,
  },
  pillBtn: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
  },
  pillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  stageArea: {
    flex: 1,
    position: 'relative',
  },
  stageScroll: {
    flex: 1,
  },
  notesContent: {
    flexGrow: 1,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 24,
  },
  activeChapterBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: DC.bannerBg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: DC.divider,
    marginBottom: 12,
  },
  switchVideoBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: DC.bannerBg,
    marginBottom: 10,
  },
  switchVideoPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 16,
    backgroundColor: DC.bannerBg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: DC.divider,
  },
  switchVideoPillText: {
    color: DC.text,
    fontSize: 13,
    fontWeight: '700',
  },
  zapIconBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    paddingHorizontal: 9,
    height: 28,
    borderRadius: 14,
    backgroundColor: 'rgba(245, 158, 11, 0.2)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(245, 158, 11, 0.5)',
  },
  zapPillLabel: {
    color: '#F59E0B',
    fontSize: 12,
    fontWeight: '700',
  },
  activeChapterText: {
    color: DC.text,
    fontSize: 12.5,
    fontWeight: '600',
    flex: 1,
  },
  emptyNotesWrap: {
    paddingVertical: 40,
    alignItems: 'center',
  },
  emptyNotesText: {
    color: DC.textMuted,
    fontSize: 15,
  },
  notesBody: {
    color: DC.text,
    fontSize: 17,
    lineHeight: 24,
    fontWeight: '400',
  },
  notesLink: {
    color: DC.text,
    textDecorationLine: 'underline',
  },
  notesTimestamp: {
    color: DC.text,
    fontWeight: '700',
  },
  artworkStage: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    // `playerArtworkSize` keeps the artwork inside this padding.
    paddingHorizontal: ARTWORK_STAGE_PADDING_X,
    // Below the smallest artwork a stage cannot fit everything; it then clips rather than
    // spreading over the tab strip above it or the scrubber below it.
    overflow: 'hidden',
  },
  artworkCaption: { alignItems: 'center' },
  artworkShadow: {
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 6,
  },
  artworkChapterPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 16,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 14,
    backgroundColor: DC.bannerBg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: DC.divider,
  },
  artworkChapterText: {
    color: DC.text,
    fontSize: 12.5,
    fontWeight: '600',
    maxWidth: 260,
  },
  gestureHint: {
    color: DC.textSubtle,
    fontSize: 11.5,
    marginTop: 14,
  },
  videoContainer: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  videoChapterLabel: {
    color: DC.text,
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 10,
  },
  listItemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  addMarkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  bookmarksNoteBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  emptyCenter: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 48,
  },
  hudCenterOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 20,
  },
  smartSkipFloatingWrap: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 12,
    alignItems: 'center',
    zIndex: 18,
  },
  manualSkipAdBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 11,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  manualSkipAdText: {
    fontSize: 15,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  smartSkipUndoPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    maxWidth: '94%',
    paddingLeft: 14,
    paddingRight: 8,
    paddingVertical: 8,
    borderRadius: 22,
    backgroundColor: 'rgba(22, 24, 22, 0.94)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255, 255, 255, 0.16)',
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 5,
  },
  smartSkipUndoLabel: {
    color: DC.text,
    fontSize: 13,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
    flexShrink: 1,
  },
  smartSkipUndoBtn: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
  },
  smartSkipUndoBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  hudBox: {
    backgroundColor: DC.hudBg,
    paddingHorizontal: 24,
    paddingVertical: 18,
    borderRadius: 14,
    maxWidth: '82%',
    shadowColor: '#000',
    shadowOpacity: 0.3,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  hudBoxText: {
    color: DC.hudText,
    fontSize: 17,
    fontWeight: '600',
    textAlign: 'center',
  },
  errorBar: {
    marginHorizontal: 14,
    marginTop: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
  },
  bottomDock: {
    paddingTop: 2,
    paddingBottom: 6,
  },
  scrubberWrap: {
    paddingHorizontal: 10,
  },
  edgeSlider: {
    width: '100%',
    height: 28,
  },
  timeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    marginTop: -4,
  },
  timeText: {
    color: DC.text,
    fontSize: 12.5,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  centerStatusText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  trimPulseBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  transportRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 8,
  },
  sideControlBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  transportBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playPauseBtn: {
    width: 56,
    height: 56,
    alignItems: 'center',
    justifyContent: 'center',
  },
  speedSmartCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 5,
    minWidth: 60,
  },
  speedFractionBtn: {
    paddingHorizontal: 4,
    paddingVertical: 6,
  },
  speedFractionText: {
    color: DC.text,
    fontSize: 16.5,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  smartSpeedMiniBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: DC.divider,
    alignItems: 'center',
    justifyContent: 'center',
  },
  volumeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 4,
    gap: 10,
  },
  volumeSlider: {
    flex: 1,
    height: 30,
  },
  volumeControl: {
    flex: 1,
  },
  volumeTrack: {
    width: '100%',
    height: 30,
  },
  bottomUtilityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingTop: 6,
    paddingBottom: 4,
    paddingHorizontal: 14,
  },
  bottomUtilBtn: {
    minWidth: 52,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sleepInlineLabel: {
    color: DC.text,
    fontSize: 11.5,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.58)',
    justifyContent: 'flex-end',
  },
  speedSheet: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    padding: SPEED_SHEET_PADDING,
    paddingBottom: 32,
  },
  sheetTitle: { fontSize: 17, fontWeight: '600' },
  // Cells split the row exactly. Each pads half a gap on both sides, and the grid's negative
  // margin takes that back at the edges, so the outer chips line up with the slider and the
  // cards at any sheet width. (Three 31% chips left 7% of the row, less the gaps, empty.)
  presetGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    rowGap: SPEED_PRESET_GAP,
    marginHorizontal: -SPEED_PRESET_GAP / 2,
    marginTop: 10,
  },
  presetCell: {
    width: `${100 / SPEED_PRESET_COLUMNS}%`,
    paddingHorizontal: SPEED_PRESET_GAP / 2,
  },
  presetChip: {
    paddingVertical: 10,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: 'center',
  },
  smartSpeedCard: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 14,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 12,
    borderWidth: 1,
  },
  smartSpeedCardCol: {
    marginTop: 14,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 12,
    borderWidth: 1,
  },
  smartSpeedTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  smartSpeedChipsRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 10,
  },
  smartSpeedLevelChip: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
  },
  smartSpeedPreviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 10,
  },
  smartSpeedPreviewBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
  },
  perShowRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  doneBtn: {
    marginTop: 16,
    height: 44,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

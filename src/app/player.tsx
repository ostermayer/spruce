import { isSubscribedShow } from '../engine/library/hiddenShows';
import { showRoute } from '../engine/discovery/previewModel';
import React, {
  ComponentRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  AccessibilityActionEvent,
  AccessibilityActionInfo,
  ActivityIndicator,
  AppState,
  FlatList,
  LayoutChangeEvent,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Text } from '../components/ScaledText';
import {
  TextArea,
  TextChrome,
  useAreaContentAppFactor,
  useChromeAppFactor,
  useChromeRaise,
} from '../theme/textSizeContext';
import { type Edge, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar, useVerticalBarEdgeIOS } from 'expo-status-bar';
import { router, useFocusEffect, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import Slider from '@react-native-community/slider';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { VideoAirPlayButton } from 'expo-video';
import Svg, { Path } from 'react-native-svg';
import { useShallow } from 'zustand/react/shallow';
import { getNativeAirPlayRoutePickerView } from '../../modules/pine-system-volume';
import {
  getPlayIntentMark,
  isPlayIntentCurrent,
  usePineStore,
} from '../store/usePineStore';
import {
  buildPodcastsMap,
  findEpisodeById,
  findPodcastById,
  getEpisodesByIdMap,
} from '../engine/library/lookupIndex';
import { usePineTheme } from '../theme/theme';
import { PlayerPalette, resolvePlayerPalette } from '../theme/playerPalette';
import { switchColors } from '../theme/switchColors';
import { isChapterImageMissing, resolveChapterImageUri } from '../engine/storage/chapterImages';
import { useEpisodeChapters } from '../components/useEpisodeChapters';
import { chapterPictureUrl } from '../engine/parser/chapterSource';
import {
  resolveEpisodeArtwork,
  resolvePodcastArtwork,
} from '../engine/utils/artwork';
import { hapticImpact } from '../engine/utils/haptics';
import {
  Chapter,
  Episode,
  EpisodeBookmark,
  GlobalSettings,
  Podcast,
  SleepTimerMode,
  SmartSkipMode,
} from '../models/types';
import { PodcastArtwork } from '../components/PodcastArtwork';
import { AdjustableControl } from '../components/AdjustableControl';
import { ChapterScrubberMarks } from '../components/ChapterScrubberMarks';
import {
  ANDROID_THUMB_TRAVEL_INSET,
  ANDROID_TRACK_HEIGHT,
  ChapterMarker,
  chapterIndexAtPosition,
  chapterTitleAtIndex,
  computeChapterMarkerOffsets,
  createScrubChapterChannel,
  EMPTY_HIDDEN_MARKER_RANGE,
  findHiddenMarkerRange,
  hasInteriorChapter,
  knobHideRadius,
  knobTravelInset,
  needsScrubReleaseResync,
  ScrubChapterChannel,
  scrubberKnobSize,
  sliderStepMs,
  sliderThumbCenterX,
  sliderTrackHeight,
} from '../engine/playback/chapterMarkers';
import { useArchivePlaybackShowTitle } from '../components/useArchivePlayback';
import {
  confirmNotesCaptureCost,
  resumeCaptureAfterSheetClosed,
} from '../components/confirmNotesCapture';
import { VideoPodcastStage } from '../components/VideoPodcastStage';
import { InlineYoutubeStage } from '../components/InlineYoutubeStage';
import { currentInlineTransport } from '../engine/playback/inlineYoutube';
import { VideoPosterStage } from '../components/VideoPosterStage';
import { ArtworkViewerModal } from '../components/ArtworkViewerModal';
import { VideoSyncNudgeBar } from '../components/WatchVideoControl';
import { useWatchVideoAction } from '../components/useWatchVideoAction';
import { BoostZapModal } from '../components/BoostZapModal';
import { NotesCreditsModal } from '../components/NotesPaywallModal';
import {
  ActionSheetModal,
  confirmAction,
  EpisodeActionsCircleIcon,
} from '../components/DowncastUI';
import { EpisodeActionSheet } from '../components/EpisodeActionSheet';
import { ShowNotesView } from '../components/ShowNotesView';
import {
  activeShowNoteTimestampIndex,
  parseShowNotes,
  ShowNotesDocument,
  ShowNoteTimestamp,
  showNoteTimestamps,
} from '../engine/utils/showNotesDocument';
import { openMyNotesForEpisode } from '../components/notes/myNotesNavigation';
import { stopSmartSpeedPreview, useSmartSpeedPreview } from '../components/useSmartSpeedPreview';
import {
  SMART_SPEED_DESCRIPTIONS,
  SMART_SPEED_LEVEL_ORDER,
  smartSpeedCappedNotice,
} from '../engine/playback/smartSpeedPreview';
import {
  findActiveChapterIndex,
  isPastChapterEnd,
  resolveChapterArtwork,
  sortChaptersByStart,
} from '../engine/playback/chapterNavigation';
import { resolvePlayerTapZone } from '../engine/playback/playerGestures';
import {
  formatTapSeekOverlay,
  registerTapSeek,
  TAP_SEEK_COMBO_WINDOW_MS,
  TapSeekState,
} from '../engine/playback/tapSeek';
import { formatAdDurationShort, SmartSkipSegment } from '../engine/playback/smartSkip';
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
  formatSpeedFraction,
  formatTimeMs,
} from '../engine/utils/formatters';
import { deleteBookmarkConfirmation } from '../engine/utils/confirmationCopy';
import { resolveScrubberDurationMs } from '../engine/utils/playbackDisplay';
import { appendShareUrl, shareableEpisodeUrl } from '../engine/utils/shareUrls';
import { playbackPositionValueText, stepWithinRange } from '../engine/utils/uiLabels';
import { fullScreenTopPadding, horizontalSafePadding } from '../components/layoutMath';
import { SpeedPicker } from '../components/SpeedPicker';
import { clampSpeed, formatSpeedLabel } from '../engine/playback/speedSteps';
import { wantsPlayback } from '../engine/playback/playbackGuards';
import { hasNativeAlternateMedia } from '../engine/playback/videoSources';
import {
  buildStableQueueEntries,
  defaultPlayerTab,
  keepPlayerTab,
  PlayerTabFacts,
  PlayerViewTab,
  playerTabsFor,
  StableQueueEntry,
  videoSourceLabel,
  videoTabStage,
  hudPlacement,
  inlineVisibility,
  playerStageLayout,
  playerStageMinHeight,
  posterFrameSize,
  videoFrameSize,
} from '../engine/playback/playerTabs';
import { clearInlineCovers, whileCoveringPlayer } from '../engine/playback/inlineCovers';
import { PineDatabase } from '../engine/storage/database';
import { YoutubeNoticeCard } from '../components/YoutubeNoticeCard';
import {
  isCurrentYoutubeAgreement,
  markYoutubeNoticeRead,
  YOUTUBE_NOTICE_VERSION,
  YOUTUBE_TERMS_INFO_LABEL,
  YOUTUBE_TERMS_LINKS,
} from '../engine/playback/youtubeTerms';
import { alertOverPlayer, useInlineCovered } from '../components/useInlineCover';
import { useSmartSpeedSwitch } from '../components/useSmartSpeedSwitch';

const PLAYER_TAB_LABELS: Record<PlayerViewTab, string> = {
  notes: 'Notes',
  video: 'Video',
  chapters: 'Chapters',
  queue: 'Queue',
  marks: 'Marks',
};

/** With Text Size raising chapters, a chapter title keeps at least this share of its row. */
const CHAPTER_TITLE_MIN_SHARE = '50%';
/** The Chapters tab's number column at 100%. */
const CHAPTER_NUMBER_WIDTH = 26;
/** The Marks tab's timestamp column at 100%. */
const BOOKMARK_TIME_WIDTH = 64;
// One VoiceOver swipe up or down on the seek slider.
const SEEK_A11Y_STEP_MS = 30_000;
// The player draws its own top bar, so only these edges come from the safe area. The sides
// keep controls clear of iPhone Duo's side camera and vertical status bar.
const PLAYER_SAFE_AREA_EDGES: Edge[] = ['bottom', 'left', 'right'];
const SPEED_SHEET_PADDING = 16;
const SLEEP_TIMER_MINUTES = [5, 10, 15, 30, 45, 60];
/** Room between the status bar and the header row, now that the header is the top of the player. */
const META_HEADER_TOP_GAP = 6;

// The native AirPlay view (iOS AVRoutePickerView), resolved once so it keeps its identity
// across renders. The player has no volume control: the phone's buttons set the volume.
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

/** Memoized color-only style overrides derived once per theme; layout stays in static `styles`. */
function createPlayerThemeStyles(palette: PlayerPalette) {
  return StyleSheet.create({
    bg: { backgroundColor: palette.bg },
    chromeBg: { backgroundColor: palette.chromeBg },
    headerBg: { backgroundColor: palette.headerBg },
    notesBg: { backgroundColor: palette.notesBg },
    stripBg: { backgroundColor: palette.stripBg, borderBottomColor: palette.divider },
    bannerCard: { backgroundColor: palette.bannerBg, borderColor: palette.divider },
    bannerSurface: { backgroundColor: palette.bannerBg },
    bottomDockSurface: { backgroundColor: palette.chromeBg, borderTopColor: palette.divider },
    text: { color: palette.text },
    textMuted: { color: palette.textMuted },
    accentText: { color: palette.accent },
    accentOnBannerText: { color: palette.accentOnBanner },
    dividerBottom: { borderBottomColor: palette.divider },
    smartSpeedBtn: { borderColor: palette.divider },
    smartSpeedBtnActive: { backgroundColor: palette.bannerBg, borderColor: palette.accentOnBanner },
    activeTabPill: { backgroundColor: palette.bannerBg, borderColor: palette.accentOnBanner },
    zapBadge: { backgroundColor: palette.zapBg, borderColor: palette.zapBorder },
    zapLabel: { color: palette.zapColor },
    floatingPill: { backgroundColor: palette.floatingPillBg, borderColor: palette.floatingPillBorder },
    smartSkipUndoBtnBg: { backgroundColor: palette.bannerBg },
    hudBox: { backgroundColor: palette.hudBg },
    hudText: { color: palette.hudText },
  });
}

/**
 * Play/Pause from a gesture, with its HUD. While the player shows an error (a dead source,
 * possibly unpaid Archive storage), "Playing" waits until playback really starts.
 */
function togglePlayPauseWithHud(
  togglePlayPause: () => Promise<void>,
  showHud: (msg: string) => void
): void {
  const inline = currentInlineTransport();
  if (inline) {
    // The store hands the toggle to the video playing inline.
    const wasPlaying = inline.isPlaying();
    togglePlayPause().catch(() => {});
    showHud(wasPlaying ? 'Paused' : 'Playing');
    return;
  }
  const playback = usePineStore.getState().playback;
  const isPlaying = wantsPlayback(playback);
  const { playbackError } = playback;
  const toggled = togglePlayPause();
  if (isPlaying || !playbackError) {
    toggled.catch(() => {});
    showHud(isPlaying ? 'Paused' : 'Playing');
    return;
  }
  toggled
    .then(() => {
      if (wantsPlayback(usePineStore.getState().playback)) showHud('Playing');
    })
    .catch(() => {});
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

const selectSmartSpeedSavedSeconds = (
  s: ReturnType<typeof usePineStore.getState>
): number =>
  (s as { smartSpeedSavedSeconds?: number }).smartSpeedSavedSeconds ??
  s.settings.smartSpeedSavedSeconds;

/**
 * Crisp Apple Podcasts / Overcast-style circular `-30` / `+30` skip icon.
 * Uses native system typography (San Francisco on iOS) with zero custom fontFamily.
 */
const Skip30Icon = React.memo(function Skip30Icon({
  direction,
  size = 34,
  color,
}: {
  direction: 'back' | 'forward';
  size?: number;
  color: string;
}) {
  const isBack = direction === 'back';
  const arcPath = isBack
    ? 'M 7.61 14 A 12 12 0 1 0 18 8'
    : 'M 28.39 14 A 12 12 0 1 1 18 8';
  const arrowPath = isBack
    ? 'M 21.5 4.5 L 17.4 8 L 21.5 11.5'
    : 'M 14.5 4.5 L 18.6 8 L 14.5 11.5';
  return (
    <View style={[styles.skip30Wrap, { width: size, height: size }]}>
      <Svg width={size} height={size} viewBox="0 0 36 36">
        <Path
          d={arcPath}
          fill="none"
          stroke={color}
          strokeWidth="2.2"
          strokeLinecap="round"
        />
        <Path
          d={arrowPath}
          fill="none"
          stroke={color}
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </Svg>
      <View pointerEvents="none" style={styles.skip30DigitsOverlay}>
        <Text allowFontScaling={false} style={[styles.skip30Digits, { color }]}>
          30
        </Text>
      </View>
    </View>
  );
});

/**
 * YouTube-style translucent side overlay displayed during an active left/right tap-to-seek
 * combo. Pure declarative render (no continuous animation loop) so idle battery cost is zero.
 */
const TapSeekOverlay = React.memo(function TapSeekOverlay({
  state,
  palette,
}: {
  state: TapSeekState | null;
  palette: PlayerPalette;
}) {
  if (!state) return null;
  const copy = formatTapSeekOverlay(state);
  const isLeft = state.direction === 'left';
  return (
    <View
      pointerEvents="none"
      style={[
        styles.tapSeekZoneOverlay,
        isLeft ? styles.tapSeekZoneLeft : styles.tapSeekZoneRight,
      ]}
    >
      <View
        style={[
          styles.tapSeekPill,
          { backgroundColor: palette.tapSeekBg, borderColor: palette.floatingPillBorder },
          isLeft ? styles.tapSeekPillLeft : styles.tapSeekPillRight,
        ]}
      >
        <Text style={[styles.tapSeekPrimaryText, { color: palette.tapSeekText }]}>
          {copy.primary}
        </Text>
        {copy.hint ? (
          <Text style={[styles.tapSeekHintText, { color: palette.tapSeekHint }]}>
            {copy.hint}
          </Text>
        ) : null}
      </View>
    </View>
  );
});

/**
 * Isolated Show Notes body subscribed only to the primitive active timestamp index,
 * keeping `PlayerScreen` and `ShowNotesView` completely out of playback-tick re-renders.
 */
const PlayerShowNotesContent = React.memo(function PlayerShowNotesContent({
  notes,
  timestamps,
  palette,
  tapSeekTargetMs,
  onOpenUrl,
  onTimestampPress,
}: {
  notes: ShowNotesDocument;
  timestamps: readonly ShowNoteTimestamp[];
  palette: PlayerPalette;
  tapSeekTargetMs: number | null;
  onOpenUrl: (url: string) => void;
  onTimestampPress: (ms: number, label: string) => void;
}) {
  const activeTimestampIndex = usePineStore((s) => {
    if (timestamps.length === 0) return -1;
    const posMs = tapSeekTargetMs !== null ? tapSeekTargetMs : s.playback.positionMs;
    return activeShowNoteTimestampIndex(timestamps, posMs);
  });
  const textStyle = useMemo(
    () => [styles.notesBody, { color: palette.text }],
    [palette.text]
  );
  const linkStyle = useMemo(
    () => [styles.notesLink, { color: palette.accent }],
    [palette.accent]
  );
  const timestampStyle = useMemo(
    () => [styles.notesTimestamp, { color: palette.accent }],
    [palette.accent]
  );
  const activeTimestampStyle = useMemo(
    () => ({
      backgroundColor: palette.bannerBg,
      color: palette.text,
      fontWeight: '700' as const,
    }),
    [palette.bannerBg, palette.text]
  );
  return (
    <TextArea area="notes">
      <ShowNotesView
        notes={notes}
        activeTimestampIndex={activeTimestampIndex}
        selectable
        textStyle={textStyle}
        linkStyle={linkStyle}
        timestampStyle={timestampStyle}
        activeTimestampStyle={activeTimestampStyle}
        onOpenUrl={onOpenUrl}
        onTimestampPress={onTimestampPress}
      />
    </TextArea>
  );
});

/**
 * Isolated bookmark-creation header button on the Marks tab (quantized to whole seconds).
 */
const AddBookmarkHeaderButton = React.memo(function AddBookmarkHeaderButton({
  episodeId,
  palette,
  addBookmark,
  showHud,
}: {
  episodeId: string;
  palette: PlayerPalette;
  addBookmark: (episodeId: string, positionMs: number, note: string) => Promise<void>;
  showHud: (msg: string) => void;
}) {
  const positionSec = usePineStore((s) => Math.floor(s.playback.positionMs / 1000));
  const chromeRaised = useChromeRaise() > 1;
  return (
    <TouchableOpacity
      accessibilityRole="button"
      onPress={async () => {
        hapticImpact();
        const pos = usePineStore.getState().playback.positionMs;
        await addBookmark(episodeId, pos, `Saved at ${formatTimeMs(pos)}`);
        showHud(`Saved mark at ${formatTimeMs(pos)}`);
      }}
      style={[
        styles.addMarkBtn,
        chromeRaised && styles.addMarkBtnRaised,
        { borderBottomColor: palette.divider },
      ]}
    >
      <Ionicons name="bookmark-outline" size={18} color={palette.accent} />
      <Text
        chrome
        style={[
          { color: palette.accent, fontWeight: '600', fontSize: 14 },
          chromeRaised && styles.addMarkLabelRaised,
        ]}
      >
        Add Bookmark at {formatTimeMs(positionSec * 1000)}
      </Text>
    </TouchableOpacity>
  );
});

/**
 * Isolated floating "Skip Ad" pill subscribed to remaining ad seconds only while an ad
 * segment is active.
 */
const SmartSkipAdOverlay = React.memo(function SmartSkipAdOverlay({
  kind,
  segment,
  palette,
  onSkip,
}: {
  kind: 'manual' | 'possible';
  segment: SmartSkipSegment;
  palette: PlayerPalette;
  onSkip: () => void;
}) {
  const remainingSec = usePineStore((s) =>
    Math.max(1, Math.round(segment.endSec - s.playback.positionMs / 1000))
  );
  return (
    <View pointerEvents="box-none" style={styles.smartSkipFloatingWrap}>
      <TouchableOpacity
        onPress={onSkip}
        activeOpacity={0.85}
        style={[
          styles.manualSkipAdBtn,
          {
            backgroundColor: palette.accent,
            borderColor: palette.accentButtonBorder,
          },
        ]}
        accessibilityRole="button"
        accessibilityLabel={
          kind === 'manual'
            ? 'Skip active sponsor ad'
            : `Skip possible ad, ${remainingSec} seconds`
        }
      >
        <Ionicons name="play-skip-forward" size={16} color={palette.accentText} />
        <Text chrome style={[styles.manualSkipAdText, { color: palette.accentText }]}>
          {kind === 'manual'
            ? `${segment.sponsor ? `Skip ${segment.sponsor} Ad` : 'Skip Ad'} (${formatAdDurationShort(remainingSec)})`
            : 'Skip Ad'}
        </Text>
      </TouchableOpacity>
    </View>
  );
});

const SCRUBBER_KNOB_SIZE = scrubberKnobSize(Platform.OS);
const SCRUBBER_THUMB_INSET = knobTravelInset(Platform.OS);
const SCRUBBER_TRACK_HEIGHT = sliderTrackHeight(Platform.OS, Platform.Version);
const SCRUBBER_THUMB_HIDE_RADIUS_REST = knobHideRadius(Platform.OS, false);
const SCRUBBER_THUMB_HIDE_RADIUS_SCRUB = knobHideRadius(Platform.OS, true);
const EMPTY_CHAPTER_MARKERS: readonly ChapterMarker[] = Object.freeze([]);

/**
 * Floating single-line chapter pill rendered inside `stageArea`'s bottom stack only while
 * dragging the scrubber. Subscribes via `useSyncExternalStore` so crossing chapter boundaries
 * re-renders only this pill (zero `PlayerScreen` re-renders, zero layout shift, stays cleanly
 * above Smart Skip Undo, `errorBar`, and `VideoSyncNudgeBar`, and hidden from assistive tech
 * because `playbackPositionValueText` already announces the active chapter).
 */
const ScrubChapterOverlay = React.memo(function ScrubChapterOverlay({
  episodeId,
  channel,
  palette,
}: {
  episodeId: string;
  channel: ScrubChapterChannel;
  palette: PlayerPalette;
}) {
  const state = useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
  const title = state.episodeId === episodeId ? state.title : null;
  if (!title) return null;
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.scrubChapterPillWrap}
    >
      <View
        style={[
          styles.scrubChapterPill,
          {
            backgroundColor: palette.floatingPillBg,
            borderColor: palette.floatingPillBorder,
          },
        ]}
      >
        <TextArea area="chapters">
          <Text
            chrome
            style={[styles.scrubChapterText, { color: palette.text }]}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            {title}
          </Text>
        </TextArea>
      </View>
    </View>
  );
});

/**
 * Focused scrubber + elapsed/remaining readout + Smart Speed trimming badge.
 * Subscribes to live playback tick primitives (`positionMs`, `durationMs`, `smartSpeedTrimming`)
 * so the rest of `PlayerScreen` never re-renders during playback ticks or slider dragging.
 */
const PlayerScrubberDock = React.memo(function PlayerScrubberDock({
  episodeId,
  episodeDurationMs,
  chapters,
  activeChapterTitle,
  playbackSpeed,
  isBuffering,
  smartSpeedEnabled,
  showRemainingTime,
  palette,
  tapSeekTargetMs,
  onScrubStart,
  onScrubEnd,
  onScrubChapterTitleChange,
  onClearTapSeek,
  seekToMs,
}: {
  episodeId: string;
  episodeDurationMs: number;
  chapters: readonly Chapter[];
  activeChapterTitle: string | null;
  playbackSpeed: number;
  isBuffering: boolean;
  smartSpeedEnabled: boolean;
  showRemainingTime: boolean;
  palette: PlayerPalette;
  tapSeekTargetMs: number | null;
  onScrubStart: () => void;
  onScrubEnd: () => void;
  onScrubChapterTitleChange: (episodeId: string, title: string | null) => void;
  onClearTapSeek: () => void;
  seekToMs: (ms: number) => Promise<void>;
}) {
  const positionMs = usePineStore((s) => s.playback.positionMs);
  const playbackDurationMs = usePineStore((s) => s.playback.durationMs);
  const smartSpeedTrimming = usePineStore((s) => s.playback.smartSpeedTrimming);

  const [lastEpisodeId, setLastEpisodeId] = useState(episodeId);
  const [lastChapters, setLastChapters] = useState(chapters);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubValueMs, setScrubValueMs] = useState(0);
  const [scrubStartValueMs, setScrubStartValueMs] = useState(0);
  const [scrubDurationMs, setScrubDurationMs] = useState(0);
  const [scrubStepMs, setScrubStepMs] = useState(0);
  const [sliderSyncSeq, setSliderSyncSeq] = useState(0);
  const [scrubChapterIdx, setScrubChapterIdx] = useState(-1);
  const [sliderWidth, setSliderWidth] = useState(0);
  const scrubEpisodeIdRef = useRef<string | null>(null);
  const scrubStartValueRef = useRef(0);

  if (episodeId !== lastEpisodeId) {
    setLastEpisodeId(episodeId);
    setLastChapters(chapters);
    setIsScrubbing(false);
    setScrubValueMs(0);
    setScrubStartValueMs(0);
    setScrubDurationMs(0);
    setScrubStepMs(0);
    setScrubChapterIdx(-1);
  } else if (chapters !== lastChapters) {
    setLastChapters(chapters);
    setScrubChapterIdx(
      isScrubbing ? chapterIndexAtPosition(chapters, scrubValueMs) : -1
    );
  }

  useEffect(() => {
    if (scrubEpisodeIdRef.current !== null && scrubEpisodeIdRef.current !== episodeId) {
      scrubEpisodeIdRef.current = null;
      onScrubEnd();
    }
  }, [episodeId, onScrubEnd]);

  useEffect(() => {
    return () => {
      if (scrubEpisodeIdRef.current !== null) {
        scrubEpisodeIdRef.current = null;
        onScrubEnd();
      }
    };
  }, [onScrubEnd]);

  const handleSliderLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    setSliderWidth((prev) => (prev === nextWidth ? prev : nextWidth));
  }, []);

  const knownDurationMs = resolveScrubberDurationMs(playbackDurationMs, episodeDurationMs);
  const hasDuration = knownDurationMs > 0;
  // Freeze slider maximum and native `value` prop for the lifetime of a drag:
  // 1) Keeping `maximumValue` frozen prevents Android's `ReactSlider.setMaxValue` from firing
  //    mid-drag and snapping the thumb back to pre-drag `mValue`.
  // 2) Keeping `<Slider value>` frozen at `scrubStartValueMs` (both platforms ignore `value`
  //    while sliding) ensures release commits `oldProps.value !== newProps.value` so Android
  //    always sends `setValue(targetMs)` alongside any updated `maximumValue`.
  const sliderDurationMs =
    isScrubbing && scrubDurationMs > 0 ? scrubDurationMs : knownDurationMs;
  const sliderHasDuration = sliderDurationMs > 0;
  const livePosMs = tapSeekTargetMs !== null ? tapSeekTargetMs : positionMs;
  const displayPosMs = isScrubbing ? scrubValueMs : livePosMs;
  const sliderValueMs = sliderHasDuration
    ? Math.max(0, Math.min(isScrubbing ? scrubStartValueMs : livePosMs, sliderDurationMs))
    : 0;
  const rawRemainingMs = sliderHasDuration
    ? Math.max(0, sliderDurationMs - displayPosMs)
    : 0;
  const effectiveSpeed = Math.max(0.5, playbackSpeed || 1);
  const remainingMs = Math.round(rawRemainingMs / effectiveSpeed);
  const hasChapterMarks = useMemo(
    () => sliderHasDuration && hasInteriorChapter(chapters, sliderDurationMs),
    [chapters, sliderDurationMs, sliderHasDuration]
  );
  const liveSliderStep = useMemo(
    () => sliderStepMs(Platform.OS, sliderDurationMs, hasChapterMarks),
    [sliderDurationMs, hasChapterMarks]
  );
  // Freeze Android's slider step for the lifetime of a drag alongside `scrubDurationMs` so
  // async external chapters arriving mid-drag cannot trigger `ReactSlider.setStep -> updateAll`
  // and snap the thumb back to pre-drag `mValue`.
  const sliderStep = isScrubbing ? scrubStepMs : liveSliderStep;
  const markers = useMemo(
    () =>
      hasChapterMarks && sliderWidth > 0
        ? computeChapterMarkerOffsets({
            chapters,
            durationMs: sliderDurationMs,
            trackWidth: sliderWidth,
            thumbInset: SCRUBBER_THUMB_INSET,
          })
        : EMPTY_CHAPTER_MARKERS,
    [chapters, hasChapterMarks, sliderDurationMs, sliderWidth]
  );
  const hiddenRange =
    markers.length > 0
      ? findHiddenMarkerRange(
          markers,
          sliderThumbCenterX(
            displayPosMs,
            sliderDurationMs,
            sliderWidth,
            SCRUBBER_THUMB_INSET
          ),
          isScrubbing ? SCRUBBER_THUMB_HIDE_RADIUS_SCRUB : SCRUBBER_THUMB_HIDE_RADIUS_REST
        )
      : EMPTY_HIDDEN_MARKER_RANGE;
  const scrubChapterTitle = isScrubbing
    ? chapterTitleAtIndex(chapters, scrubChapterIdx)
    : null;
  // Reuse PlayerScreen's boundary-only activeChapterTitle on playback ticks; only look up
  // scrubChapterIdx while dragging.
  const spokenChapterTitle = isScrubbing ? scrubChapterTitle : activeChapterTitle;

  useEffect(() => {
    onScrubChapterTitleChange(episodeId, scrubChapterTitle);
  }, [episodeId, scrubChapterTitle, onScrubChapterTitleChange]);

  useEffect(() => {
    return () => {
      onScrubChapterTitleChange(episodeId, null);
    };
  }, [episodeId, onScrubChapterTitleChange]);

  const seekByA11yStep = useCallback(
    (deltaMs: number) => {
      onClearTapSeek();
      const currentMs = usePineStore.getState().playback.positionMs;
      seekToMs(stepWithinRange(currentMs, deltaMs, 0, knownDurationMs)).catch(() => {});
    },
    [knownDurationMs, onClearTapSeek, seekToMs]
  );

  return (
    <View style={styles.scrubberWrap}>
      <AdjustableControl
        label="Playback position"
        valueText={playbackPositionValueText(
          displayPosMs,
          sliderDurationMs,
          spokenChapterTitle ?? undefined
        )}
        disabled={!sliderHasDuration}
        onIncrement={() => seekByA11yStep(SEEK_A11Y_STEP_MS)}
        onDecrement={() => seekByA11yStep(-SEEK_A11Y_STEP_MS)}
      >
        <View style={styles.scrubberTrackBox} onLayout={handleSliderLayout}>
          {/* Android's stock Material SeekBar applies `disabledAlpha` (26-30%) to its unplayed
              background drawable before `SRC_IN` tinting, washing out `#8B8B91` to `1.29:1`.
              A static 2 dp underlay of identical `palette.scrubberTrack` composites `0.26*C + 0.74*C = C`
              for exact WCAG AA unplayed contrast while leaving the native played track untouched. */}
          {Platform.OS === 'android' ? (
            <View
              pointerEvents="none"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={[
                styles.androidUnplayedTrack,
                {
                  backgroundColor: palette.scrubberTrack,
                  opacity: sliderHasDuration ? 1 : 0.4,
                },
              ]}
            />
          ) : null}
          <Slider
            key={`slider:${episodeId}:${sliderSyncSeq}`}
            style={styles.edgeSlider}
            disabled={!sliderHasDuration}
            minimumValue={0}
            maximumValue={sliderHasDuration ? sliderDurationMs : 1}
            step={sliderStep}
            value={sliderValueMs}
            minimumTrackTintColor={palette.accent}
            maximumTrackTintColor={palette.scrubberTrack}
            thumbTintColor={palette.accent}
            thumbSize={SCRUBBER_KNOB_SIZE}
            onSlidingStart={(val) => {
              if (!hasDuration) return;
              scrubEpisodeIdRef.current = episodeId;
              const startVal = Math.max(0, Math.min(livePosMs, knownDurationMs));
              scrubStartValueRef.current = startVal;
              setScrubStartValueMs(startVal);
              setIsScrubbing(true);
              setScrubDurationMs(knownDurationMs);
              setScrubStepMs(liveSliderStep);
              setScrubValueMs(val);
              setScrubChapterIdx(
                chapters.length > 0 ? chapterIndexAtPosition(chapters, val) : -1
              );
              onScrubStart();
            }}
            onValueChange={(val) => {
              if (sliderHasDuration && scrubEpisodeIdRef.current === episodeId) {
                setScrubValueMs(val);
                if (chapters.length > 0) {
                  setScrubChapterIdx((prev) => {
                    const next = chapterIndexAtPosition(chapters, val, prev);
                    return next === prev ? prev : next;
                  });
                }
              }
            }}
            onSlidingComplete={(val) => {
              const startedForId = scrubEpisodeIdRef.current;
              if (startedForId !== episodeId) return;
              scrubEpisodeIdRef.current = null;
              const dragStartMs = scrubStartValueRef.current;
              if (hasDuration) {
                const targetMs = Math.max(0, Math.min(Math.round(val), knownDurationMs));
                seekToMs(targetMs).catch(() => {});
              }
              const postSeekPosMs = usePineStore.getState().playback.positionMs;
              if (
                needsScrubReleaseResync(dragStartMs, val, postSeekPosMs, knownDurationMs)
              ) {
                setSliderSyncSeq((seq) => seq + 1);
              }
              setIsScrubbing(false);
              setScrubDurationMs(0);
              setScrubStartValueMs(0);
              setScrubStepMs(0);
              setScrubChapterIdx(-1);
              onScrubEnd();
            }}
          />
          {markers.length > 0 ? (
            <ChapterScrubberMarks
              key={`marks:${episodeId}`}
              markers={markers}
              trackHeight={SCRUBBER_TRACK_HEIGHT}
              cutoutColor={palette.chapterMarkCutout}
              lineColor={palette.chapterMarkLine}
              hiddenStartIdx={hiddenRange.startIdx}
              hiddenEndIdx={hiddenRange.endIdx}
            />
          ) : null}
        </View>
      </AdjustableControl>
      <View style={styles.timeRow}>
        <Text style={[styles.timeText, { color: palette.text }]} numberOfLines={1}>
          {formatTimeMs(displayPosMs)}
        </Text>
        {isBuffering ? (
          <Text
            style={[styles.centerStatusText, { color: palette.accent }]}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            Buffering…
          </Text>
        ) : smartSpeedEnabled && smartSpeedTrimming ? (
          <View style={styles.trimPulseBadge}>
            <Ionicons name="flash" size={11} color={palette.accent} />
            <Text
              style={[styles.centerStatusText, { color: palette.accent }]}
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              Trimming silence
            </Text>
          </View>
        ) : null}
        <Text style={[styles.timeText, { color: palette.text }]} numberOfLines={1}>
          {sliderHasDuration
            ? showRemainingTime
              ? `-${formatTimeMs(remainingMs)}`
              : formatTimeMs(sliderDurationMs)
            : '--:--'}
        </Text>
      </View>
    </View>
  );
});

/**
 * Isolated bottom-utility sleep timer button so duration countdown ticks never re-render
 * `PlayerScreen`.
 */
const SleepTimerUtilityButton = React.memo(function SleepTimerUtilityButton({
  sleepTimerType,
  palette,
  onPress,
}: {
  sleepTimerType: SleepTimerMode['type'];
  palette: PlayerPalette;
  onPress: () => void;
}) {
  const sleepBadgeLabel = usePineStore((s) =>
    s.playback.sleepTimer.type === 'duration' && s.playback.sleepRemainingMs
      ? formatTimeMs(s.playback.sleepRemainingMs)
      : s.playback.sleepTimer.type === 'end_of_episode'
        ? 'End Ep'
        : s.playback.sleepTimer.type === 'end_of_chapter'
          ? 'End Ch'
          : null
  );
  const active = sleepTimerType !== 'off' && Boolean(sleepBadgeLabel);
  return (
    <TouchableOpacity
      accessibilityRole="button"
      onPress={onPress}
      hitSlop={8}
      style={styles.bottomUtilBtn}
      accessibilityLabel="Sleep Timer"
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Ionicons
          name={active ? 'timer' : 'timer-outline'}
          size={23}
          color={active ? palette.accent : palette.textMuted}
        />
        {sleepBadgeLabel ? (
          <Text chrome style={[styles.sleepInlineLabel, { color: palette.accent }]}>
            {sleepBadgeLabel}
          </Text>
        ) : null}
      </View>
    </TouchableOpacity>
  );
});

interface PlayerSleepTimerSheetProps {
  visible: boolean;
  sleepTimer: SleepTimerMode;
  hasChapters: boolean;
  theme: ReturnType<typeof usePineTheme>;
  extendSleepTimer: (mins: number) => void;
  setSleepTimer: (mode: SleepTimerMode) => void;
  showHud: (msg: string) => void;
  onClose: () => void;
}

function PlayerSleepTimerSheetBody({
  visible,
  sleepTimer,
  hasChapters,
  theme,
  extendSleepTimer,
  setSleepTimer,
  showHud,
  onClose,
}: PlayerSleepTimerSheetProps) {
  const sleepBadgeLabel = usePineStore((s) =>
    s.playback.sleepTimer.type === 'duration' && s.playback.sleepRemainingMs
      ? formatTimeMs(s.playback.sleepRemainingMs)
      : s.playback.sleepTimer.type === 'end_of_episode'
        ? 'End Ep'
        : s.playback.sleepTimer.type === 'end_of_chapter'
          ? 'End Ch'
          : null
  );
  return (
    <ActionSheetModal
      visible={visible}
      title="Sleep Timer"
      subtitle={
        sleepBadgeLabel
          ? `Active: ${sleepBadgeLabel} (fades out gently before pausing)`
          : 'Automatically pause playback with a gentle fade-out'
      }
      items={[
        ...(sleepTimer.type === 'duration'
          ? [
              {
                label: 'Extend Timer (+5 minutes)',
                icon: 'add-circle-outline' as const,
                onPress: () => extendSleepTimer(5),
              },
            ]
          : []),
        ...(sleepTimer.type !== 'off'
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
          selected: sleepTimer.type === 'end_of_episode',
          onPress: () => {
            setSleepTimer({ type: 'end_of_episode' });
            showHud('Sleep at end of episode');
          },
        },
        ...(hasChapters
          ? [
              {
                label: 'End of Current Chapter',
                icon: 'list-outline' as const,
                selected: sleepTimer.type === 'end_of_chapter',
                onPress: () => {
                  setSleepTimer({ type: 'end_of_chapter' });
                  showHud('Sleep at end of chapter');
                },
              },
            ]
          : []),
      ]}
      onClose={onClose}
      theme={theme}
    />
  );
}

const PlayerSleepTimerSheet = React.memo(function PlayerSleepTimerSheet(
  props: PlayerSleepTimerSheetProps
) {
  if (!props.visible) return null;
  return <PlayerSleepTimerSheetBody {...props} />;
});

interface PlayerSpeedSheetProps {
  visible: boolean;
  podcast: Podcast | undefined;
  isVideo: boolean;
  playbackSpeed: number;
  settings: Pick<GlobalSettings, 'smartSpeedLevel'>;
  effectiveVoiceBoost: boolean;
  effectiveSmartSkipMode: SmartSkipMode;
  saveSpeedPerPodcast: boolean;
  setSaveSpeedPerPodcast: (value: boolean) => void;
  theme: ReturnType<typeof usePineTheme>;
  insets: ReturnType<typeof useSafeAreaInsets>;
  onCommitSpeed: (rate: number) => void;
  onClose: () => void;
  showHud: (msg: string) => void;
  setPlaybackSpeed: (rate: number, perPodcast?: boolean) => Promise<void>;
  clearCurrentPodcastSpeedOverride: () => Promise<void>;
  setVoiceBoostEnabled: (enabled: boolean, perPodcast?: boolean) => Promise<void>;
  setSmartSkipMode: (mode: SmartSkipMode, perPodcast?: boolean) => Promise<void>;
  updateGlobalSettings: (patch: Partial<GlobalSettings>) => Promise<void>;
}

function PlayerSpeedSheetBody({
  visible,
  podcast,
  isVideo,
  playbackSpeed,
  settings,
  effectiveVoiceBoost,
  effectiveSmartSkipMode,
  saveSpeedPerPodcast,
  setSaveSpeedPerPodcast,
  theme,
  insets,
  onCommitSpeed,
  onClose,
  showHud,
  setPlaybackSpeed,
  clearCurrentPodcastSpeedOverride,
  setVoiceBoostEnabled,
  setSmartSkipMode,
  updateGlobalSettings,
}: PlayerSpeedSheetProps) {
  const smartSpeed = useSmartSpeedSwitch(podcast?.id);
  const smartSpeedSavedSeconds = usePineStore(selectSmartSpeedSavedSeconds);
  const smartSpeedCapMessage = smartSpeedCappedNotice(
    playbackSpeed,
    settings.smartSpeedLevel ?? 'gentle'
  );
  const {
    playingMode: smartSpeedPreviewMode,
    previewError: smartSpeedPreviewError,
    togglePreview: toggleSmartSpeedPreview,
    stopPreview: stopPreview,
  } = useSmartSpeedPreview();
  const speedScrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      speedScrollRef.current?.flashScrollIndicators();
    }, 120);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    stopPreview();
  }, [smartSpeed.value, settings.smartSpeedLevel, playbackSpeed, stopPreview]);

  useEffect(() => {
    return () => {
      stopSmartSpeedPreview();
    };
  }, []);

  const handleClose = () => {
    stopPreview();
    onClose();
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={handleClose}
    >
      {/* The tap-to-close backdrop sits behind the sheet, not around it: no touch handler
          wraps the sheet's scroll view, so its body scrolls on iOS and Android. */}
      <View style={styles.modalBackdrop}>
        <Pressable
          accessible={false}
          importantForAccessibility="no"
          style={StyleSheet.absoluteFill}
          onPress={handleClose}
        />
        <View
          accessibilityViewIsModal
          onAccessibilityEscape={handleClose}
          style={[
            styles.speedSheet,
            {
              backgroundColor: theme.colors.surfaceElevated,
              borderColor: theme.colors.border,
              maxHeight: '92%',
              ...horizontalSafePadding(insets, SPEED_SHEET_PADDING),
              paddingBottom: Math.max(14, insets.bottom + 8),
            },
          ]}
        >
          <ScrollView
            ref={speedScrollRef}
            showsVerticalScrollIndicator
            persistentScrollbar
            bounces={false}
            contentContainerStyle={{ paddingBottom: 4 }}
          >
            <Text style={[styles.sheetTitle, { color: theme.colors.text }]}>
              Playback Speed
            </Text>

            <View style={{ marginTop: 6 }}>
              <SpeedPicker
                compact
                speed={playbackSpeed}
                media={isVideo ? 'video' : 'audio'}
                theme={theme}
                onChangeSpeed={onCommitSpeed}
              />
            </View>

            <View
              style={[styles.perShowRow, { borderTopColor: theme.colors.separator }]}
            >
              <Text
                numberOfLines={1}
                style={{ color: theme.colors.text, fontSize: 13.5, flex: 1, marginRight: 8 }}
              >
                This show only ({podcast?.title ?? 'podcast'})
              </Text>
              <Switch
                value={saveSpeedPerPodcast}
                onValueChange={(v) => {
                  setSaveSpeedPerPodcast(v);
                  if (v) {
                    setPlaybackSpeed(playbackSpeed, true).catch(() => {});
                  } else {
                    clearCurrentPodcastSpeedOverride().catch(() => {});
                  }
                }}
                {...switchColors(theme, saveSpeedPerPodcast)}
              />
            </View>

            {/* Studio Broadcast Voice Boost (Audio on iOS; Audio + Video on Android DynamicsProcessing) */}
            {!(Platform.OS === 'ios' && isVideo) ? (
              <View
                style={[
                  styles.smartSpeedCard,
                  {
                    backgroundColor: effectiveVoiceBoost
                      ? theme.colors.surfaceHighlight
                      : theme.colors.surface,
                    borderColor: effectiveVoiceBoost
                      ? theme.colors.accent
                      : theme.colors.border,
                  },
                ]}
              >
                <Ionicons
                  name={effectiveVoiceBoost ? 'mic' : 'mic-outline'}
                  size={20}
                  color={
                    effectiveVoiceBoost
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
                  value={effectiveVoiceBoost}
                  onValueChange={(v) => {
                    hapticImpact();
                    setVoiceBoostEnabled(
                      v,
                      podcast?.settings.voiceBoost !== null &&
                        podcast?.settings.voiceBoost !== undefined
                    ).catch(() => {});
                    showHud(v ? 'Voice Boost & Leveling on' : 'Voice Boost & Leveling off');
                  }}
                  {...switchColors(theme, effectiveVoiceBoost)}
                />
              </View>
            ) : null}

            {/* Overcast-Style Dead-Air Trimming (Smart Speed) right next to Speed */}
            {!isVideo ? (
              <View
                style={[
                  styles.smartSpeedCardCol,
                  {
                    backgroundColor: smartSpeed.value
                      ? theme.colors.surfaceHighlight
                      : theme.colors.surface,
                    borderColor: smartSpeed.value
                      ? theme.colors.accent
                      : theme.colors.border,
                  },
                ]}
              >
                <View style={styles.smartSpeedTopRow}>
                  <Ionicons
                    name={smartSpeed.value ? 'flash' : 'flash-outline'}
                    size={20}
                    color={
                      smartSpeed.value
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
                        return smartSpeedSavedSeconds >= 5
                          ? `${desc} • Saved ${formatSavedDuration(smartSpeedSavedSeconds)}`
                          : desc;
                      })()}
                    </Text>
                  </View>
                  <Switch
                    value={smartSpeed.value}
                    onValueChange={(v) => {
                      hapticImpact();
                      if (!v) stopPreview();
                      smartSpeed
                        .onChange(v)
                        .then((on) => {
                          if (on === v) showHud(v ? 'Smart Speed enabled' : 'Smart Speed disabled');
                        })
                        .catch(() => {});
                    }}
                    {...switchColors(theme, smartSpeed.value)}
                  />
                </View>

                {smartSpeed.value ? (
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
                              hapticImpact();
                              stopPreview();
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
                              chrome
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
                              hapticImpact();
                              toggleSmartSpeedPreview(btn.mode, playbackSpeed);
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
                              chrome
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
                    {smartSpeedCapMessage ? (
                      <Text
                        style={{
                          fontSize: 12,
                          color: theme.colors.textSecondary,
                          marginTop: 6,
                          fontStyle: 'italic',
                        }}
                      >
                        {smartSpeedCapMessage}
                      </Text>
                    ) : null}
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
                    effectiveSmartSkipMode !== 'off'
                      ? theme.colors.surfaceHighlight
                      : theme.colors.surface,
                  borderColor:
                    effectiveSmartSkipMode !== 'off'
                      ? theme.colors.accent
                      : theme.colors.border,
                },
              ]}
            >
              <View style={styles.smartSpeedTopRow}>
                <Ionicons
                  name={
                    effectiveSmartSkipMode !== 'off'
                      ? 'play-skip-forward'
                      : 'play-skip-forward-outline'
                  }
                  size={20}
                  color={
                    effectiveSmartSkipMode !== 'off'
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
                    {effectiveSmartSkipMode === 'auto'
                      ? 'Auto Smart Skip — jumps past detected sponsor reads'
                      : effectiveSmartSkipMode === 'manual'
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
                  ] as { id: SmartSkipMode; label: string }[]
                ).map((opt) => {
                  const active = effectiveSmartSkipMode === opt.id;
                  const hasPodOverride =
                    podcast?.settings.smartSkipMode !== null &&
                    podcast?.settings.smartSkipMode !== undefined;
                  return (
                    <TouchableOpacity
                      accessibilityRole="button"
                      key={opt.id}
                      onPress={() => {
                        hapticImpact();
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
                        chrome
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
          </ScrollView>

          <TouchableOpacity
            accessibilityRole="button"
            onPress={handleClose}
            style={[styles.doneBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Text
              chrome
              style={{ color: theme.colors.accentText, fontWeight: '700', fontSize: 15 }}
            >
              Done
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const PlayerSpeedSheet = React.memo(function PlayerSpeedSheet(
  props: PlayerSpeedSheetProps
) {
  if (!props.visible) return null;
  return <PlayerSpeedSheetBody {...props} />;
});

interface QueueEpisodeRowProps {
  qEp: Episode;
  qPod: Podcast | undefined;
  isCur: boolean;
  palette: PlayerPalette;
  theme: ReturnType<typeof usePineTheme>;
  themeStyles: ReturnType<typeof createPlayerThemeStyles>;
  onPlayId: (episodeId: string) => void;
  onRemoveId: (episodeId: string) => void;
}

const QueueEpisodeRow = React.memo(function QueueEpisodeRow({
  qEp,
  qPod,
  isCur,
  palette,
  theme,
  themeStyles,
  onPlayId,
  onRemoveId,
}: QueueEpisodeRowProps) {
  const episodeId = qEp.id;
  const handlePress = useCallback(() => {
    if (!isCur) onPlayId(episodeId);
  }, [isCur, onPlayId, episodeId]);
  const handleRemove = useCallback(() => {
    onRemoveId(episodeId);
  }, [onRemoveId, episodeId]);
  const handleA11yAction = useCallback(
    (event: AccessibilityActionEvent) => {
      if (isA11yAction(event, 'remove')) onRemoveId(episodeId);
    },
    [onRemoveId, episodeId]
  );

  return (
    <TouchableOpacity
      onPress={handlePress}
      style={[
        styles.listItemRow,
        themeStyles.dividerBottom,
        isCur && themeStyles.bannerSurface,
        {
          borderLeftWidth: 3,
          borderLeftColor: isCur ? palette.accentOnBanner : 'transparent',
          paddingLeft: 13,
        },
      ]}
      accessibilityRole="button"
      // iOS reads the row as one element, so its nested remove button needs an action.
      accessibilityActions={isCur ? undefined : QUEUE_ROW_A11Y_ACTIONS}
      onAccessibilityAction={handleA11yAction}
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
            color: palette.text,
          }}
        >
          {qEp.title}
        </Text>
        <Text
          numberOfLines={1}
          style={{ fontSize: 12, color: palette.textMuted, marginTop: 1 }}
        >
          {qPod?.title}
          {qEp.durationMs > 0
            ? ` • ${formatDurationCompact(qEp.durationMs)}`
            : ''}
        </Text>
      </View>
      {!isCur ? (
        <TouchableOpacity
          onPress={handleRemove}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={`Remove ${qEp.title} from queue`}
        >
          <Ionicons
            name="close-circle-outline"
            size={20}
            color={palette.textSubtle}
          />
        </TouchableOpacity>
      ) : (
        <Ionicons name="volume-high" size={18} color={palette.accentOnBanner} />
      )}
    </TouchableOpacity>
  );
});

const keyForQueueEntry = (entry: StableQueueEntry) => entry.key;

interface PlayerQueueListProps {
  queueEpisodeIds: string[];
  currentEpisodeId: string;
  activePlaylistId: string | null;
  palette: PlayerPalette;
  theme: ReturnType<typeof usePineTheme>;
  themeStyles: ReturnType<typeof createPlayerThemeStyles>;
  playEpisode: ReturnType<typeof usePineStore.getState>['playEpisode'];
  removeFromQueue: ReturnType<typeof usePineStore.getState>['removeFromQueue'];
}

/** Mounted only when the Queue tab is active, sharing the WeakMap lookup indexes without 40k Map builds. */
const PlayerQueueList = React.memo(function PlayerQueueList({
  queueEpisodeIds,
  currentEpisodeId,
  activePlaylistId,
  palette,
  theme,
  themeStyles,
  playEpisode,
  removeFromQueue,
}: PlayerQueueListProps) {
  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  const episodesById = getEpisodesByIdMap(episodes);
  const podcastsById = buildPodcastsMap(podcasts);
  const queueEntries = useMemo(
    () => buildStableQueueEntries(queueEpisodeIds),
    [queueEpisodeIds]
  );

  const handlePlayId = useCallback(
    (qId: string) => {
      // Same queue, so the user's Play Next pins and removals still hold.
      playEpisode(qId, {
        playlistId: activePlaylistId,
        queueIds: queueEpisodeIds,
        keepQueueEdits: true,
      }).catch((err) =>
        alertOverPlayer(
          'Playback Error',
          err instanceof Error ? err.message : String(err)
        )
      );
    },
    [playEpisode, activePlaylistId, queueEpisodeIds]
  );

  const handleRemoveId = useCallback(
    (qId: string) => {
      removeFromQueue(qId);
    },
    [removeFromQueue]
  );

  const renderQueueItem = useCallback(
    ({ item }: { item: StableQueueEntry }) => {
      const qEp = episodesById.get(item.episodeId);
      if (!qEp) return null;
      const qPod = podcastsById[qEp.podcastId];
      return (
        <QueueEpisodeRow
          qEp={qEp}
          qPod={qPod}
          isCur={item.episodeId === currentEpisodeId}
          palette={palette}
          theme={theme}
          themeStyles={themeStyles}
          onPlayId={handlePlayId}
          onRemoveId={handleRemoveId}
        />
      );
    },
    [
      episodesById,
      podcastsById,
      currentEpisodeId,
      palette,
      theme,
      themeStyles,
      handlePlayId,
      handleRemoveId,
    ]
  );

  return (
    <FlatList
      style={styles.stageScroll}
      data={queueEntries}
      extraData={currentEpisodeId}
      keyExtractor={keyForQueueEntry}
      windowSize={7}
      maxToRenderPerBatch={8}
      initialNumToRender={12}
      removeClippedSubviews={Platform.OS === 'android'}
      ListEmptyComponent={
        <View style={styles.emptyCenter}>
          <Text style={themeStyles.textMuted}>Queue is empty.</Text>
        </View>
      }
      renderItem={renderQueueItem}
    />
  );
});

/**
 * Full-Screen Now Playing Screen + Overcast Smart Speed:
 *  - Clean top bar: Close button on the left + optional Episode Actions menu on the right
 *  - Compact header with Podcast + Episode titles, 56px artwork thumb, playlist position & timestamp
 *  - Big scrollable Show Notes right on the main canvas (auto-Video for video podcasts)
 *    with YouTube-style escalating left/right tap-to-seek and double-tap center play/pause
 *  - Isolated full-width slim scrubber + elapsed/remaining readout (`PlayerScrubberDock`)
 *  - Bottom transport: Continuous Play toggle, -30s / +30s (or chapter/episode skip when enabled),
 *    Play/Pause, 1¼X + ⚡ Smart Speed
 *  - Sleep Timer, Bookmark, My Notes, Notes & Transcripts, Share/More, AirPlay (no volume control: the phone's buttons set it)
 */
export default function PlayerScreen() {
  // Subscribe ONLY to non-tick playback primitives so 2-7 Hz positionMs/smartSpeedTrimming
  // updates never re-render PlayerScreen, ShowNotesView, VideoPodcastStage, or modals.
  const {
    queueEpisodeIds,
    activePlaylistId,
    activeMediaType,
    isPlaying,
    isBuffering,
    playbackSpeed,
    sleepTimer,
    activeAdSegment,
    activePossibleAdSegment,
    lastSmartSkipNotice,
    playbackError,
  } = usePineStore(
    useShallow((s) => ({
      queueEpisodeIds: s.playback.queueEpisodeIds,
      activePlaylistId: s.playback.activePlaylistId,
      activeMediaType: s.playback.activeMediaType,
      isPlaying: wantsPlayback(s.playback),
      isBuffering: s.playback.isBuffering,
      playbackSpeed: s.playback.playbackSpeed,
      sleepTimer: s.playback.sleepTimer,
      activeAdSegment: s.playback.activeAdSegment,
      activePossibleAdSegment: s.playback.activePossibleAdSegment,
      lastSmartSkipNotice: s.playback.lastSmartSkipNotice,
      playbackError: s.playback.playbackError,
    }))
  );
  const episode = usePineStore((s) =>
    findEpisodeById(s.episodes, s.playback.currentEpisodeId)
  );
  const podcast = usePineStore((s) => {
    const ep = findEpisodeById(s.episodes, s.playback.currentEpisodeId);
    return ep ? findPodcastById(s.podcasts, ep.podcastId) : undefined;
  });
  const activePlaylist = usePineStore((s) => {
    const plId = s.playback.activePlaylistId;
    return plId ? s.playlists.find((p) => p.id === plId) : undefined;
  });
  const settings = usePineStore(
    useShallow((s) => ({
      theme: s.settings.theme,
      defaultPlaybackSpeed: s.settings.defaultPlaybackSpeed,
      voiceBoost: s.settings.voiceBoost,
      smartSkipMode: s.settings.smartSkipMode,
      smartSkip: s.settings.smartSkip,
      defaultSkipIntroSeconds: s.settings.defaultSkipIntroSeconds,
      defaultSkipOutroSeconds: s.settings.defaultSkipOutroSeconds,
      skipBackwardSeconds: s.settings.skipBackwardSeconds,
      skipForwardSeconds: s.settings.skipForwardSeconds,
      smartSpeedLevel: s.settings.smartSpeedLevel,
      gesturesEnabled: s.settings.gesturesEnabled,
      singleFingerSwipeSkip: s.settings.singleFingerSwipeSkip,
      continuousPlayback: s.settings.continuousPlayback,
      showActionsButton: s.settings.showActionsButton,
      showRemainingTime: s.settings.showRemainingTime,
      showSkipButtonsOnPlayer: s.settings.showSkipButtonsOnPlayer,
    }))
  );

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
  const smartSpeed = useSmartSpeedSwitch(podcast?.id);
  const setVoiceBoostEnabled = usePineStore((s) => s.setVoiceBoostEnabled);
  const setSmartSkipMode = usePineStore((s) => s.setSmartSkipMode);
  const skipActiveAdSegment = usePineStore((s) => s.skipActiveAdSegment);
  const skipActivePossibleAdSegment = usePineStore((s) => s.skipActivePossibleAdSegment);
  const undoLastSmartSkip = usePineStore((s) => s.undoLastSmartSkip);
  const dismissSmartSkipNotice = usePineStore((s) => s.dismissSmartSkipNotice);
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
  const captureEpisodeNow = usePineNotesStore((s) => s.captureEpisodeNow);

  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const verticalBarEdge = useVerticalBarEdgeIOS();
  const topSafePad = fullScreenTopPadding(
    insets.top,
    verticalBarEdge !== null,
    Platform.OS === 'ios'
  );
  const theme = usePineTheme(settings.theme);
  const palette = resolvePlayerPalette(theme);
  const themeStyles = useMemo(() => createPlayerThemeStyles(palette), [palette]);
  const sheetTheme = useMemo(
    () =>
      palette.accent === theme.colors.accent &&
      palette.sheetScrubberTrack === theme.colors.scrubberTrack
        ? theme
        : {
            ...theme,
            colors: {
              ...theme.colors,
              accent: palette.accent,
              scrubberTrack: palette.sheetScrubberTrack,
            },
          },
    [palette.accent, palette.sheetScrubberTrack, theme]
  );

  const archiveShowTitle = useArchivePlaybackShowTitle(episode);
  const showTitle = podcast?.title ?? archiveShowTitle ?? 'Spruce';

  // The key Notes use; an Archive copy keeps its original note's key.
  const episodeNoteKey = useMemo(
    () => (episode ? noteKeyForEpisode(episode, podcast) : null),
    [episode, podcast]
  );
  const activePersonalNoteKey = episodeNoteKey ?? '';
  const hasCurrentPersonalNote = usePineNotesStore((s) =>
    Boolean(activePersonalNoteKey && s.personalNotes[activePersonalNoteKey]?.markdown.trim())
  );
  const existingEpisodeNote = usePineNotesStore((s) =>
    episodeNoteKey
      ? (s.notesByKey[episodeNoteKey] ?? s.notes.find((n) => n.episodeKey === episodeNoteKey))
      : undefined
  );

  const isVideo = activeMediaType === 'video';
  const hasOppositeVariant = Boolean(
    episode?.alternateMediaUrl &&
      episode?.alternateMediaType &&
      episode.alternateMediaType !== episode.mediaType &&
      hasNativeAlternateMedia(episode)
  );
  // The tab the listener picked for this episode, and the default frozen once the device's
  // answers are in (a video found later by the server adds the tab, never switches to it).
  const [tabChoice, setTabChoice] = useState<{
    episodeId: string | null;
    tab: PlayerViewTab | null;
    frozenDefault: PlayerViewTab | null;
  }>({ episodeId: null, tab: null, frozenDefault: null });
  const tabFactsRef = useRef<PlayerTabFacts>({ hasVideo: false, hasNotes: false, hasChapters: false });
  const [artworkViewerVisible, setArtworkViewerVisible] = useState(false);

  // On iOS, ArtworkViewerModal is a transparent UIModalPresentationOverFullScreen modal whose
  // status bar style is still owned by this fullScreenModal's RNSScreen view controller. Flip
  // the iOS screen option to 'light' over the black backdrop (never on Android, where setting
  // react-native-screens statusBarStyle latches process-wide appearance overrides).
  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    navigation.setOptions({
      statusBarStyle: artworkViewerVisible ? 'light' : palette.statusBarStyle,
    });
  }, [navigation, artworkViewerVisible, palette.statusBarStyle]);
  // The notice before a first YouTube video belongs to the episode that asked for it.
  const [youtubeNoticeVisible, setYoutubeNoticeVisible] = useState(false);
  const [termsSheetVisible, setTermsSheetVisible] = useState(false);
  // The episode whose video a Watch video tap is opening: another episode's poster stays free.
  const [videoOpeningEpisodeId, setVideoOpeningEpisodeId] = useState<string | null>(null);
  const [switchingVariant, setSwitchingVariant] = useState(false);

  const episodeId = episode?.id ?? null;
  // A tab the listener picks stays for this episode; until then the default shows.
  const setViewTab = useCallback(
    (next: PlayerViewTab | ((prev: PlayerViewTab) => PlayerViewTab)) => {
      setTabChoice((prev) => {
        const facts = tabFactsRef.current;
        const current = prev.episodeId === episodeId ? prev : { episodeId, tab: null, frozenDefault: null };
        const frozenDefault = current.frozenDefault ?? defaultPlayerTab(facts);
        const shown = keepPlayerTab(current.tab ?? frozenDefault, facts);
        return { episodeId, tab: typeof next === 'function' ? next(shown) : next, frozenDefault };
      });
    },
    [episodeId]
  );
  const [lastEpisodeId, setLastEpisodeId] = useState(episodeId);
  const [isScrubbingUi, setIsScrubbingUi] = useState(false);
  const [scrubChapterChannel] = useState(createScrubChapterChannel);
  const isScrubbingRef = useRef(false);
  const [tapSeekState, setTapSeekState] = useState<TapSeekState | null>(null);
  const tapSeekStateRef = useRef<TapSeekState | null>(null);
  const tapSeekExpiryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
    setIsScrubbingUi(false);
    setTapSeekState(null);
    setArtworkViewerVisible(false);
    setYoutubeNoticeVisible(false);
  }
  // A scrub, tap-seek combo, or chapter retry belongs to the episode it started on.
  useEffect(() => {
    chaptersRetriedIndicesRef.current.clear();
    isScrubbingRef.current = false;
    if (tapSeekExpiryTimerRef.current) {
      clearTimeout(tapSeekExpiryTimerRef.current);
      tapSeekExpiryTimerRef.current = null;
    }
    tapSeekStateRef.current = null;
  }, [episodeId]);

  const [speedSheetVisible, setSpeedSheetVisible] = useState(false);
  const closeSpeedSheet = useCallback(() => {
    stopSmartSpeedPreview();
    setSpeedSheetVisible(false);
  }, [setSpeedSheetVisible]);
  const [saveSpeedPerPodcast, setSaveSpeedPerPodcast] = useState(false);
  const [sleepSheetVisible, setSleepSheetVisible] = useState(false);
  const openSleepSheet = useCallback(() => setSleepSheetVisible(true), []);
  const closeSleepSheet = useCallback(() => setSleepSheetVisible(false), []);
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
  // Also gate ActivityIndicator spinners on focus + active AppState to avoid offscreen 60-120Hz spins.
  const [isFocused, setIsFocused] = useState(true);
  const [appState, setAppState] = useState<string>(() => AppState.currentState ?? 'active');
  const appActive = appState === 'active';
  // Before the first YouTube video plays inline, the Video tab says it plays through YouTube.
  useEffect(() => {
    PineDatabase.loadYoutubeAgreement()
      .then((stored) => isCurrentYoutubeAgreement(stored) && markYoutubeNoticeRead())
      .catch(() => {});
  }, []);
  // The terms stay one tap away after the agreement: a dialog (it covers the player) of links.
  // The terms stay one tap away after the agreement: an in-app sheet of the four links (a
  // sheet, so it covers the player; never a dialog, which Android cuts to three buttons).
  const showYoutubeTerms = useCallback(() => setTermsSheetVisible(true), [setTermsSheetVisible]);
  const showYoutubeNotice = useCallback(() => {
    setViewTab('video');
    setYoutubeNoticeVisible(true);
  }, [setViewTab, setYoutubeNoticeVisible]);
  // The Video tab's stage, measured: YouTube's player fits it (`videoFrameSize`); the poster
  // matches the player, or takes the full width when the player does not fit (`posterFrameSize`).
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  // The rows under the video are chrome (menus, and the chapter line chapters): their capped
  // text scale sets the room they need, so they never push into the video.
  // The app's part only (`chromeAppFactor`): exactly 1 at 100%, so the room is as before.
  const menusChromePart = useChromeAppFactor('menus');
  const chaptersChromePart = useChromeAppFactor('chapters');
  const videoTextScale = Math.max(menusChromePart, chaptersChromePart);
  // Only when Text Size raises chapters does a chapter title keep half its row.
  const chapterTitleMinWidth =
    useAreaContentAppFactor('chapters') > 1 ? CHAPTER_TITLE_MIN_SHARE : undefined;
  // Fixed columns grow by Text Size's part of their text only: main's widths at 100%. The
  // chapter number is chrome; the bookmark time is menus content.
  const chapterNumberWidth = Math.round(CHAPTER_NUMBER_WIDTH * chaptersChromePart);
  const bookmarkTimeWidth = Math.round(BOOKMARK_TIME_WIDTH * useAreaContentAppFactor('menus'));
  const videoFrame = useMemo(
    () => videoFrameSize(stageSize, videoTextScale),
    [stageSize, videoTextScale]
  );
  const { height: windowHeight } = useWindowDimensions();
  // While Text Size raises the bars, the stage keeps a minimum; it is fitted to the measured
  // player (`playerStageLayout`), so the header goes compact first and no control ever leaves
  // the screen. At 100% there is no minimum and the player is laid out as before Text Size.
  const needsStageMeasure = menusChromePart > 1;
  const latestLayoutRef = useRef({ available: 0, header: 0, fullHeader: 0, bottom: 0 });
  const [availableHeight, setAvailableHeight] = useState(0);
  const [headerHeight, setHeaderHeight] = useState(0);
  const [fullHeaderHeight, setFullHeaderHeight] = useState(0);
  const [bottomBarsHeight, setBottomBarsHeight] = useState(0);
  useEffect(() => {
    if (!needsStageMeasure) return;
    const latest = latestLayoutRef.current;
    if (latest.available > 0) {
      setAvailableHeight((prev) => (prev === latest.available ? prev : latest.available));
    }
    if (latest.header > 0) {
      setHeaderHeight((prev) => (prev === latest.header ? prev : latest.header));
    }
    if (latest.fullHeader > 0) {
      setFullHeaderHeight((prev) => (prev === latest.fullHeader ? prev : latest.fullHeader));
    }
    if (latest.bottom > 0) {
      setBottomBarsHeight((prev) => (prev === latest.bottom ? prev : latest.bottom));
    }
  }, [needsStageMeasure]);
  const stageLayout = playerStageLayout({
    wantedMinHeight: playerStageMinHeight(windowHeight, menusChromePart),
    availableHeight,
    fullHeaderHeight,
    headerHeight,
    bottomHeight: bottomBarsHeight,
  });
  const stageMinHeight = stageLayout.stageMinHeight;
  const compactHeader = stageLayout.compact;
  const handleAvailableLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const next = e.nativeEvent.layout.height - insets.bottom;
      const prev = latestLayoutRef.current.available;
      latestLayoutRef.current.available = next;
      if (!needsStageMeasure || next === prev) return;
      setAvailableHeight(next);
    },
    [insets.bottom, needsStageMeasure]
  );
  // The full header's last measurement is kept across episodes: clearing it would draw the full
  // header for a frame on every track change, and an unchanged frame sends no new layout event,
  // so it could stay unmeasured. A full header whose frame changes measures itself again.
  const handleHeaderLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const h = e.nativeEvent.layout.height;
      const prevHeader = latestLayoutRef.current.header;
      const prevFullHeader = latestLayoutRef.current.fullHeader;
      latestLayoutRef.current.header = h;
      if (!compactHeader) latestLayoutRef.current.fullHeader = h;
      if (!needsStageMeasure) return;
      if (h !== prevHeader) setHeaderHeight(h);
      if (h !== prevFullHeader) {
        if (!compactHeader) setFullHeaderHeight(h);
      }
    },
    [compactHeader, needsStageMeasure]
  );
  const handleBottomBarsLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const h = e.nativeEvent.layout.height;
      const prev = latestLayoutRef.current.bottom;
      latestLayoutRef.current.bottom = h;
      if (!needsStageMeasure || h === prev) return;
      setBottomBarsHeight(h);
    },
    [needsStageMeasure]
  );
  const posterFrame = useMemo(() => posterFrameSize(videoFrame), [videoFrame]);
  const isScreenFocusedRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      isScreenFocusedRef.current = true;
      setIsFocused(true);
      return () => {
        isScreenFocusedRef.current = false;
        setIsFocused(false);
      };
    }, [])
  );
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      setAppState(nextState);
      // Android drops a dialog shown as the app leaves without telling it: no cover outlives that.
      if (nextState === 'background') clearInlineCovers();
    });
    return () => {
      sub.remove();
      clearInlineCovers();
    };
  }, []);
  const spinnersActive = isFocused && appActive;

  const effectiveValueBlock = useMemo(
    () => resolveEffectiveValueBlock(episode?.valueBlock, podcast?.valueBlock),
    [episode?.valueBlock, podcast?.valueBlock]
  );

  // An episode without recipients unmounts the sheet; it must not reopen on a later one.
  // Adjusted while rendering (React's pattern for state that follows props), not in an effect.
  if (!effectiveValueBlock && zapModalVisible) setZapModalVisible(false);

  const dismissPlayer = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)/podcasts');
    }
  }, []);

  const showHud = useCallback((msg: string) => {
    setHudMessage(msg);
    if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
    hudTimerRef.current = setTimeout(() => {
      hudTimerRef.current = null;
      setHudMessage(null);
    }, 1300);
  }, []);

  const clearTapSeekCombo = useCallback(() => {
    if (tapSeekExpiryTimerRef.current) {
      clearTimeout(tapSeekExpiryTimerRef.current);
      tapSeekExpiryTimerRef.current = null;
    }
    if (tapSeekStateRef.current !== null) {
      tapSeekStateRef.current = null;
      setTapSeekState(null);
    }
  }, []);

  const handleScrubStart = useCallback(() => {
    isScrubbingRef.current = true;
    setIsScrubbingUi(true);
    clearTapSeekCombo();
  }, [clearTapSeekCombo]);

  const handleScrubEnd = useCallback(() => {
    isScrubbingRef.current = false;
    setIsScrubbingUi(false);
  }, []);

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
      alertOverPlayer(ARCHIVED_COPY_CAPTURE_NOTICE.title, ARCHIVED_COPY_CAPTURE_NOTICE.message);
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
        alertOverPlayer(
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
    activeMediaType
  );

  // Auto-dismiss the "Skipped Ad · Undo" pill after remaining 6s TTL (accounts for reopened player!)
  const smartSkipNoticeAt = lastSmartSkipNotice?.atMs ?? null;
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

  // With `expectedEpisodeId` (a Watch Video tap made earlier), another episode never switches.
  const switchMediaVariant = useCallback(async (expectedEpisodeId?: string) => {
    if (switchingVariant || !hasOppositeVariant) return;
    clearTapSeekCombo();
    hapticImpact();
    setSwitchingVariant(true);
    try {
      const nextType = await switchCurrentEpisodeMediaVariant(expectedEpisodeId);
      if (nextType === 'video') {
        setViewTab('video');
        showHud('Switched to Video');
      } else if (nextType === 'audio') {
        showHud('Switched to Audio Only');
      }
    } catch (err) {
      alertOverPlayer(
        'Stream Switch Error',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setSwitchingVariant(false);
    }
  }, [
    switchingVariant,
    hasOppositeVariant,
    clearTapSeekCombo,
    switchCurrentEpisodeMediaVariant,
    showHud,
    setViewTab,
    setSwitchingVariant,
  ]);
  // Buttons pass their press event: never read as the expected episode.
  const handleSwitchMediaVariant = useCallback(() => switchMediaVariant(), [switchMediaVariant]);

  const showVideoTab = useCallback(() => setViewTab('video'), [setViewTab]);
  const watchVideo = useWatchVideoAction({
    episode,
    podcast,
    isVideo,
    onSwitchRssVideo: switchMediaVariant,
    hasFeedVideo: hasOppositeVariant,
    onInlineStart: showVideoTab,
    showHud,
    // A pending launch holds while the player is on screen (a sheet or iOS over it only pauses);
    // the background question asks only while it is in front.
    screenShown: isFocused && appState !== 'background',
    screenActive: isFocused && appActive,
    fitsInline: videoFrame?.fits ?? true,
    onYoutubeNoticeNeeded: showYoutubeNotice,
  });

  /** A control whose change didn't save says so, instead of looking like the tap did nothing. */
  const alertControlNotChanged = (title: string) => () => alertOverPlayer(title, 'Try again.');

  const haptic = () => {
    hapticImpact();
  };

  const quickSkipBySeconds = useCallback(
    (deltaSeconds: number, label: string) => {
      clearTapSeekCombo();
      hapticImpact();
      const cur = usePineStore.getState().playback;
      const curEp = findEpisodeById(usePineStore.getState().episodes, cur.currentEpisodeId);
      const maxMs =
        cur.durationMs > 0
          ? cur.durationMs
          : curEp?.durationMs || Number.MAX_SAFE_INTEGER;
      const target = Math.max(0, Math.min(maxMs, cur.positionMs + deltaSeconds * 1000));
      seekToMs(target).catch(() => {});
      showHud(label);
    },
    [clearTapSeekCombo, seekToMs, showHud]
  );

  const sortedChapters = useMemo(
    () => sortChaptersByStart(episode?.chapters ?? []),
    [episode?.chapters]
  );

  // Only fall back to playback.durationMs (quantized to whole seconds) when RSS duration is 0.
  const episodeDurationMs = episode?.durationMs ?? 0;
  const showNotesMaxDurationMs = usePineStore((s) => {
    if (episodeDurationMs > 0) return episodeDurationMs;
    const d = s.playback.durationMs;
    return d > 0 ? Math.floor(d / 1000) * 1000 : 0;
  });
  const parsedShowNotes = useMemo(
    () =>
      parseShowNotes(
        episode?.descriptionHtml,
        episode?.description ?? '',
        showNotesMaxDurationMs || undefined
      ),
    [episode?.descriptionHtml, episode?.description, showNotesMaxDurationMs]
  );
  const showNoteTimestampsList = useMemo(
    () => showNoteTimestamps(parsedShowNotes),
    [parsedShowNotes]
  );

  // The tabs (no Artwork tab: the top-right artwork opens it): a Video tab only with a known video.
  const tabFacts: PlayerTabFacts = {
    // The notice before a first YouTube video shows in the Video tab, also for a video only a
    // tap found (the menu knew a Spotify link).
    hasVideo: watchVideo.knownVideo !== null || youtubeNoticeVisible,
    hasNotes: parsedShowNotes.blocks.length > 0,
    hasChapters: sortedChapters.length > 0,
  };
  const currentTabChoice = tabChoice.episodeId === episodeId ? tabChoice : null;
  const viewTab = keepPlayerTab(
    currentTabChoice?.tab ?? currentTabChoice?.frozenDefault ?? defaultPlayerTab(tabFacts),
    tabFacts
  );
  useEffect(() => {
    tabFactsRef.current = tabFacts;
  });
  // Once the device's answers are in, the default stays: a video the server finds later adds
  // the Video tab without moving the listener off what they read.
  const answersLoaded = watchVideo.answersLoaded;
  useEffect(() => {
    if (!answersLoaded || !episodeId) return;
    setTabChoice((prev) =>
      prev.episodeId === episodeId && prev.frozenDefault
        ? prev
        : {
            episodeId,
            tab: prev.episodeId === episodeId ? prev.tab : null,
            frozenDefault: defaultPlayerTab(tabFactsRef.current),
          }
    );
  }, [answersLoaded, episodeId]);
  const videoStage = episode
    ? videoTabStage({ isVideo, inlineVideoEpisodeId: watchVideo.inline.episodeId, episodeId: episode.id })
    : 'poster';
  const inlinePlaying = watchVideo.inline.episodeId === episodeId && watchVideo.inline.playing;
  // While YouTube plays inline, toasts go below it: nothing may cover its player.
  const hudSpot = hudPlacement({ viewTab, videoStage });
  // The notice has the whole Video tab to itself (it scrolls), its links included.
  const noticeShown = youtubeNoticeVisible && watchVideo.knownVideo !== 'feed' && videoStage === 'poster';
  const shownPlaying = watchVideo.inline.episodeId === episodeId ? inlinePlaying : isPlaying;
  const knownVideoKind = watchVideo.knownVideo;
  const launchWatchVideoAction = watchVideo.launchWatchVideo;
  // The poster's play control (and the Notes banner): the feed's video in Spruce's player, or
  // YouTube inline, from the same moment.
  const videoOpening = videoOpeningEpisodeId !== null && videoOpeningEpisodeId === episodeId;
  const watchKnownVideo = useCallback(async () => {
    clearTapSeekCombo();
    if (videoOpening || !episodeId) return;
    setViewTab('video');
    if (knownVideoKind === 'feed') {
      await switchMediaVariant();
      return;
    }
    setVideoOpeningEpisodeId(episodeId);
    try {
      await launchWatchVideoAction();
    } finally {
      setVideoOpeningEpisodeId((current) => (current === episodeId ? null : current));
    }
  }, [clearTapSeekCombo, videoOpening, episodeId, setViewTab, knownVideoKind, switchMediaVariant, launchWatchVideoAction]);
  // The one gate for an inline YouTube video (YouTube's terms): one of the player's sheets, a
  // picker, the share sheet, a dialog or iOS over the app pauses it; another screen over the
  // player, the background or a stage too small for it hands back to the podcast. The session
  // keeps the last state, so a video a pending tap starts later honours it too.
  const otherCover = useInlineCovered();
  const sheetOpen =
    artworkViewerVisible ||
    termsSheetVisible ||
    speedSheetVisible ||
    sleepSheetVisible ||
    moreSheetVisible ||
    episodeActionsVisible ||
    zapModalVisible ||
    notesCreditsVisible;
  const inlineView = inlineVisibility({
    focused: isFocused,
    appState,
    covered: sheetOpen || otherCover,
    fits: videoFrame?.fits ?? true,
    fullscreen: watchVideo.inline.fullscreen,
  });
  const inlineSession = watchVideo.inlineSession;
  useEffect(() => {
    inlineSession.setVisibility(inlineView);
  }, [inlineView, inlineSession]);
  // Primitive integer selector: only changes when playback crosses a chapter boundary.
  const liveActiveChapterIdx = usePineStore((s) =>
    sortedChapters.length === 0
      ? -1
      : findActiveChapterIndex(sortedChapters, s.playback.positionMs)
  );
  const activeTapSeekState =
    tapSeekState && (!tapSeekState.episodeId || tapSeekState.episodeId === episodeId)
      ? tapSeekState
      : null;
  const tapSeekTargetMs = activeTapSeekState?.targetPosMs ?? null;
  const activeChapterIdx = useMemo(
    () =>
      tapSeekTargetMs !== null && sortedChapters.length > 0
        ? findActiveChapterIndex(sortedChapters, tapSeekTargetMs)
        : liveActiveChapterIdx,
    [tapSeekTargetMs, sortedChapters, liveActiveChapterIdx]
  );
  const activeChapter =
    activeChapterIdx >= 0 ? sortedChapters[activeChapterIdx] : undefined;
  const activeChapterTitle = chapterTitleAtIndex(sortedChapters, activeChapterIdx);
  // Primitive boolean selector: only changes when playback crosses the chapter's own end.
  const livePastChapterEnd = usePineStore((s) => isPastChapterEnd(activeChapter, s.playback.positionMs));
  const pastChapterEnd =
    tapSeekTargetMs !== null ? isPastChapterEnd(activeChapter, tapSeekTargetMs) : livePastChapterEnd;
  // After an explicit end the episode's artwork returns, even before the next chapter starts.
  const pictureUrl = pastChapterEnd ? undefined : chapterPictureUrl(activeChapter, episode?.chaptersSource);
  const chapterImage = useMemo(() => resolveChapterImageUri(pictureUrl), [pictureUrl]);
  // Recheck the cache on a new surface or chapter, never on playback ticks.
  const artworkSurface = !isFocused || !appActive ? null : artworkViewerVisible ? 'viewer' : viewTab;
  const chapterImageMissing = useMemo(
    // A new chapter object (a restored picture) is checked again, even at the same URL.
    () => artworkSurface !== null && Boolean(activeChapter) && isChapterImageMissing(pictureUrl),
    [activeChapter, pictureUrl, artworkSurface]
  );
  useEpisodeChapters(
    episode, isFocused && appActive, viewTab === 'chapters' || artworkViewerVisible,
    chapterImageMissing ? pictureUrl : undefined
  );
  // YouTube's player while it plays here; otherwise the poster (or the notice) holds the stage.
  const inlineVideoId = videoStage === 'youtube_inline' ? watchVideo.inline.videoId : null;
  // The rows under the video: the chapter line and the terms link (the notice carries its own).
  const videoLabels = (
    <>
      {activeChapter && !noticeShown ? (
        <TextArea area="chapters">
          <Text chrome numberOfLines={1} style={[styles.videoChapterLabel, themeStyles.text]}>
            Chapter {activeChapterIdx + 1}: {activeChapter.title}
          </Text>
        </TextArea>
      ) : null}
      {knownVideoKind === 'youtube' && videoStage !== 'feed_video' && !noticeShown ? (
        <Text
          chrome
          accessibilityRole="link"
          accessibilityLabel={YOUTUBE_TERMS_INFO_LABEL}
          onPress={showYoutubeTerms}
          style={[styles.videoTermsLink, themeStyles.accentText]}
        >
          {YOUTUBE_TERMS_INFO_LABEL}
        </Text>
      ) : null}
    </>
  );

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
    const tapActionTimers = tapActionTimersRef.current;
    return () => {
      if (chaptersRetryTimerRef.current) clearTimeout(chaptersRetryTimerRef.current);
      if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
      if (tapSeekExpiryTimerRef.current) clearTimeout(tapSeekExpiryTimerRef.current);
      for (const t of tapActionTimers) clearTimeout(t);
      tapActionTimers.clear();
    };
  }, []);


  const markInteractivePress = useCallback(() => {
    lastInteractivePressAtRef.current = Date.now();
  }, []);

  const handleShowNotesOpenUrl = useCallback(
    (url: string) => {
      markInteractivePress();
      Linking.openURL(url).catch(() => {});
    },
    [markInteractivePress]
  );

  const handleShowNotesTimestampPress = useCallback(
    (ms: number, label: string) => {
      markInteractivePress();
      clearTapSeekCombo();
      hapticImpact();
      seekToMs(ms).catch(() => {});
      showHud(`Jumped to ${label}`);
    },
    [markInteractivePress, clearTapSeekCombo, seekToMs, showHud]
  );

  const handleSkipActiveAd = useCallback(() => {
    clearTapSeekCombo();
    hapticImpact();
    skipActiveAdSegment().catch(() => {});
  }, [clearTapSeekCombo, skipActiveAdSegment]);

  const handleSkipActivePossibleAd = useCallback(() => {
    clearTapSeekCombo();
    hapticImpact();
    skipActivePossibleAdSegment().catch(() => {});
  }, [clearTapSeekCombo, skipActivePossibleAdSegment]);

  const commitSpeed = useCallback(
    (rate: number) => {
      const mediaKind = isVideo ? 'video' : 'audio';
      setPlaybackSpeed(clampSpeed(rate, mediaKind), saveSpeedPerPodcast).catch(() => {});
    },
    [isVideo, saveSpeedPerPodcast, setPlaybackSpeed]
  );

  // Player Touch Gestures:
  //  - Tap left / right side of player stage: YouTube-style cumulative escalating tap-to-seek
  //    (10s -> 30s -> 1m -> 2m -> 3m -> 5m+ anchored from tap 1 within 950ms window)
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
              clearTapSeekCombo();
              hapticImpact();
              togglePlayPauseWithHud(togglePlayPause, showHud);
            });
          } else {
            lastCenterTapAtRef.current = now;
          }
          return;
        }

        lastCenterTapAtRef.current = 0;
        scheduleGuardedTapAction(() => {
          if (isScrubbingRef.current) return;
          const storeState = usePineStore.getState();
          const curPlayback = storeState.playback;
          const liveEpId = curPlayback.currentEpisodeId;
          if (!liveEpId) return;
          const curEp = findEpisodeById(storeState.episodes, liveEpId);
          const knownDur = resolveScrubberDurationMs(
            curPlayback.durationMs,
            curEp?.durationMs ?? 0
          );
          const next = registerTapSeek(tapSeekStateRef.current, {
            direction: zone,
            nowMs: Date.now(),
            currentPosMs: curPlayback.positionMs,
            durationMs: knownDur,
            episodeId: liveEpId,
          });
          tapSeekStateRef.current = next;
          setTapSeekState(next);
          if (hudTimerRef.current) {
            clearTimeout(hudTimerRef.current);
            hudTimerRef.current = null;
          }
          setHudMessage(null);
          hapticImpact();
          if (next.targetPosMs !== curPlayback.positionMs) {
            seekToMs(next.targetPosMs).catch(() => {});
          }
          if (tapSeekExpiryTimerRef.current) {
            clearTimeout(tapSeekExpiryTimerRef.current);
          }
          tapSeekExpiryTimerRef.current = setTimeout(() => {
            tapSeekExpiryTimerRef.current = null;
            tapSeekStateRef.current = null;
            setTapSeekState(null);
          }, TAP_SEEK_COMBO_WINDOW_MS);
        });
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
        markInteractivePress();
        clearTapSeekCombo();
        hapticImpact();
        togglePlayPauseWithHud(togglePlayPause, showHud);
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
          markInteractivePress();
          clearTapSeekCombo();
          hapticImpact();
          skipForward().catch(() => {});
          showHud(`+${effectiveRules.skipForwardSeconds}s`);
        } else if (evt.translationX < -45) {
          markInteractivePress();
          clearTapSeekCombo();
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
    effectiveRules.skipForwardSeconds,
    effectiveRules.skipBackwardSeconds,
    togglePlayPause,
    skipForward,
    skipBackward,
    seekToMs,
    showHud,
    clearTapSeekCombo,
    markInteractivePress,
  ]);

  // Both layouts share the root SafeAreaView, so the key keeps one sheet instance across them:
  // the episode can end while the sheet closes, and a new instance never reports that dismissal.
  const notesCreditsSheet = (
    <NotesCreditsModal
      key="notes-credits-sheet"
      visible={notesCreditsVisible}
      theme={sheetTheme}
      onClose={closeNotesCredits}
      onTopupCompleted={handleNotesTopupCompleted}
      onDismissed={handleNotesCreditsDismissed}
    />
  );

  if (!episode) {
    return (
      <SafeAreaView
        style={[styles.safe, themeStyles.bg]}
        edges={PLAYER_SAFE_AREA_EDGES}
      >
        <StatusBar style={palette.statusBarStyle} />
        <View
          style={[
            styles.topSkipBar,
            themeStyles.headerBg,
            themeStyles.dividerBottom,
            { paddingTop: topSafePad },
          ]}
        >
          <TouchableOpacity
            accessibilityRole="button"
            onPress={dismissPlayer}
            style={styles.backChevronBtn}
            accessibilityLabel="Close Player"
          >
            <Ionicons name="chevron-back" size={26} color={palette.text} />
          </TouchableOpacity>
          <Text style={[styles.emptyTitle, themeStyles.text]}>Now Playing</Text>
          <View style={{ width: 44 }} />
        </View>
        <View style={styles.emptyCenter}>
          <Ionicons name="radio-outline" size={44} color={palette.textSubtle} />
          <Text style={[themeStyles.textMuted, { marginTop: 12, fontSize: 15 }]}>
            No episode currently loaded.
          </Text>
        </View>
        {notesCreditsSheet}
      </SafeAreaView>
    );
  }

  const episodeArtwork = resolveEpisodeArtwork(episode, podcast);
  const artworkUri = resolveChapterArtwork(chapterImage, episodeArtwork, chapterImageMissing);
  // The OS may purge a file between the existence check and the native image load.
  const fallbackArtwork = artworkUri === episodeArtwork ? resolvePodcastArtwork(podcast) : episodeArtwork;

  const queueIdx = queueEpisodeIds.indexOf(episode.id);
  const queueLen = queueEpisodeIds.length;
  const contextLabel = activePlaylist
    ? `${activePlaylist.name.toLowerCase()}${queueIdx >= 0 ? ` (${queueIdx + 1} of ${queueLen})` : ''}`
    : `${showTitle}${queueIdx >= 0 && queueLen > 1 ? ` (${queueIdx + 1} of ${queueLen})` : ''}`;

  const dateLabel = formatDateTimeShort(episode.pubDate || episode.addedAt);

  const continuousPlayActive = activePlaylist
    ? activePlaylist.continuousPlay
    : settings.continuousPlayback;

  const confirmDeleteBookmark = (bookmark: EpisodeBookmark) => {
    confirmAction(deleteBookmarkConfirmation(bookmark), () => {
      deleteBookmark(episode.id, bookmark.id).catch(() => {});
    });
  };

  return (
    <SafeAreaView
      style={[styles.safe, themeStyles.chromeBg]}
      edges={PLAYER_SAFE_AREA_EDGES}
      onLayout={handleAvailableLayout}
    >
      <StatusBar style={palette.statusBarStyle} />

      {/* Chrome: one capped text scale (header, strip and tab pills keep one row each). */}
      <TextChrome>
        <View onLayout={handleHeaderLayout}>
          {/* 1. Header: Close beside the titles (no separate top bar), optional Episode Actions and
              the artwork on the right. It starts under the status bar, so the notes get the room. */}
          <View
            style={[
              styles.metaHeader,
              themeStyles.headerBg,
              { paddingTop: topSafePad + META_HEADER_TOP_GAP },
            ]}
          >
            <TouchableOpacity
              accessibilityRole="button"
              onPress={dismissPlayer}
              hitSlop={10}
              style={styles.metaBackBtn}
              accessibilityLabel="Close Player"
            >
              <Ionicons name="chevron-back" size={28} color={palette.text} />
            </TouchableOpacity>

            <TouchableOpacity
              accessibilityRole="button"
              activeOpacity={0.75}
              onPress={() => {
                if (podcast) {
                  dismissPlayer();
                  router.push(showRoute(podcast));
                }
              }}
              style={styles.metaTextCol}
            >
              <Text numberOfLines={1} style={[styles.metaPodcastTitle, themeStyles.textMuted]}>
                {showTitle}
              </Text>
              <Text
              numberOfLines={compactHeader ? 1 : 2}
              style={[styles.metaEpisodeTitle, themeStyles.text]}
            >
                {episode.title}
              </Text>
            </TouchableOpacity>

            {settings.showActionsButton ? (
              <TouchableOpacity
                accessibilityRole="button"
                onPress={() => {
                  haptic();
                  setEpisodeActionsVisible(true);
                }}
                hitSlop={8}
                style={styles.metaActionBtn}
                accessibilityLabel="Episode Actions"
              >
                <EpisodeActionsCircleIcon size={21} color={palette.text} />
              </TouchableOpacity>
            ) : null}

            <TouchableOpacity
              accessibilityRole="button"
              activeOpacity={0.8}
              onPress={() => {
                haptic();
                setArtworkViewerVisible(true);
              }}
              accessibilityLabel="Show Artwork"
              style={styles.metaArtworkBtn}
            >
              <PodcastArtwork
                uri={artworkUri}
                fallbackUri={fallbackArtwork}
                title={podcast?.title ?? episode.title}
                size={56}
                radius={6}
                theme={theme}
                isImportedMedia={podcast?.isImportedMedia}
                isVideo={isVideo}
              />
            </TouchableOpacity>
          </View>

          {/* 3. Downcast Sub-strip: playlist position on left, timestamp on right (left out
              while the header is compact). */}
          {compactHeader ? null : (
            <View style={[styles.contextStrip, themeStyles.stripBg]}>
              <Text numberOfLines={1} style={[styles.contextStripText, themeStyles.textMuted]}>
                {contextLabel}
              </Text>
              <Text numberOfLines={1} style={[styles.contextStripDate, themeStyles.textMuted]}>
                {dateLabel}
              </Text>
            </View>
          )}

          {/* 4. Subtle Compact View Pills (Notes | Video, only with a known video | Chapters | Queue | Marks) */}
          <View style={[styles.pillBar, themeStyles.stripBg]}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.pillRow}
            >
              {playerTabsFor(tabFacts.hasVideo)
                .map((key) => {
                  if (key === 'chapters' && sortedChapters.length > 0) return { key, label: `Chapters (${sortedChapters.length})` };
                  if (key === 'queue') return { key, label: `Queue (${queueLen})` };
                  if (key === 'marks' && episode.bookmarks.length > 0) return { key, label: `Marks (${episode.bookmarks.length})` };
                  return { key, label: PLAYER_TAB_LABELS[key] };
                })
                .map((tab) => {
                const active = viewTab === tab.key;
                return (
                  <TouchableOpacity
                    key={tab.key}
                    onPress={() => setViewTab(tab.key)}
                    hitSlop={PILL_HIT_SLOP}
                    accessibilityRole="tab"
                    accessibilityLabel={`${tab.label} tab`}
                    accessibilityState={{ selected: active }}
                    style={[styles.pillBtn, active && themeStyles.activeTabPill]}
                  >
                    <Text
                      chrome
                      numberOfLines={1}
                      style={[
                        styles.pillText,
                        active ? themeStyles.text : themeStyles.textMuted,
                      ]}
                    >
                      {tab.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </TextChrome>

      {/* 5. Main Stage: Scrollable Show Notes by default (+ universal center HUD overlay!) */}
      <View
        style={[styles.stageArea, themeStyles.notesBg, { minHeight: stageMinHeight }]}
        onLayout={(e) => {
          const { width: w, height: h } = e.nativeEvent.layout;
          if (w > 0) stageWidthRef.current = w;
          setStageSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
        }}
      >
        {viewTab === 'notes' ? (
          <GestureDetector gesture={playerGesture}>
            <ScrollView
              style={styles.stageScroll}
              contentContainerStyle={styles.notesContent}
              showsVerticalScrollIndicator
            >
              {knownVideoKind && videoStage === 'poster' ? (
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel="Watch video"
                  onPress={() => {
                    markInteractivePress();
                    watchKnownVideo().catch(() => {});
                  }}
                  disabled={switchingVariant || videoOpening}
                  style={[styles.switchVideoBanner, themeStyles.bannerSurface]}
                >
                  <Ionicons name="videocam-outline" size={14} color={palette.accentOnBanner} />
                  <Text style={[styles.activeChapterText, themeStyles.text]}>
                    {switchingVariant || videoOpening ? 'Switching to Video…' : 'Watch Video'}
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
                  style={[styles.activeChapterBanner, themeStyles.bannerCard]}
                >
                  <Ionicons
                    name={isPlaying ? 'volume-high' : 'list'}
                    size={14}
                    color={palette.accentOnBanner}
                  />
                  <TextArea area="chapters">
                    <Text numberOfLines={1} style={[styles.activeChapterText, themeStyles.text]}>
                      Ch {activeChapterIdx + 1}/{sortedChapters.length}: {activeChapter.title}
                    </Text>
                  </TextArea>
                </TouchableOpacity>
              ) : null}

              {parsedShowNotes.blocks.length === 0 ? (
                <View style={styles.emptyNotesWrap}>
                  <Text style={[styles.emptyNotesText, themeStyles.textMuted]}>
                    No show notes available for this episode.
                  </Text>
                </View>
              ) : (
                <PlayerShowNotesContent
                  notes={parsedShowNotes}
                  timestamps={showNoteTimestampsList}
                  palette={palette}
                  tapSeekTargetMs={tapSeekTargetMs}
                  onOpenUrl={handleShowNotesOpenUrl}
                  onTimestampPress={handleShowNotesTimestampPress}
                />
              )}
            </ScrollView>
          </GestureDetector>
        ) : null}

        {viewTab === 'video' ? (
          <View style={styles.videoContainer}>
            {videoStage === 'feed_video' ? (
              <VideoPodcastStage
                palette={palette}
                canSwitchToAudio={hasOppositeVariant && !switchingVariant}
                onSwitchToAudio={handleSwitchMediaVariant}
              />
            ) : inlineVideoId ? (
              <InlineYoutubeStage
                session={watchVideo.inlineSession}
                videoId={inlineVideoId}
                startSec={watchVideo.inline.startVideoSec}
                notice={hudSpot === 'below_video' ? hudMessage : null}
                episodeId={episode.id}
                scrubChapterChannel={scrubChapterChannel}
                frame={videoFrame}
                palette={palette}
              />
            ) : (
              // Scrolls when the stage is short or the text is large: the poster, every notice
              // button and the links stay reachable.
              <ScrollView style={styles.posterScroll} contentContainerStyle={styles.posterScrollContent}>
                {noticeShown ? (
                  <YoutubeNoticeCard
                    palette={palette}
                    frame={posterFrame}
                    onClose={() => setYoutubeNoticeVisible(false)}
                    onWatchOutside={() => {
                      setYoutubeNoticeVisible(false);
                      watchVideo.launchWatchVideoOutside().catch(() => {});
                    }}
                    onAgree={() => {
                      setYoutubeNoticeVisible(false);
                      markYoutubeNoticeRead();
                      PineDatabase.saveYoutubeAgreement(YOUTUBE_NOTICE_VERSION).catch(() => {});
                      watchKnownVideo().catch(() => {});
                    }}
                  />
                ) : (
                  <VideoPosterStage
                    artworkUri={artworkUri}
                    fallbackArtworkUri={fallbackArtwork}
                    title={podcast?.title ?? episode.title}
                    theme={theme}
                    isImportedMedia={podcast?.isImportedMedia}
                    accent={palette.videoPosterAccent}
                    sourceLabel={knownVideoKind ? videoSourceLabel(knownVideoKind) : null}
                    busy={switchingVariant || videoOpening}
                    frame={posterFrame}
                    onWatch={() => {
                      markInteractivePress();
                      watchKnownVideo().catch(() => {});
                    }}
                  />
                )}
                {videoLabels}
              </ScrollView>
            )}
            {videoStage === 'feed_video' || inlineVideoId ? videoLabels : null}
          </View>
        ) : null}

        {viewTab === 'chapters' ? (
          <TextArea area="chapters">
            <FlatList
              ref={chaptersListRef}
              style={styles.stageScroll}
              data={sortedChapters}
              extraData={`${activeChapterIdx}|${isPlaying}`}
              keyExtractor={(ch, idx) => `${ch.id}_${idx}`}
              windowSize={7}
              maxToRenderPerBatch={8}
              initialNumToRender={12}
              removeClippedSubviews={Platform.OS === 'android'}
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
                  <Ionicons name="list-outline" size={32} color={palette.textSubtle} />
                  <Text style={[themeStyles.textMuted, { marginTop: 8 }]}>
                    No chapters found for this episode.
                  </Text>
                </View>
              }
              renderItem={({ item: ch, index: idx }) => {
                const isActive = idx === activeChapterIdx;
                return (
                  <TouchableOpacity
                    onPress={() => {
                      clearTapSeekCombo();
                      haptic();
                      chaptersScrollPausedUntilRef.current = 0;
                      seekToMs(ch.startMs).catch(() => {});
                    }}
                    style={[
                      styles.listItemRow,
                      themeStyles.dividerBottom,
                      isActive && themeStyles.bannerSurface,
                      {
                        borderLeftWidth: 3,
                        borderLeftColor: isActive ? palette.accentOnBanner : 'transparent',
                        paddingLeft: 13,
                      },
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isActive }}
                    accessibilityLabel={`Chapter ${idx + 1}: ${ch.title}, starts at ${formatTimeMs(ch.startMs)}${isActive ? ', currently playing' : ''}`}
                  >
                    <View style={{ width: chapterNumberWidth, alignItems: 'flex-start', justifyContent: 'center' }}>
                      {isActive ? (
                        <Ionicons
                          name={isPlaying ? 'volume-high' : 'play'}
                          size={15}
                          color={palette.accentOnBanner}
                        />
                      ) : (
                        <Text
                          chrome
                          style={{
                            fontSize: 12,
                            fontWeight: '600',
                            fontVariant: ['tabular-nums'],
                            color: palette.textSubtle,
                          }}
                        >
                          {idx + 1}
                        </Text>
                      )}
                    </View>
                    <View style={{ flex: 1, minWidth: chapterTitleMinWidth, marginRight: 10 }}>
                      <Text
                        numberOfLines={2}
                        style={{
                          fontSize: 16,
                          fontWeight: isActive ? '700' : '500',
                          color: palette.text,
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
                            style={{
                              fontSize: 12,
                              color: isActive ? palette.accentOnBanner : palette.accent,
                              marginTop: 2,
                            }}
                          >
                            {ch.href}
                          </Text>
                        </TouchableOpacity>
                      ) : null}
                    </View>
                    <Text
                      chrome
                      style={{
                        fontSize: 12.5,
                        fontWeight: isActive ? '700' : '600',
                        fontVariant: ['tabular-nums'],
                        color: isActive ? palette.accentOnBanner : palette.textMuted,
                      }}
                    >
                      {formatTimeMs(ch.startMs)}
                    </Text>
                  </TouchableOpacity>
                );
              }}
            />
          </TextArea>
        ) : null}

        {viewTab === 'queue' ? (
          <PlayerQueueList
            queueEpisodeIds={queueEpisodeIds}
            currentEpisodeId={episode.id}
            activePlaylistId={activePlaylistId}
            palette={palette}
            theme={theme}
            themeStyles={themeStyles}
            playEpisode={playEpisode}
            removeFromQueue={removeFromQueue}
          />
        ) : null}

        {viewTab === 'marks' ? (
          <FlatList
            style={styles.stageScroll}
            data={episode.bookmarks}
            keyExtractor={(bm) => bm.id}
            windowSize={7}
            maxToRenderPerBatch={8}
            initialNumToRender={12}
            removeClippedSubviews={Platform.OS === 'android'}
            ListHeaderComponent={
              <View>
                <AddBookmarkHeaderButton
                  episodeId={episode.id}
                  palette={palette}
                  addBookmark={addBookmark}
                  showHud={showHud}
                />
                {episode.bookmarks.length > 0 ? (
                  <TouchableOpacity
                    accessibilityRole="button"
                    onPress={() => {
                      handleOpenOrCaptureNote().catch(() => {});
                    }}
                    disabled={capturingNote}
                    style={[
                      styles.bookmarksNoteBanner,
                      themeStyles.bannerSurface,
                      themeStyles.dividerBottom,
                    ]}
                  >
                    <Ionicons
                      name="document-text-outline"
                      size={16}
                      color={palette.accentOnBanner}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        themeStyles.text,
                        { fontWeight: '600', fontSize: 13, flex: 1 },
                      ]}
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
                <Ionicons name="bookmark-outline" size={30} color={palette.textSubtle} />
                <Text style={[themeStyles.textMuted, { marginTop: 8 }]}>
                  No bookmarks saved for this episode yet.
                </Text>
              </View>
            }
            renderItem={({ item: bm }) => (
              <TouchableOpacity
                onPress={() => {
                  clearTapSeekCombo();
                  haptic();
                  seekToMs(bm.positionMs).catch(() => {});
                  showHud(`Jumped to ${formatTimeMs(bm.positionMs)}`);
                }}
                style={[styles.listItemRow, themeStyles.dividerBottom]}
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
                    color: palette.accent,
                    fontVariant: ['tabular-nums'],
                    width: bookmarkTimeWidth,
                  }}
                >
                  {formatTimeMs(bm.positionMs)}
                </Text>
                <Text numberOfLines={2} style={{ flex: 1, fontSize: 14, color: palette.text }}>
                  {bm.note}
                </Text>
                <TouchableOpacity
                  onPress={() => confirmDeleteBookmark(bm)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={`Delete bookmark at ${formatTimeMs(bm.positionMs)}`}
                >
                  <Ionicons name="trash-outline" size={18} color={palette.textSubtle} />
                </TouchableOpacity>
              </TouchableOpacity>
            )}
          />
        ) : null}

        {/* Floating pills and toasts over the stage are chrome. */}
        <TextChrome>
          {/* Smart Skip Floating Controls: Manual "Skip Ad" button.
              None while YouTube plays inline: the podcast is paused, and nothing may cover the video. */}
          {hudSpot === 'below_video' ? null : effectiveRules.smartSkipMode === 'manual' &&
          activeAdSegment &&
          !isScrubbingUi ? (
            <SmartSkipAdOverlay
              kind="manual"
              segment={activeAdSegment}
              palette={palette}
              onSkip={handleSkipActiveAd}
            />
          ) : effectiveRules.smartSkipMode !== 'off' &&
            activePossibleAdSegment &&
            !isScrubbingUi ? (
            <SmartSkipAdOverlay
              kind="possible"
              segment={activePossibleAdSegment}
              palette={palette}
              onSkip={handleSkipActivePossibleAd}
            />
          ) : null}

          {/* Bottom-of-stage floating stack: keeps ScrubChapterOverlay cleanly above the Smart Skip
              Undo pill and above `errorBar` / `VideoSyncNudgeBar` (which live below `stageArea`).
              Hidden while YouTube plays inline (`hudSpot === 'below_video'`) so nothing covers it. */}
          {hudSpot === 'below_video' ? null : (
            <View pointerEvents="box-none" style={styles.stageBottomFloatingStack}>
              <ScrubChapterOverlay
                episodeId={episode.id}
                channel={scrubChapterChannel}
                palette={palette}
              />
              {lastSmartSkipNotice &&
              !(
                effectiveRules.smartSkipMode === 'manual' &&
                activeAdSegment &&
                !isScrubbingUi
              ) &&
              !(
                effectiveRules.smartSkipMode !== 'off' &&
                activePossibleAdSegment &&
                !isScrubbingUi
              ) ? (
                <View style={[styles.smartSkipUndoPill, themeStyles.floatingPill]}>
                  <Ionicons name="play-skip-forward" size={14} color={palette.accent} />
                  <Text chrome numberOfLines={1} style={[styles.smartSkipUndoLabel, themeStyles.text]}>
                    {lastSmartSkipNotice.sponsor
                      ? `Skipped ${lastSmartSkipNotice.sponsor} Ad (${formatAdDurationShort(lastSmartSkipNotice.savedSec)})`
                      : `Skipped Ad (${formatAdDurationShort(lastSmartSkipNotice.savedSec)})`}
                  </Text>
                  <TouchableOpacity
                    onPress={() => {
                      clearTapSeekCombo();
                      haptic();
                      undoLastSmartSkip().catch(() => {});
                    }}
                    hitSlop={8}
                    style={[styles.smartSkipUndoBtn, themeStyles.smartSkipUndoBtnBg]}
                    accessibilityRole="button"
                    accessibilityLabel="Undo skipped ad"
                  >
                    <Text chrome style={[styles.smartSkipUndoBtnText, themeStyles.accentOnBannerText]}>
                      Undo
                    </Text>
                  </TouchableOpacity>
                </View>
              ) : null}
            </View>
          )}

          {/* YouTube-style Cumulative Escalating Tap-to-Seek Side Overlay */}
          {hudSpot === 'over_stage' ? (
            <TapSeekOverlay state={activeTapSeekState} palette={palette} />
          ) : null}

          {/* Center HUD toast over the stage; below the video while YouTube plays inline (hudPlacement). */}
          {hudMessage && hudSpot === 'over_stage' ? (
            <View pointerEvents="none" style={styles.hudCenterOverlay}>
              <View style={[styles.hudBox, themeStyles.hudBox]}>
                <Text chrome style={[styles.hudBoxText, themeStyles.hudText]}>{hudMessage}</Text>
              </View>
            </View>
          ) : null}
        </TextChrome>
      </View>

      {/* Chrome: one capped text scale, so the bars keep their shape and the stage its room. */}
      <TextChrome>
        <View onLayout={handleBottomBarsLayout}>
          {playbackError ? (
            <View style={[styles.errorBar, { backgroundColor: theme.colors.destructive }]}>
              <Text
                numberOfLines={2}
                style={{ color: palette.destructiveText, fontSize: 12, fontWeight: '600' }}
              >
                {playbackError}
              </Text>
            </View>
          ) : null}

          <VideoSyncNudgeBar
            visible={watchVideo.nudgeVisible}
            offsetSec={watchVideo.syncOffsetSec}
            palette={palette}
            onNudge={watchVideo.nudgeOffset}
            onReopen={() => {
              watchVideo.reopenWithOffset().catch(() => {});
            }}
            onDismiss={watchVideo.dismissNudge}
          />

          {/* 6. Bottom Dock: Isolated Scrubber + Transport + Utilities */}
          <View style={[styles.bottomDock, themeStyles.bottomDockSurface]}>
            <PlayerScrubberDock
              episodeId={episode.id}
              episodeDurationMs={episode.durationMs}
              chapters={sortedChapters}
              activeChapterTitle={activeChapterTitle}
              playbackSpeed={playbackSpeed}
              isBuffering={isBuffering}
              smartSpeedEnabled={smartSpeed.value}
              showRemainingTime={settings.showRemainingTime}
              palette={palette}
              tapSeekTargetMs={tapSeekTargetMs}
              onScrubStart={handleScrubStart}
              onScrubEnd={handleScrubEnd}
              onScrubChapterTitleChange={scrubChapterChannel.publish}
              onClearTapSeek={clearTapSeekCombo}
              seekToMs={seekToMs}
            />

            {/* Primary Transport Row: Continuous Play | -30s (or ⏮) | ⏸/▶ | +30s (or ⏭) | 1¼X + ⚡ */}
            <View style={styles.transportRow}>
              {/* Continuous Play Toggle */}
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
                  color={continuousPlayActive ? palette.accent : palette.textSubtle}
                />
              </TouchableOpacity>

              {settings.showSkipButtonsOnPlayer ? (
                <TouchableOpacity
                  accessibilityRole="button"
                  onPress={() => {
                    clearTapSeekCombo();
                    haptic();
                    skipToPreviousChapter().catch(() => {});
                  }}
                  hitSlop={8}
                  style={styles.transportBtn}
                  accessibilityLabel="Previous Chapter or Episode"
                >
                  <Ionicons name="play-skip-back" size={30} color={palette.text} />
                </TouchableOpacity>
              ) : (
                <TouchableOpacity
                  accessibilityRole="button"
                  onPress={() => quickSkipBySeconds(-30, '-30s')}
                  hitSlop={8}
                  style={styles.transportBtn}
                  accessibilityLabel="Skip back 30 seconds"
                >
                  <Skip30Icon direction="back" size={34} color={palette.text} />
                </TouchableOpacity>
              )}

              <TouchableOpacity
                accessibilityRole="button"
                onPress={() => {
                  haptic();
                  togglePlayPause().catch((err) =>
                    alertOverPlayer(
                      'Playback Error',
                      err instanceof Error ? err.message : String(err)
                    )
                  );
                }}
                hitSlop={8}
                style={styles.playPauseBtn}
                accessibilityLabel={shownPlaying ? 'Pause' : 'Play'}
              >
                {isBuffering && !inlinePlaying ? (
                  <ActivityIndicator size="large" color={palette.text} animating={spinnersActive} />
                ) : (
                  <Ionicons
                    name={shownPlaying ? 'pause' : 'play'}
                    size={42}
                    color={palette.text}
                    style={!shownPlaying ? { marginLeft: 4 } : undefined}
                  />
                )}
              </TouchableOpacity>

              {settings.showSkipButtonsOnPlayer ? (
                <TouchableOpacity
                  accessibilityRole="button"
                  onPress={() => {
                    clearTapSeekCombo();
                    haptic();
                    skipToNextChapter().catch(() => {});
                  }}
                  hitSlop={8}
                  style={styles.transportBtn}
                  accessibilityLabel="Next Chapter or Episode"
                >
                  <Ionicons name="play-skip-forward" size={30} color={palette.text} />
                </TouchableOpacity>
              ) : (
                <TouchableOpacity
                  accessibilityRole="button"
                  onPress={() => quickSkipBySeconds(30, '+30s')}
                  hitSlop={8}
                  style={styles.transportBtn}
                  accessibilityLabel="Skip forward 30 seconds"
                >
                  <Skip30Icon direction="forward" size={34} color={palette.text} />
                </TouchableOpacity>
              )}

              {/* Speed (1¼X) + Overcast Smart Speed (⚡) Right Next To Each Other */}
              <View style={styles.speedSmartCluster}>
                <TouchableOpacity
                  accessibilityRole="button"
                  onPress={() => {
                    haptic();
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
                      .then((next) => showHud(`Speed ${formatSpeedLabel(next)}`))
                      .catch(alertControlNotChanged("Couldn't Change Speed"));
                  }}
                  delayLongPress={280}
                  hitSlop={6}
                  style={styles.speedFractionBtn}
                  accessibilityLabel={`Playback speed ${formatSpeedLabel(playbackSpeed)}. Tap for speed and Smart Speed controls, hold to cycle presets`}
                >
                  <Text style={[styles.speedFractionText, themeStyles.accentText]}>
                    {formatSpeedFraction(playbackSpeed)}
                  </Text>
                </TouchableOpacity>

                {!isVideo ? (
                  <TouchableOpacity
                    accessibilityRole="button"
                    onPress={() => {
                      haptic();
                      const next = !smartSpeed.value;
                      smartSpeed
                        .onChange(next)
                        .then((on) => {
                          if (on === next) showHud(next ? 'Smart Speed enabled' : 'Smart Speed disabled');
                        })
                        .catch(alertControlNotChanged("Couldn't Change Smart Speed"));
                    }}
                    hitSlop={6}
                    style={[
                      styles.smartSpeedMiniBtn,
                      smartSpeed.value ? themeStyles.smartSpeedBtnActive : themeStyles.smartSpeedBtn,
                    ]}
                    accessibilityLabel={
                      smartSpeed.value
                        ? 'Smart Speed silence trimming on'
                        : 'Smart Speed silence trimming off'
                    }
                  >
                    <Ionicons
                      name={smartSpeed.value ? 'flash' : 'flash-outline'}
                      size={13}
                      color={smartSpeed.value ? palette.accentOnBanner : palette.textSubtle}
                    />
                  </TouchableOpacity>
                ) : null}
              </View>
            </View>

            {/* Downcast Bottom Utility Icons: Sleep Timer | Bookmark | Pine Notes | Share/More | AirPlay */}
            <View style={styles.bottomUtilityRow}>
              <SleepTimerUtilityButton
                sleepTimerType={sleepTimer.type}
                palette={palette}
                onPress={openSleepSheet}
              />

              <TouchableOpacity
                accessibilityRole="button"
                onPress={async () => {
                  haptic();
                  const pos = usePineStore.getState().playback.positionMs;
                  await addBookmark(episode.id, pos, `Saved at ${formatTimeMs(pos)}`);
                  showHud(`Bookmarked ${formatTimeMs(pos)}`);
                }}
                hitSlop={8}
                style={styles.bottomUtilBtn}
                accessibilityLabel="Bookmark Timestamp"
              >
                <Ionicons name="bookmark-outline" size={21} color={palette.textMuted} />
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
                  color={hasCurrentPersonalNote ? palette.accent : palette.textMuted}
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
                  <ActivityIndicator
                    size="small"
                    color={palette.accent}
                    animating={spinnersActive}
                  />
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
                        ? palette.accent
                        : palette.textMuted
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
                <Ionicons name="share-outline" size={23} color={palette.textMuted} />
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
                  <View style={[styles.zapIconBadge, themeStyles.zapBadge]}>
                    <Ionicons name="flash" size={15} color={palette.zapColor} />
                    <Text chrome style={[styles.zapPillLabel, themeStyles.zapLabel]}>Zap</Text>
                  </View>
                </TouchableOpacity>
              ) : null}

              <View style={styles.bottomUtilBtn}>
                {Platform.OS === 'ios' ? (
                  NativeAirPlayView ? (
                    <NativeAirPlayView
                      tint={palette.textMuted}
                      activeTint={palette.accent}
                      prioritizeVideoDevices={isVideo}
                      style={{ width: 26, height: 26 }}
                    />
                  ) : (
                    <VideoAirPlayButton
                      tint={palette.textMuted}
                      activeTint={palette.accent}
                      style={{ width: 26, height: 26 }}
                    />
                  )
                ) : (
                  <TouchableOpacity
                    accessibilityRole="button"
                    onPress={() =>
                      alertOverPlayer(
                        'Audio Output',
                        'Use your Android system media output switcher in Quick Settings to cast or route to Bluetooth devices.'
                      )
                    }
                    hitSlop={8}
                    accessibilityLabel="Audio output"
                  >
                    <Ionicons name="radio-outline" size={23} color={palette.textMuted} />
                  </TouchableOpacity>
                )}
              </View>
            </View>
          </View>
        </View>
      </TextChrome>

      {/* Speed & Overcast Smart Speed Modal (mounted only while open) */}
      <PlayerSpeedSheet
        visible={speedSheetVisible}
        podcast={podcast}
        isVideo={isVideo}
        playbackSpeed={playbackSpeed}
        settings={settings}
        effectiveVoiceBoost={effectiveRules.voiceBoost}
        effectiveSmartSkipMode={effectiveRules.smartSkipMode}
        saveSpeedPerPodcast={saveSpeedPerPodcast}
        setSaveSpeedPerPodcast={setSaveSpeedPerPodcast}
        theme={sheetTheme}
        insets={insets}
        onCommitSpeed={commitSpeed}
        onClose={closeSpeedSheet}
        showHud={showHud}
        setPlaybackSpeed={setPlaybackSpeed}
        clearCurrentPodcastSpeedOverride={clearCurrentPodcastSpeedOverride}
        setVoiceBoostEnabled={setVoiceBoostEnabled}
        setSmartSkipMode={setSmartSkipMode}
        updateGlobalSettings={updateGlobalSettings}
      />

      {/* Sleep Timer Sheet (subscribes to countdown only while open) */}
      <PlayerSleepTimerSheet
        visible={sleepSheetVisible}
        sleepTimer={sleepTimer}
        hasChapters={episode.chapters.length > 0}
        theme={sheetTheme}
        extendSleepTimer={extendSleepTimer}
        setSleepTimer={setSleepTimer}
        showHud={showHud}
        onClose={closeSleepSheet}
      />

      {/* Share & More Player Actions Sheet */}
      <ActionSheetModal
        visible={moreSheetVisible}
        title={episode.title}
        items={[
          ...(watchVideo.menuVisible
            ? [
                {
                  label: 'Watch Video',
                  subtitle: watchVideo.menuSubtitle,
                  icon: 'videocam-outline' as const,
                  onPress: () => {
                    setTimeout(() => {
                      watchVideo.launchWatchVideo().catch(() => {});
                    }, 60);
                  },
                },
              ]
            : []),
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
              const posMs = usePineStore.getState().playback.positionMs;
              // The share sheet covers the player: an inline video pauses until it closes.
              whileCoveringPlayer(() =>
                Share.share({
                  title: episode.title,
                  message: appendShareUrl(
                    `Listening to "${episode.title}" (${podcast?.title ?? ''}) at ${formatTimeMs(posMs)}`,
                    shareableEpisodeUrl(episode, podcast)
                  ),
                })
              ).catch(() => {});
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
          ...(podcast && isSubscribedShow(podcast)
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
                const marked = setEpisodePlayed(episode.id, true);
                // Taken after the mark counted itself as the listener's action.
                const intent = getPlayIntentMark();
                await marked;
                // A play, pause or seek meanwhile, or an episode end that moved on, wins.
                const live = usePineStore.getState().playback;
                if (!isPlayIntentCurrent(intent) || live.currentEpisodeId !== episode.id) return;
                await playNextEpisode();
              } catch (err) {
                alertOverPlayer(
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
        theme={sheetTheme}
      />

      <EpisodeActionSheet
        episodeId={episode.id}
        visible={episodeActionsVisible}
        onClose={() => setEpisodeActionsVisible(false)}
        theme={sheetTheme}
      />

      <ActionSheetModal
        visible={termsSheetVisible}
        title={YOUTUBE_TERMS_INFO_LABEL}
        subtitle="Videos here play in YouTube's own player, under these terms and policies."
        items={YOUTUBE_TERMS_LINKS.map((link) => ({
          label: link.label,
          icon: 'document-text-outline' as const,
          onPress: () => {
            Linking.openURL(link.url).catch(() => {});
          },
        }))}
        onClose={() => setTermsSheetVisible(false)}
        theme={sheetTheme}
      />

      <ArtworkViewerModal
        visible={artworkViewerVisible}
        onClose={() => setArtworkViewerVisible(false)}
        artworkUri={artworkUri}
        fallbackArtworkUri={fallbackArtwork}
        title={podcast?.title ?? episode.title}
        theme={theme}
        isImportedMedia={podcast?.isImportedMedia}
      />

      {effectiveValueBlock ? (
        <BoostZapModal
          visible={zapModalVisible}
          onClose={() => setZapModalVisible(false)}
          valueBlock={effectiveValueBlock}
          podcastTitle={showTitle}
          podcast={podcast}
          episodeTitle={episode.title}
          episodeGuid={episode.guid}
          zapTarget="episode"
          theme={sheetTheme}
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
    justifyContent: 'space-between',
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
  topActionBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  skip30Wrap: {
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  skip30DigitsOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: 4,
  },
  skip30Digits: {
    fontSize: 11.5,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
  },
  tapSeekZoneOverlay: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: '46%',
    justifyContent: 'center',
    zIndex: 19,
  },
  tapSeekZoneLeft: {
    left: 0,
    alignItems: 'flex-start',
  },
  tapSeekZoneRight: {
    right: 0,
    alignItems: 'flex-end',
  },
  tapSeekPill: {
    width: '100%',
    height: '72%',
    minHeight: 150,
    maxHeight: 260,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  tapSeekPillLeft: {
    borderTopRightRadius: 130,
    borderBottomRightRadius: 130,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  tapSeekPillRight: {
    borderTopLeftRadius: 130,
    borderBottomLeftRadius: 130,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: StyleSheet.hairlineWidth,
  },
  tapSeekPrimaryText: {
    fontSize: 22,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    textAlign: 'center',
  },
  tapSeekHintText: {
    fontSize: 12.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    marginTop: 4,
    textAlign: 'center',
  },
  emptyTitle: {
    flex: 1,
    textAlign: 'center',
    fontSize: 16,
    fontWeight: '600',
  },
  // Each item fills the row's height and centres its own content. iOS screen readers order by
  // position, so equal tops make them read left to right: Close Player first, even when a
  // two-line title or a large text size makes the titles the tallest item.
  metaHeader: {
    flexDirection: 'row',
    alignItems: 'stretch',
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 12,
  },
  // The chevron's glyph sits flush with the screen edge and close to the titles; its touch
  // target stays 44 pt.
  metaBackBtn: {
    width: 44,
    minHeight: 44,
    marginLeft: -12,
    marginRight: -8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metaTextCol: {
    flex: 1,
    justifyContent: 'center',
  },
  metaActionBtn: {
    width: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metaArtworkBtn: {
    justifyContent: 'center',
  },
  metaPodcastTitle: {
    fontSize: 14,
    fontWeight: '400',
  },
  metaEpisodeTitle: {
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
    fontSize: 12,
    flex: 1,
    marginRight: 10,
  },
  contextStripDate: {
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
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 12,
  },
  switchVideoBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    marginBottom: 10,
  },
  zapIconBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    paddingHorizontal: 9,
    minHeight: 28,
    paddingVertical: 3,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  zapPillLabel: {
    fontSize: 12,
    fontWeight: '700',
  },
  activeChapterText: {
    fontSize: 12.5,
    fontWeight: '600',
    flex: 1,
  },
  emptyNotesWrap: {
    paddingVertical: 40,
    alignItems: 'center',
  },
  emptyNotesText: {
    fontSize: 15,
  },
  notesBody: {
    fontSize: 17,
    lineHeight: 24,
    fontWeight: '400',
  },
  notesLink: {
    textDecorationLine: 'underline',
  },
  notesTimestamp: {
    fontWeight: '700',
  },
  videoContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 12,
    // Nothing in the Video tab ever spills over the pills or the controls (`videoFrameSize`).
    overflow: 'hidden',
  },
  posterScroll: {
    flex: 1,
    alignSelf: 'stretch',
  },
  posterScrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 8,
  },
  videoTermsLink: {
    fontSize: 12,
    fontWeight: '500',
    marginTop: 6,
  },
  videoChapterLabel: {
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
  // Applied only while Text Size raises chrome so 100% stays identical to main on narrow phones.
  addMarkBtnRaised: {
    paddingHorizontal: 16,
  },
  addMarkLabelRaised: {
    flexShrink: 1,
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
  stageBottomFloatingStack: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 12,
    alignItems: 'center',
    gap: 8,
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
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: '#000',
    shadowOpacity: 0.22,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 5,
  },
  smartSkipUndoLabel: {
    fontSize: 13,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
    flexShrink: 1,
  },
  smartSkipUndoBtn: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  smartSkipUndoBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  hudBox: {
    paddingHorizontal: 24,
    paddingVertical: 18,
    borderRadius: 14,
    maxWidth: '82%',
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  hudBoxText: {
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
    borderTopWidth: StyleSheet.hairlineWidth,
    zIndex: 10,
  },
  scrubberWrap: {
    position: 'relative',
    paddingHorizontal: 10,
  },
  scrubChapterPillWrap: {
    maxWidth: '100%',
    alignItems: 'center',
  },
  scrubChapterPill: {
    maxWidth: '100%',
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: '#000',
    shadowOpacity: 0.22,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 6,
  },
  scrubberTrackBox: {
    position: 'relative',
    justifyContent: 'center',
  },
  androidUnplayedTrack: {
    position: 'absolute',
    left: ANDROID_THUMB_TRAVEL_INSET,
    right: ANDROID_THUMB_TRAVEL_INSET,
    height: ANDROID_TRACK_HEIGHT,
    borderRadius: ANDROID_TRACK_HEIGHT / 2,
  },
  edgeSlider: {
    width: '100%',
    height: 28,
  },
  timeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    paddingHorizontal: 4,
    marginTop: -4,
  },
  timeText: {
    fontSize: 12.5,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
    flexShrink: 0,
  },
  scrubChapterText: {
    fontSize: 12.5,
    fontWeight: '600',
    textAlign: 'center',
  },
  centerStatusText: {
    fontSize: 11.5,
    fontWeight: '600',
    flexShrink: 1,
  },
  trimPulseBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    flexShrink: 1,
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
  // May shrink: the speed label gives way before Smart Speed leaves the screen.
  speedSmartCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 5,
    minWidth: 60,
    flexShrink: 1,
  },
  speedFractionBtn: {
    paddingHorizontal: 4,
    paddingVertical: 6,
    flexShrink: 1,
  },
  speedFractionText: {
    fontSize: 16.5,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  smartSpeedMiniBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // Wraps instead of pushing AirPlay off a narrow screen (a running timer, Zap).
  bottomUtilityRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-around',
    rowGap: 4,
    paddingTop: 6,
    paddingBottom: 4,
    paddingHorizontal: 14,
  },
  bottomUtilBtn: {
    minWidth: 44,
    minHeight: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sleepInlineLabel: {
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
    paddingHorizontal: SPEED_SHEET_PADDING,
    paddingTop: 14,
    paddingBottom: 20,
  },
  sheetTitle: { fontSize: 16, fontWeight: '700' },
  smartSpeedCard: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 8,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: 11,
    borderWidth: 1,
  },
  smartSpeedCardCol: {
    marginTop: 8,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: 11,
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
  // Wraps: at large text the examples move under the caption instead of past the edge.
  smartSpeedPreviewRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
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
    minHeight: 44,
    paddingVertical: 8,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

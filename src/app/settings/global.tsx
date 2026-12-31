import { subscribedShows } from '../../engine/library/hiddenShows';
import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  AppState,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../../components/ScaledText';
import { useContentAppFactor } from '../../theme/textSizeContext';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Slider from '@react-native-community/slider';
import { usePineStore } from '../../store/usePineStore';
import { getActiveStyleLabel, usePineTheme } from '../../theme/theme';
import {
  AutoDeletePlayedMode,
  AutoDownloadMode,
  DEFAULT_OPEN_SCREEN,
  EpisodesToKeepMode,
  GlobalSettings,
  RowDensity,
  SmartSkipMode,
} from '../../models/types';
import {
  ActionSheetItem,
  ActionSheetModal,
  confirmAction,
  GroupedSection,
  SettingsRow,
} from '../../components/DowncastUI';
import { APP_VERSION_LABEL } from '../../engine/utils/installedAppVersion';
import { notificationsSettingsGuidance } from '../../engine/utils/confirmationCopy';
import { SmartSpeedSheet } from '../../components/SmartSpeedSheet';
import { useSmartSpeedSwitch } from '../../components/useSmartSpeedSwitch';
import { SpeedPickerModal } from '../../components/SpeedPicker';
import { SMART_SPEED_DESCRIPTIONS } from '../../engine/playback/smartSpeedPreview';
import { formatSpeedLabel } from '../../engine/playback/speedSteps';
import { skipTrimValueLabel, stepperButtonLabels } from '../../engine/utils/uiLabels';
import {
  clampVolumeAdjustment,
  formatVolumeAdjustment,
  VOLUME_ADJUSTMENT_MAX,
  VOLUME_ADJUSTMENT_MIN,
} from '../../engine/playback/volumeAdjustment';
import {
  getNotificationPermissionGranted,
  requestBadgePermissionIfNeeded,
  requestNotificationPermissionIfNeeded,
} from '../../engine/refresh/backgroundTask';
import {
  formatUsdFromMicros,
  isPodcastExcludedFromNotes,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { useDetailMiniPlayerShown } from '../../components/DetailMiniPlayer';
import { settingsBottomPadding } from '../../components/layoutMath';
import { useReadableContentStyle } from '../../components/safeLayout';
import { UNPLAYED_PLAYLIST_ID } from '../../engine/navigation/launchRoute';
import {
  UNPLAYED_ORDER_OPTIONS,
  unplayedOrderLabel,
} from '../../engine/playlists/playlistSortOptions';

type SettingsPicker =
  | null
  | 'defaultOpenScreen'
  | 'refresh'
  | 'newAction'
  | 'keep'
  | 'autoDelete'
  | 'concurrent'
  | 'resumeBack'
  | 'markPlayed'
  | 'skipFwd'
  | 'skipBack'
  | 'localSort'
  | 'density'
  | 'badge'
  | 'region'
  | 'unplayedOrder';

const REFRESH_OPTIONS = [
  { mins: 0, label: 'Manual Only' },
  { mins: 15, label: 'Every 15 Minutes' },
  { mins: 30, label: 'Every 30 Minutes' },
  { mins: 60, label: 'Every Hour' },
  { mins: 120, label: 'Every 2 Hours' },
  { mins: 180, label: 'Every 3 Hours' },
  { mins: 360, label: 'Every 6 Hours' },
  { mins: 720, label: 'Every 12 Hours' },
  { mins: 1440, label: 'Daily' },
];

const NEW_ACTION_OPTIONS: Array<{
  val: Exclude<AutoDownloadMode, 'global'>;
  label: string;
}> = [
  { val: 'all_new', label: 'Download All New' },
  { val: 'latest_1', label: 'Download Latest 1' },
  { val: 'latest_3', label: 'Download Latest 3' },
  { val: 'latest_5', label: 'Download Latest 5' },
  { val: 'off', label: 'Do Nothing (Manual)' },
];

const KEEP_OPTIONS: Array<{
  val: Exclude<EpisodesToKeepMode, 'global'>;
  label: string;
}> = [
  { val: 'all_unplayed', label: 'All Unplayed' },
  { val: 'all', label: 'All Episodes' },
  { val: '1', label: 'Keep 1 Episode' },
  { val: '2', label: 'Keep 2 Episodes' },
  { val: '3', label: 'Keep 3 Episodes' },
  { val: '5', label: 'Keep 5 Episodes' },
  { val: '10', label: 'Keep 10 Episodes' },
  { val: '20', label: 'Keep 20 Episodes' },
];

const AUTO_DEL_OPTIONS: Array<{
  val: Exclude<AutoDeletePlayedMode, 'global'>;
  label: string;
}> = [
  { val: 'never', label: 'Never' },
  { val: 'immediately', label: 'Immediately' },
  { val: 'after_24h', label: 'After 24 Hours' },
  { val: 'after_7d', label: 'After 7 Days' },
  { val: 'after_30d', label: 'After 30 Days' },
];

const REGION_OPTIONS = [
  { code: 'us', label: 'United States' },
  { code: 'ca', label: 'Canada' },
  { code: 'gb', label: 'United Kingdom' },
  { code: 'au', label: 'Australia' },
  { code: 'de', label: 'Germany' },
  { code: 'fr', label: 'France' },
  { code: 'jp', label: 'Japan' },
];

const SKIP_TRIM_STEP_SECONDS = 15;
const SKIP_TRIM_MAX_SECONDS = 600;
/** The Volume Adjustment slider's bound labels ("-3", "0") at 100%. */
const VOLUME_BOUND_WIDTH = 24;

function StepperControl({
  settingName,
  valueLabel,
  onDecrement,
  onIncrement,
  theme,
}: {
  settingName: string;
  valueLabel: string;
  onDecrement: () => void;
  onIncrement: () => void;
  theme: ReturnType<typeof usePineTheme>;
}) {
  const labels = stepperButtonLabels(settingName);
  return (
    <View
      style={[
        styles.stepperBox,
        {
          backgroundColor: theme.isDark ? '#252C28' : '#EEEEF0',
        },
      ]}
    >
      <TouchableOpacity
        onPress={onDecrement}
        style={styles.stepperBtn}
        hitSlop={6}
        accessibilityRole="button"
        accessibilityLabel={labels.decrease}
        accessibilityValue={{ text: valueLabel }}
      >
        <Text chrome style={[styles.stepperSymbol, { color: theme.colors.text }]}>−</Text>
      </TouchableOpacity>
      <View style={[styles.stepperSep, { backgroundColor: theme.colors.separator }]} />
      <TouchableOpacity
        onPress={onIncrement}
        style={styles.stepperBtn}
        hitSlop={6}
        accessibilityRole="button"
        accessibilityLabel={labels.increase}
        accessibilityValue={{ text: valueLabel }}
      >
        <Text chrome style={[styles.stepperSymbol, { color: theme.colors.text }]}>+</Text>
      </TouchableOpacity>
    </View>
  );
}

/**
 * Exact unified Downcast `Settings` Screen (Screenshots 2, 7, 10, 11):
 *  - AUTOMATIC FEED REFRESHING
 *  - NEW EPISODES ACTION
 *  - EPISODES TO KEEP
 *  - AUTOMATIC DOWNLOADING
 *  - PLAYER
 *  - VOLUME ADJUSTMENT
 *  - LOCAL EPISODES SORT
 *  - MISCELLANEOUS
 */
export default function GlobalSettingsScreen() {
  const settings = usePineStore((s) => s.settings);
  const smartSpeedSavedSeconds = usePineStore(
    (s) =>
      (s as { smartSpeedSavedSeconds?: number }).smartSpeedSavedSeconds ??
      s.settings.smartSpeedSavedSeconds
  );
  const allPodcasts = usePineStore((s) => s.podcasts);
  const podcasts = useMemo(() => subscribedShows(allPodcasts), [allPodcasts]);
  const playlists = usePineStore((s) => s.playlists);
  const updateGlobalSettings = usePineStore((s) => s.updateGlobalSettings);
  const updatePlaylist = usePineStore((s) => s.updatePlaylist);
  const previewRetentionCleanup = usePineStore((s) => s.previewRetentionCleanup);
  const notesWallet = usePineNotesStore((s) => s.wallet);
  const notesExcludedFeedUrls = usePineNotesStore(
    (s) => s.preferences.excludedFeedUrls
  );
  const archiveEnabled = usePineNotesStore(
    (s) => s.archivePreferences?.enabled ?? false
  );
  const theme = usePineTheme(settings.theme);
  const readableContent = useReadableContentStyle();
  const insets = useSafeAreaInsets();
  const miniPlayerShown = useDetailMiniPlayerShown();
  const paddingBottom = settingsBottomPadding(insets.bottom, miniPlayerShown);

  const notesExcludedCount = useMemo(
    () =>
      podcasts
        .filter((p) => !p.isImportedMedia && Boolean(p.feedUrl?.trim()))
        .reduce(
          (count, pod) =>
            count +
            (isPodcastExcludedFromNotes(pod.feedUrl, notesExcludedFeedUrls) ? 1 : 0),
          0
        ),
    [podcasts, notesExcludedFeedUrls]
  );

  const [picker, setPicker] = useState<SettingsPicker>(null);
  const [speedPickerVisible, setSpeedPickerVisible] = useState(false);
  const [smartSpeedSheetVisible, setSmartSpeedSheetVisible] = useState(false);
  const smartSpeed = useSmartSpeedSwitch();
  const [notificationsAllowed, setNotificationsAllowed] = useState<boolean | null>(null);
  const [volumeDraft, setVolumeDraft] = useState<number | null>(null);

  const sortedPlaylists = useMemo(
    () => [...playlists].sort((a, b) => a.displayOrder - b.displayOrder),
    [playlists]
  );

  // Unplayed's default order lives on the playlist itself, so its sort sheet shows it too.
  const unplayedPlaylist = playlists.find((pl) => pl.id === UNPLAYED_PLAYLIST_ID);

  const defaultOpenScreen = settings.defaultOpenScreen ?? DEFAULT_OPEN_SCREEN;
  const effectiveSelectedPlaylistId = useMemo(() => {
    if (defaultOpenScreen.type !== 'playlist') return null;
    return sortedPlaylists.some((pl) => pl.id === defaultOpenScreen.playlistId)
      ? defaultOpenScreen.playlistId
      : 'pl_unplayed';
  }, [defaultOpenScreen, sortedPlaylists]);

  const defaultOpenScreenLabel = useMemo(() => {
    if (defaultOpenScreen.type === 'podcasts') return 'Podcasts';
    const matched = sortedPlaylists.find((pl) => pl.id === defaultOpenScreen.playlistId);
    if (matched) return matched.name;
    const fallbackUnplayed = sortedPlaylists.find((pl) => pl.id === 'pl_unplayed');
    return fallbackUnplayed?.name ?? 'Unplayed';
  }, [defaultOpenScreen, sortedPlaylists]);

  const alertEnabledShowCount = useMemo(
    () => podcasts.filter((p) => !p.isImportedMedia && p.settings.notificationsEnabled).length,
    [podcasts]
  );

  useEffect(() => {
    let active = true;
    let reqId = 0;
    const syncPermission = () => {
      const myReq = ++reqId;
      getNotificationPermissionGranted()
        .then((granted) => {
          if (active && myReq === reqId) setNotificationsAllowed(granted);
        })
        .catch(() => {});
    };
    syncPermission();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') syncPermission();
    });
    return () => {
      active = false;
      sub.remove();
    };
  }, []);

  const promptOpenNotificationSettings = (purpose: 'alerts' | 'badge') => {
    const guidance = notificationsSettingsGuidance(Platform.OS, purpose);
    confirmAction(guidance, () => {
      Linking.openSettings().catch(() => {
        Alert.alert(guidance.title, guidance.message);
      });
    });
  };
  // Older saves may hold +1..+3, which play exactly like 0.
  const displayedVolume = clampVolumeAdjustment(volumeDraft ?? settings.volumeAdjustment);
  // The slider's bound labels keep main's fixed column, grown by Text Size's part only.
  const volumeBoundWidth = Math.round(VOLUME_BOUND_WIDTH * useContentAppFactor());

  /** A retention value deletes downloads as soon as it is saved, so say how many first. */
  const saveRetentionSetting = (
    patch: Pick<Partial<GlobalSettings>, 'episodesToKeepDefault' | 'autoDeletePlayedDefault'>
  ) => {
    const save = () => {
      updateGlobalSettings(patch).catch(() => {});
    };
    const count = previewRetentionCleanup({ globalPatch: patch }).length;
    if (count === 0) {
      save();
      return;
    }
    Alert.alert(
      `Delete ${count} download${count === 1 ? '' : 's'} now?`,
      'This setting removes these downloaded episodes from this device right away. Played state and subscriptions are kept.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: save },
      ]
    );
  };

  const formatSavedShort = (sec: number) => {
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s}s`;
    const mins = Math.floor(s / 60);
    if (mins < 60) return `${mins}m ${s % 60}s`;
    return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  };

  const refreshLabel =
    REFRESH_OPTIONS.find((o) => o.mins === settings.autoRefreshIntervalMinutes)?.label ??
    `Every ${settings.autoRefreshIntervalMinutes}m`;

  const newActionLabel =
    NEW_ACTION_OPTIONS.find((o) => o.val === settings.autoDownloadDefault)?.label ??
    'Download Latest 1';

  const keepLabel =
    KEEP_OPTIONS.find((o) => o.val === settings.episodesToKeepDefault)?.label ??
    'All Unplayed';

  const autoDelLabel =
    AUTO_DEL_OPTIONS.find((o) => o.val === settings.autoDeletePlayedDefault)?.label ??
    'After 24 Hours';

  const regionLabel =
    REGION_OPTIONS.find((r) => r.code === settings.discoveryRegion)?.label ??
    'United States';

  const activeSmartSpeed =
    SMART_SPEED_DESCRIPTIONS[settings.smartSpeedLevel ?? 'gentle'];
  const smartSpeedLevelLabel = activeSmartSpeed.label;
  const smartSpeedLevelSubtitle = activeSmartSpeed.summary;

  const clampSkipTrim = (seconds: number) =>
    Math.max(0, Math.min(SKIP_TRIM_MAX_SECONDS, seconds));

  const adjustIntro = (delta: number) => {
    const next = clampSkipTrim(settings.defaultSkipIntroSeconds + delta);
    updateGlobalSettings({ defaultSkipIntroSeconds: next }).catch(() => {});
  };

  const adjustOutro = (delta: number) => {
    const next = clampSkipTrim(settings.defaultSkipOutroSeconds + delta);
    updateGlobalSettings({ defaultSkipOutroSeconds: next }).catch(() => {});
  };

  const skipIntroValue = skipTrimValueLabel(settings.defaultSkipIntroSeconds);
  const skipOutroValue = skipTrimValueLabel(settings.defaultSkipOutroSeconds);

  const getPicker = (): { title: string; items: ActionSheetItem[] } => {
    switch (picker) {
      case 'defaultOpenScreen':
        return {
          title: 'Default Open Screen',
          items: [
            {
              label: 'Podcasts',
              selected: defaultOpenScreen.type === 'podcasts',
              onPress: () =>
                updateGlobalSettings({ defaultOpenScreen: { type: 'podcasts' } }),
            },
            ...sortedPlaylists.map((pl) => ({
              label: pl.name,
              selected: effectiveSelectedPlaylistId === pl.id,
              onPress: () =>
                updateGlobalSettings({
                  defaultOpenScreen: { type: 'playlist', playlistId: pl.id },
                }),
            })),
          ],
        };
      case 'refresh':
        return {
          title: 'Scheduled Feed Refresh',
          items: REFRESH_OPTIONS.map((o) => ({
            label: o.label,
            selected: settings.autoRefreshIntervalMinutes === o.mins,
            onPress: () => updateGlobalSettings({ autoRefreshIntervalMinutes: o.mins }),
          })),
        };
      case 'newAction':
        return {
          title: 'New Episodes Action',
          items: NEW_ACTION_OPTIONS.map((o) => ({
            label: o.label,
            selected: settings.autoDownloadDefault === o.val,
            onPress: () => updateGlobalSettings({ autoDownloadDefault: o.val }),
          })),
        };
      case 'keep':
        return {
          title: 'Episodes to Keep',
          items: KEEP_OPTIONS.map((o) => ({
            label: o.label,
            selected: settings.episodesToKeepDefault === o.val,
            onPress: () => saveRetentionSetting({ episodesToKeepDefault: o.val }),
          })),
        };
      case 'autoDelete':
        return {
          title: 'Auto-Delete Played Episodes',
          items: AUTO_DEL_OPTIONS.map((o) => ({
            label: o.label,
            selected: settings.autoDeletePlayedDefault === o.val,
            onPress: () => saveRetentionSetting({ autoDeletePlayedDefault: o.val }),
          })),
        };
      case 'concurrent':
        return {
          title: 'Concurrent Downloads',
          items: [1, 2, 3].map((n) => ({
            label: `${n} simultaneous`,
            selected: settings.concurrentDownloads === n,
            onPress: () => updateGlobalSettings({ concurrentDownloads: n }),
          })),
        };
      case 'resumeBack':
        return {
          title: 'Resume-Back on Unpause',
          items: [0, 2, 3, 5, 10].map((s) => ({
            label: s === 0 ? 'Off' : `Rewind ${s} seconds`,
            selected: settings.resumeBackSeconds === s,
            onPress: () => updateGlobalSettings({ resumeBackSeconds: s }),
          })),
        };
      case 'markPlayed':
        return {
          title: 'Mark Episode Played Threshold',
          items: [85, 90, 95, 98, 100].map((pct) => ({
            label: pct === 100 ? 'At exact end (100%)' : `At ${pct}% completed`,
            selected: settings.markPlayedThresholdPercent === pct,
            onPress: () => updateGlobalSettings({ markPlayedThresholdPercent: pct }),
          })),
        };
      case 'skipFwd':
        return {
          title: 'Media-Skip Forward Interval',
          items: [10, 15, 30, 45, 60, 90].map((s) => ({
            label: `${s} seconds`,
            selected: settings.skipForwardSeconds === s,
            onPress: () => updateGlobalSettings({ skipForwardSeconds: s }),
          })),
        };
      case 'skipBack':
        return {
          title: 'Media-Skip Backward Interval',
          items: [5, 10, 15, 20, 30, 45, 60].map((s) => ({
            label: `${s} seconds`,
            selected: settings.skipBackwardSeconds === s,
            onPress: () => updateGlobalSettings({ skipBackwardSeconds: s }),
          })),
        };
      case 'localSort':
        return {
          title: 'Local Episodes Sort',
          items: [
            {
              label: 'Sort by Date Ascending',
              selected: settings.localEpisodesSort === 'date_asc',
              onPress: () => updateGlobalSettings({ localEpisodesSort: 'date_asc' }),
            },
            {
              label: 'Sort by Date Descending',
              selected: settings.localEpisodesSort === 'date_desc',
              onPress: () => updateGlobalSettings({ localEpisodesSort: 'date_desc' }),
            },
          ],
        };
      case 'density':
        return {
          title: 'List Density',
          items: (
            [
              { val: 'compact', label: 'Compact' },
              { val: 'comfortable', label: 'Comfortable' },
            ] as Array<{ val: RowDensity; label: string }>
          ).map((o) => ({
            label: o.label,
            selected: settings.rowDensity === o.val,
            onPress: () => updateGlobalSettings({ rowDensity: o.val }),
          })),
        };
      case 'badge':
        return {
          title: 'Icon Badge',
          items: [
            {
              label: 'None (Default)',
              selected: !settings.showTabBadges,
              onPress: () => updateGlobalSettings({ showTabBadges: false }),
            },
            {
              label: 'Unplayed Count',
              selected: settings.showTabBadges,
              onPress: async () => {
                const granted = await requestBadgePermissionIfNeeded();
                if (!granted) {
                  promptOpenNotificationSettings('badge');
                  return;
                }
                setNotificationsAllowed(true);
                await updateGlobalSettings({ showTabBadges: true });
              },
            },
          ],
        };
      case 'region':
        return {
          title: 'Podcast Discovery Region',
          items: REGION_OPTIONS.map((r) => ({
            label: r.label,
            selected: settings.discoveryRegion === r.code,
            onPress: () => updateGlobalSettings({ discoveryRegion: r.code }),
          })),
        };
      case 'unplayedOrder':
        return {
          title: 'Unplayed Order',
          items: UNPLAYED_ORDER_OPTIONS.map((o) => ({
            label: o.label,
            selected: unplayedPlaylist?.sortOrder === o.sortOrder,
            onPress: () => {
              updatePlaylist(UNPLAYED_PLAYLIST_ID, { sortOrder: o.sortOrder }).catch(() => {});
            },
          })),
        };
      default:
        return { title: '', items: [] };
    }
  };

  const p = getPicker();

  const notesRowValue =
    notesExcludedCount > 0
      ? `${notesExcludedCount} excluded`
      : notesWallet.balanceMicros > 0
        ? formatUsdFromMicros(notesWallet.balanceMicros)
        : 'Configure';

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom }, readableContent]}
    >
      {/* NOTES & TRANSCRIPTS */}
      <GroupedSection title="Notes & Transcripts" theme={theme}>
        <SettingsRow
          icon="document-text-outline"
          title="Notes & Transcripts"
          subtitle="Credits, auto-transcription & excluded podcasts"
          value={notesRowValue}
          onPress={() => router.push('/settings/notes')}
          theme={theme}
        />
        <SettingsRow
          icon="wallet-outline"
          title="Credits & Spending"
          subtitle="Balance, monthly note costs & top-ups"
          value={formatUsdFromMicros(notesWallet.balanceMicros)}
          onPress={() => router.push('/credits')}
          theme={theme}
        />
        <SettingsRow
          icon="archive-outline"
          title="Archive"
          subtitle="A private copy of episodes you download"
          value={archiveEnabled ? 'On' : 'Off'}
          onPress={() => router.push('/settings/archive')}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* STARTUP */}
      <GroupedSection title="Startup" theme={theme}>
        <SettingsRow
          title="Default Open Screen"
          subtitle="Opens to Now Playing automatically whenever you're in the middle of an episode"
          value={defaultOpenScreenLabel}
          onPress={() => setPicker('defaultOpenScreen')}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* AUTOMATIC FEED REFRESHING (Screenshot 11) */}
      <GroupedSection
        title="Automatic Feed Refreshing"
        footer="New episodes arrive on their own in the background, with little battery or data use."
        theme={theme}
      >
        <SettingsRow
          title="Wi-Fi Only"
          switchValue={settings.wifiOnlyRefresh}
          onSwitchChange={(v) => updateGlobalSettings({ wifiOnlyRefresh: v })}
          theme={theme}
        />
        <SettingsRow
          title={`Scheduled: ${refreshLabel}`}
          onPress={() => setPicker('refresh')}
          theme={theme}
        />
        <SettingsRow
          title="Smart Refresh Timing"
          subtitle="Checks inactive shows once a day to save battery"
          switchValue={settings.adaptiveRefreshEnabled}
          onSwitchChange={(v) => updateGlobalSettings({ adaptiveRefreshEnabled: v })}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* NEW EPISODES ACTION (Screenshot 11) */}
      <GroupedSection
        title="New Episodes Action"
        footer="When enabled, episodes can be played via Internet stream while they are in the download queue."
        theme={theme}
      >
        <SettingsRow
          title={newActionLabel}
          onPress={() => setPicker('newAction')}
          theme={theme}
        />
        <SettingsRow
          title="Playable Downloads"
          switchValue={settings.playableDownloads}
          onSwitchChange={(v) => updateGlobalSettings({ playableDownloads: v })}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* EPISODES TO KEEP (Screenshot 11) */}
      <GroupedSection title="Episodes to Keep" theme={theme}>
        <SettingsRow
          title={keepLabel}
          onPress={() => setPicker('keep')}
          theme={theme}
        />
        <SettingsRow
          title="Auto-Delete Played"
          value={autoDelLabel}
          onPress={() => setPicker('autoDelete')}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* AUTOMATIC DOWNLOADING (Screenshots 7 & 11) */}
      <GroupedSection
        title="Automatic Downloading"
        footer={
          settings.wifiOnlyDownloads
            ? 'New episodes auto-download on Wi-Fi (including VPN/Private Relay) and stay ready to stream on cellular. Tapping any episode plays immediately while caching quietly in the background.'
            : 'New episodes download immediately on both Wi-Fi and cellular networks. Tapping any undownloaded episode streams immediately while caching in the background.'
        }
        theme={theme}
      >
        <SettingsRow
          title="Wi-Fi Only"
          subtitle={
            settings.wifiOnlyDownloads
              ? 'Only download on Wi-Fi'
              : 'Download on Wi-Fi & Cellular'
          }
          switchValue={settings.wifiOnlyDownloads}
          onSwitchChange={(v) => updateGlobalSettings({ wifiOnlyDownloads: v })}
          theme={theme}
        />
        <SettingsRow
          title="Concurrent Downloads"
          value={String(settings.concurrentDownloads)}
          onPress={() => setPicker('concurrent')}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* PLAYER (Screenshots 7 & 10) */}
      <GroupedSection
        title="Player"
        footer="When enabled, media skip will be available from the lock screen, Control Center, and external devices."
        theme={theme}
      >
        <SettingsRow
          title="Stream On Wi-Fi Only"
          switchValue={settings.wifiOnlyStreaming}
          onSwitchChange={(v) => updateGlobalSettings({ wifiOnlyStreaming: v })}
          theme={theme}
        />
        <SettingsRow
          title="Continuous Play"
          switchValue={settings.continuousPlayback}
          onSwitchChange={(v) => updateGlobalSettings({ continuousPlayback: v })}
          theme={theme}
        />
        <SettingsRow
          title="Loop Lists"
          switchValue={settings.loopLists}
          onSwitchChange={(v) => updateGlobalSettings({ loopLists: v })}
          theme={theme}
        />
        <SettingsRow
          title="Priority Play"
          switchValue={settings.priorityPlay}
          onSwitchChange={(v) => updateGlobalSettings({ priorityPlay: v })}
          theme={theme}
        />
        {unplayedPlaylist ? (
          <SettingsRow
            title="Unplayed Order"
            value={unplayedOrderLabel(unplayedPlaylist.sortOrder)}
            onPress={() => setPicker('unplayedOrder')}
            theme={theme}
          />
        ) : null}
        <SettingsRow
          title="Playback Speed"
          value={formatSpeedLabel(settings.defaultPlaybackSpeed)}
          onPress={() => setSpeedPickerVisible(true)}
          theme={theme}
        />
        <SettingsRow
          title="Voice Boost & Leveling"
          subtitle="Levels loud voices down and quiet voices up automatically"
          switchValue={settings.voiceBoost}
          onSwitchChange={(v) => updateGlobalSettings({ voiceBoost: v })}
          theme={theme}
        />
        <SettingsRow
          title="Trim Silence (Smart Speed)"
          subtitle={
            smartSpeedSavedSeconds >= 5
              ? `Shortens dead air dynamically • Saved ${formatSavedShort(smartSpeedSavedSeconds)}`
              : 'Shortens silent pauses while keeping natural speech pacing'
          }
          switchValue={smartSpeed.value}
          onSwitchChange={(v) => {
            smartSpeed.onChange(v).catch(() => {});
          }}
          theme={theme}
        />
        <SettingsRow
          title="Smart Speed Strength"
          subtitle={smartSpeedLevelSubtitle}
          value={smartSpeedLevelLabel}
          onPress={() => setSmartSpeedSheetVisible(true)}
          theme={theme}
        />
        <View
          style={[
            styles.smartSkipRow,
            {
              backgroundColor: theme.colors.surface,
              borderBottomColor: theme.colors.separator,
            },
          ]}
        >
          <View style={styles.smartSkipHeader}>
            <Text style={[styles.smartSkipTitle, { color: theme.colors.text }]}>
              Smart Skip (Ads)
            </Text>
            <Text style={[styles.smartSkipSub, { color: theme.colors.textSecondary }]}>
              {(settings.smartSkipMode ?? 'auto') === 'auto'
                ? 'Auto Smart Skip — automatically jumps past detected ads'
                : settings.smartSkipMode === 'manual'
                  ? 'Manual Smart Skip — shows a Skip Ad button on the player'
                  : 'Off — plays sponsor reads normally'}
            </Text>
          </View>
          <View
            style={[
              styles.smartSkipSegWrap,
              {
                backgroundColor: theme.colors.groupedBackground,
                borderColor: theme.colors.border,
              },
            ]}
          >
            {(
              [
                { id: 'auto', label: 'Auto' },
                { id: 'manual', label: 'Manual' },
                { id: 'off', label: 'Off' },
              ] as Array<{ id: SmartSkipMode; label: string }>
            ).map((opt) => {
              const active = (settings.smartSkipMode ?? 'auto') === opt.id;
              return (
                <TouchableOpacity
                  key={opt.id}
                  onPress={() =>
                    updateGlobalSettings({
                      smartSkipMode: opt.id,
                      smartSkip: opt.id !== 'off',
                    }).catch(() => {})
                  }
                  style={[
                    styles.smartSkipSegBtn,
                    active && { backgroundColor: theme.colors.accent },
                  ]}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={`Smart Skip ${opt.label}`}
                >
                  <Text
                    chrome
                    style={[
                      styles.smartSkipSegText,
                      {
                        color: active
                          ? theme.colors.accentText
                          : theme.colors.textSecondary,
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
        <SettingsRow
          title="Resume-Back on Unpause"
          value={
            settings.resumeBackSeconds > 0 ? `${settings.resumeBackSeconds}s` : 'Off'
          }
          onPress={() => setPicker('resumeBack')}
          theme={theme}
        />
        <SettingsRow
          title="Mark Played Threshold"
          value={`${settings.markPlayedThresholdPercent}%`}
          onPress={() => setPicker('markPlayed')}
          theme={theme}
        />
        <SettingsRow
          title="Skip Intro"
          value={skipIntroValue}
          showChevron={false}
          rightElement={
            <StepperControl
              settingName="Skip Intro"
              valueLabel={skipIntroValue}
              onDecrement={() => adjustIntro(-SKIP_TRIM_STEP_SECONDS)}
              onIncrement={() => adjustIntro(SKIP_TRIM_STEP_SECONDS)}
              theme={theme}
            />
          }
          theme={theme}
        />
        <SettingsRow
          title="Skip Outro"
          value={skipOutroValue}
          showChevron={false}
          rightElement={
            <StepperControl
              settingName="Skip Outro"
              valueLabel={skipOutroValue}
              onDecrement={() => adjustOutro(-SKIP_TRIM_STEP_SECONDS)}
              onIncrement={() => adjustOutro(SKIP_TRIM_STEP_SECONDS)}
              theme={theme}
            />
          }
          theme={theme}
        />
        <SettingsRow
          title="Force Landscape Video"
          switchValue={settings.forceLandscapeVideo}
          onSwitchChange={(v) => updateGlobalSettings({ forceLandscapeVideo: v })}
          theme={theme}
        />
        <SettingsRow
          title="Lock Screen Artwork"
          switchValue={settings.lockScreenArtwork}
          onSwitchChange={(v) => updateGlobalSettings({ lockScreenArtwork: v })}
          theme={theme}
        />
        <SettingsRow
          title="Show Actions Button"
          subtitle="Adds an episode menu button to the top of the player"
          switchValue={settings.showActionsButton}
          onSwitchChange={(v) => updateGlobalSettings({ showActionsButton: v })}
          theme={theme}
        />
        <SettingsRow
          title="Skip Buttons on Player"
          subtitle="Replaces the 30s quick skip buttons with previous/next chapter and episode skip buttons"
          switchValue={settings.showSkipButtonsOnPlayer}
          onSwitchChange={(v) => updateGlobalSettings({ showSkipButtonsOnPlayer: v })}
          theme={theme}
        />
        <SettingsRow
          title="Gestures"
          subtitle="Tap left/right of player to seek (keep tapping to escalate 10s → 30s → 1m+), double-tap center to play/pause"
          switchValue={settings.gesturesEnabled}
          onSwitchChange={(v) => updateGlobalSettings({ gesturesEnabled: v })}
          theme={theme}
        />
        <SettingsRow
          title="Single-Finger Swipe Skip"
          subtitle={
            settings.gesturesEnabled
              ? 'Use 1-finger swipe instead of 2-finger swipe in Player (requires Gestures)'
              : 'Requires Gestures above to be enabled'
          }
          switchValue={settings.singleFingerSwipeSkip}
          onSwitchChange={(v) => updateGlobalSettings({ singleFingerSwipeSkip: v })}
          theme={theme}
        />
        <SettingsRow
          title="Media-Skip Forward Interval"
          value={`${settings.skipForwardSeconds}s`}
          onPress={() => setPicker('skipFwd')}
          theme={theme}
        />
        <SettingsRow
          title="Media-Skip Backward Interval"
          value={`${settings.skipBackwardSeconds}s`}
          onPress={() => setPicker('skipBack')}
          theme={theme}
        />
        <SettingsRow
          title="Remote Media Skip"
          switchValue={settings.remoteMediaSkip}
          onSwitchChange={(v) => updateGlobalSettings({ remoteMediaSkip: v })}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* VOLUME ADJUSTMENT (Screenshots 2 & 10) */}
      <GroupedSection title="Volume Adjustment" theme={theme}>
        <View style={styles.volumeWrap}>
          <View style={styles.volumeRow}>
            <Text style={[styles.volumeBound, { width: volumeBoundWidth, color: theme.colors.textSecondary }]}>
              {VOLUME_ADJUSTMENT_MIN}
            </Text>
            <Slider
              style={{ flex: 1, marginHorizontal: 8 }}
              minimumValue={VOLUME_ADJUSTMENT_MIN}
              maximumValue={VOLUME_ADJUSTMENT_MAX}
              step={1}
              value={displayedVolume}
              minimumTrackTintColor={theme.colors.accent}
              maximumTrackTintColor={theme.colors.scrubberTrack}
              accessibilityLabel="Volume Adjustment"
              onValueChange={(val) => setVolumeDraft(clampVolumeAdjustment(val))}
              onSlidingComplete={(val) => {
                setVolumeDraft(null);
                updateGlobalSettings({ volumeAdjustment: clampVolumeAdjustment(val) }).catch(
                  () => {}
                );
              }}
            />
            <Text style={[styles.volumeBound, { width: volumeBoundWidth, color: theme.colors.textSecondary }]}>
              {VOLUME_ADJUSTMENT_MAX}
            </Text>
          </View>
          <Text style={[styles.volumeValue, { color: theme.colors.text }]}>
            Current Value: {formatVolumeAdjustment(displayedVolume)}
          </Text>
        </View>
      </GroupedSection>

      {/* LOCAL EPISODES SORT (Screenshots 2 & 10) */}
      <GroupedSection title="Local Episodes Sort" theme={theme}>
        <SettingsRow
          title={
            settings.localEpisodesSort === 'date_asc'
              ? 'Sort by Date Ascending'
              : 'Sort by Date Descending'
          }
          onPress={() => setPicker('localSort')}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* MISCELLANEOUS (Screenshots 2 & 10) */}
      <GroupedSection title="Miscellaneous" theme={theme}>
        <SettingsRow
          title="Appearance & Style"
          value={getActiveStyleLabel(settings.theme, settings.accentTint)}
          onPress={() => router.push('/settings/appearance')}
          theme={theme}
        />
        <SettingsRow
          title="List Density"
          value={settings.rowDensity === 'compact' ? 'Compact' : 'Comfortable'}
          onPress={() => setPicker('density')}
          theme={theme}
        />
        <SettingsRow
          title="Show Episode Descriptions"
          switchValue={settings.showEpisodeDescriptions}
          onSwitchChange={(v) => updateGlobalSettings({ showEpisodeDescriptions: v })}
          theme={theme}
        />
        <SettingsRow
          title="Show Remaining Time"
          subtitle="Display time left instead of total episode duration"
          switchValue={settings.showRemainingTime}
          onSwitchChange={(v) => updateGlobalSettings({ showRemainingTime: v })}
          theme={theme}
        />
        <SettingsRow
          title="Local Notifications"
          subtitle="Off by default. Turn on alerts per show in Podcast Settings."
          value={
            alertEnabledShowCount > 0
              ? notificationsAllowed === false
                ? 'Blocked in OS'
                : `On (${alertEnabledShowCount})`
              : 'Off'
          }
          onPress={async () => {
            const ok = await requestNotificationPermissionIfNeeded();
            setNotificationsAllowed(ok);
            if (ok) {
              Alert.alert(
                'Notifications Ready',
                alertEnabledShowCount > 0
                  ? `New episode alerts are on for ${alertEnabledShowCount} ${alertEnabledShowCount === 1 ? 'show' : 'shows'}. Change per show in Podcast Settings.`
                  : 'Spruce stays quiet by default. To get alerts for a show, open that podcast, tap Settings, then turn on New Episode Alerts.'
              );
            } else {
              promptOpenNotificationSettings('alerts');
            }
          }}
          theme={theme}
        />
        <SettingsRow
          title="Icon Badge"
          subtitle="Off by default. Shows unplayed count on the app icon and active downloads on tabs."
          value={settings.showTabBadges ? 'Unplayed' : 'None'}
          onPress={() => setPicker('badge')}
          theme={theme}
        />
        <SettingsRow
          title="Podcast Discovery Region"
          value={regionLabel}
          onPress={() => setPicker('region')}
          theme={theme}
        />
        <SettingsRow
          title="Haptic Feedback"
          switchValue={settings.hapticFeedback}
          onSwitchChange={(v) => updateGlobalSettings({ hapticFeedback: v })}
          isLast
          theme={theme}
        />
      </GroupedSection>

      <GroupedSection
        title="Search"
        footer="Super Search finds related shows and episodes when you're online. Only the words you type are sent to spruceapp.fm. Your library never leaves your phone."
        theme={theme}
      >
        <SettingsRow
          title="Super Search"
          switchValue={settings.superSearch}
          onSwitchChange={(v) => updateGlobalSettings({ superSearch: v })}
          isLast
          theme={theme}
        />
      </GroupedSection>

      <ActionSheetModal
        visible={picker !== null}
        title={p.title}
        items={p.items}
        onClose={() => setPicker(null)}
        theme={theme}
      />

      <SpeedPickerModal
        visible={speedPickerVisible}
        title="Playback Speed"
        speed={settings.defaultPlaybackSpeed}
        media="audio"
        theme={theme}
        onChangeSpeed={(rate) => {
          updateGlobalSettings({ defaultPlaybackSpeed: rate }).catch(() => {});
        }}
        onClose={() => setSpeedPickerVisible(false)}
      />

      <SmartSpeedSheet
        visible={smartSpeedSheetVisible}
        selectedLevel={settings.smartSpeedLevel ?? 'gentle'}
        onSelect={(level) => {
          updateGlobalSettings({ smartSpeedLevel: level }).catch(() => {});
        }}
        onClose={() => setSmartSpeedSheetVisible(false)}
        theme={theme}
      />

      <Text
        selectable
        accessibilityLabel={`Spruce version ${APP_VERSION_LABEL}`}
        style={[styles.versionText, { color: theme.colors.textTertiary }]}
      >
        Spruce {APP_VERSION_LABEL}
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  versionText: {
    fontSize: 13,
    fontVariant: ['tabular-nums'],
    textAlign: 'center',
    marginTop: 24,
  },
  stepperBox: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 8,
    overflow: 'hidden',
    minHeight: 30,
  },
  stepperBtn: {
    width: 42,
    minHeight: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepperSep: {
    width: StyleSheet.hairlineWidth,
    height: 18,
  },
  stepperSymbol: {
    fontSize: 19,
    fontWeight: '400',
    lineHeight: 22,
  },
  volumeWrap: {
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  volumeRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  volumeBound: {
    fontSize: 15,
    fontVariant: ['tabular-nums'],
    textAlign: 'center',
  },
  volumeValue: {
    textAlign: 'center',
    fontSize: 16,
    fontWeight: '600',
    marginTop: 4,
  },
  smartSkipRow: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  smartSkipHeader: {
    marginBottom: 10,
  },
  smartSkipTitle: {
    fontSize: 16,
    fontWeight: '400',
  },
  smartSkipSub: {
    fontSize: 12.5,
    marginTop: 2,
    lineHeight: 17,
  },
  smartSkipSegWrap: {
    flexDirection: 'row',
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 3,
    gap: 4,
  },
  smartSkipSegBtn: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  smartSkipSegText: {
    fontSize: 13,
    fontWeight: '600',
  },
});

import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import Slider from '@react-native-community/slider';
import { Ionicons } from '@expo/vector-icons';
import { usePineStore } from '../../store/usePineStore';
import { getActiveStyleLabel, usePineTheme } from '../../theme/theme';
import {
  AutoDeletePlayedMode,
  AutoDownloadMode,
  EpisodesToKeepMode,
  RowDensity,
  SmartSkipMode,
  SmartSpeedLevel,
} from '../../models/types';
import {
  ActionSheetItem,
  ActionSheetModal,
  GroupedSection,
  SettingsRow,
} from '../../components/DowncastUI';
import { formatSpeed } from '../../engine/utils/formatters';
import { requestNotificationPermissionIfNeeded } from '../../engine/refresh/backgroundTask';
import { testPodcastIndexCredentials } from '../../engine/discovery/podcastIndexClient';
import {
  formatUsdFromMicros,
  usePineNotesStore,
} from '../../engine/notes/notesService';

type SettingsPicker =
  | null
  | 'refresh'
  | 'newAction'
  | 'keep'
  | 'autoDelete'
  | 'concurrent'
  | 'speed'
  | 'smartSpeedLevel'
  | 'resumeBack'
  | 'markPlayed'
  | 'skipFwd'
  | 'skipBack'
  | 'localSort'
  | 'density'
  | 'badge'
  | 'region';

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

const SMART_SPEED_LEVEL_OPTIONS: Array<{
  val: SmartSpeedLevel;
  label: string;
}> = [
  { val: 'gentle', label: 'Gentle (Natural)' },
  { val: 'balanced', label: 'Balanced' },
  { val: 'strong', label: 'Strong' },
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

function StepperControl({
  onDecrement,
  onIncrement,
  theme,
}: {
  onDecrement: () => void;
  onIncrement: () => void;
  theme: ReturnType<typeof usePineTheme>;
}) {
  return (
    <View
      style={[
        styles.stepperBox,
        {
          backgroundColor: theme.isDark ? '#252C28' : '#EEEEF0',
        },
      ]}
    >
      <TouchableOpacity onPress={onDecrement} style={styles.stepperBtn} hitSlop={6}>
        <Text style={[styles.stepperSymbol, { color: theme.colors.text }]}>−</Text>
      </TouchableOpacity>
      <View style={[styles.stepperSep, { backgroundColor: theme.colors.separator }]} />
      <TouchableOpacity onPress={onIncrement} style={styles.stepperBtn} hitSlop={6}>
        <Text style={[styles.stepperSymbol, { color: theme.colors.text }]}>+</Text>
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
  const { openPodcastIndex } = useLocalSearchParams<{ openPodcastIndex?: string }>();
  const settings = usePineStore((s) => s.settings);
  const podcastIndexConfigured = usePineStore((s) => s.podcastIndexConfigured);
  const updateGlobalSettings = usePineStore((s) => s.updateGlobalSettings);
  const savePodcastIndexCredentials = usePineStore((s) => s.savePodcastIndexCredentials);
  const clearPodcastIndexCredentials = usePineStore((s) => s.clearPodcastIndexCredentials);
  const getPodcastIndexCredentials = usePineStore((s) => s.getPodcastIndexCredentials);
  const notesWallet = usePineNotesStore((s) => s.wallet);
  const notesExcludedCount = usePineNotesStore(
    (s) => s.preferences.excludedFeedUrls?.length ?? 0
  );
  const theme = usePineTheme(settings.theme);

  const [picker, setPicker] = useState<SettingsPicker>(null);
  const [volumeDraft, setVolumeDraft] = useState<number | null>(null);
  const displayedVolume = volumeDraft ?? settings.volumeAdjustment;

  // Podcast Index API credentials modal state
  const [piModalVisible, setPiModalVisible] = useState(false);
  const [piKeyInput, setPiKeyInput] = useState('');
  const [piSecretInput, setPiSecretInput] = useState('');
  const [piBusy, setPiBusy] = useState(false);
  const initialPiKeyRef = useRef('');

  const openPodcastIndexModal = async () => {
    setPiModalVisible(true);
    try {
      const existing = await getPodcastIndexCredentials();
      const loadedKey = existing?.apiKey ?? '';
      initialPiKeyRef.current = loadedKey;
      setPiKeyInput(loadedKey);
      setPiSecretInput('');
    } catch {
      initialPiKeyRef.current = '';
      setPiKeyInput('');
      setPiSecretInput('');
    }
  };

  useEffect(() => {
    if (openPodcastIndex === '1') {
      openPodcastIndexModal().catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPodcastIndex]);

  const resolveEffectivePiCreds = async (): Promise<{
    apiKey: string;
    apiSecret: string;
    secretRequiredForNewKey?: boolean;
  }> => {
    const existing = await getPodcastIndexCredentials();
    const typedKey = piKeyInput.trim();
    const typedSecret = piSecretInput.trim();
    const keyChanged = Boolean(typedKey && typedKey !== initialPiKeyRef.current);
    if (keyChanged && !typedSecret) {
      return { apiKey: typedKey, apiSecret: '', secretRequiredForNewKey: true };
    }
    return {
      apiKey: typedKey || existing?.apiKey || '',
      apiSecret: typedSecret || existing?.apiSecret || '',
    };
  };

  const handleTestPodcastIndex = async () => {
    setPiBusy(true);
    try {
      const creds = await resolveEffectivePiCreds();
      if (creds.secretRequiredForNewKey) {
        Alert.alert(
          'API Secret Required',
          'You changed the API Key — please also enter the matching API Secret.'
        );
        return;
      }
      const res = await testPodcastIndexCredentials(creds);
      Alert.alert(res.ok ? 'Podcast Index Connected' : 'Connection Failed', res.message);
    } finally {
      setPiBusy(false);
    }
  };

  const handleSavePodcastIndex = async () => {
    setPiBusy(true);
    try {
      const creds = await resolveEffectivePiCreds();
      if (creds.secretRequiredForNewKey) {
        Alert.alert(
          'API Secret Required',
          'You changed the API Key — please also enter the matching API Secret.'
        );
        return;
      }
      if (!creds.apiKey || !creds.apiSecret) {
        Alert.alert(
          'Missing Credentials',
          'Enter both your Podcast Index API Key and API Secret.'
        );
        return;
      }
      await savePodcastIndexCredentials(creds.apiKey, creds.apiSecret);
      initialPiKeyRef.current = creds.apiKey;
      setPiSecretInput('');
      setPiModalVisible(false);
      Alert.alert(
        'Saved to Keychain',
        'Podcast Index API v1.0 is now active for live podcast search, trending charts, and fresh artwork lookup.'
      );
    } catch (err) {
      Alert.alert('Save Error', err instanceof Error ? err.message : String(err));
    } finally {
      setPiBusy(false);
    }
  };

  const handleClearPodcastIndex = async () => {
    setPiBusy(true);
    try {
      await clearPodcastIndexCredentials();
      setPiKeyInput('');
      setPiSecretInput('');
      Alert.alert(
        'Credentials Cleared',
        'Podcast Index credentials removed from OS Keychain. Spruce will use Apple Podcasts + fyyd.'
      );
    } finally {
      setPiBusy(false);
    }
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

  const smartSpeedLevelLabel =
    SMART_SPEED_LEVEL_OPTIONS.find(
      (o) => o.val === (settings.smartSpeedLevel ?? 'gentle')
    )?.label ?? 'Gentle (Natural)';

  const adjustIntro = (delta: number) => {
    const next = Math.max(0, Math.min(600, settings.defaultSkipIntroSeconds + delta));
    updateGlobalSettings({ defaultSkipIntroSeconds: next }).catch(() => {});
  };

  const adjustOutro = (delta: number) => {
    const next = Math.max(0, Math.min(600, settings.defaultSkipOutroSeconds + delta));
    updateGlobalSettings({ defaultSkipOutroSeconds: next }).catch(() => {});
  };

  const getPicker = (): { title: string; items: ActionSheetItem[] } => {
    switch (picker) {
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
            onPress: () => updateGlobalSettings({ episodesToKeepDefault: o.val }),
          })),
        };
      case 'autoDelete':
        return {
          title: 'Auto-Delete Played Episodes',
          items: AUTO_DEL_OPTIONS.map((o) => ({
            label: o.label,
            selected: settings.autoDeletePlayedDefault === o.val,
            onPress: () => updateGlobalSettings({ autoDeletePlayedDefault: o.val }),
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
      case 'speed':
        return {
          title: 'Playback Speed',
          items: [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0].map((rate) => ({
            label: formatSpeed(rate),
            selected: Math.abs(settings.defaultPlaybackSpeed - rate) < 0.01,
            onPress: () => updateGlobalSettings({ defaultPlaybackSpeed: rate }),
          })),
        };
      case 'smartSpeedLevel':
        return {
          title: 'Smart Speed Strength',
          items: SMART_SPEED_LEVEL_OPTIONS.map((o) => ({
            label: o.label,
            selected: (settings.smartSpeedLevel ?? 'gentle') === o.val,
            onPress: () => updateGlobalSettings({ smartSpeedLevel: o.val }),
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
              { val: 'compact', label: 'Compact (Downcast)' },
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
              label: 'Unplayed Count',
              selected: settings.showTabBadges,
              onPress: () => updateGlobalSettings({ showTabBadges: true }),
            },
            {
              label: 'None',
              selected: !settings.showTabBadges,
              onPress: () => updateGlobalSettings({ showTabBadges: false }),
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
      contentContainerStyle={{ paddingBottom: 48 }}
    >
      {/* NOTES & TRANSCRIPTS */}
      <GroupedSection title="Notes & Transcripts" theme={theme}>
        <SettingsRow
          icon="document-text-outline"
          title="Notes & Transcripts"
          subtitle="Credits, auto-transcription & excluded podcasts"
          value={notesRowValue}
          onPress={() => router.push('/settings/notes')}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* AUTOMATIC FEED REFRESHING (Screenshot 11) */}
      <GroupedSection
        title="Automatic Feed Refreshing"
        footer="Uses native iOS BGTaskScheduler / Android WorkManager, HTTP ETag/304 conditional checks, and adaptive per-show cadence so new episodes arrive fast without draining battery."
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
          title="Adaptive Smart Cadence"
          subtitle="Faster for active shows, daily for dormant shows"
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
        <SettingsRow
          title="Playback Speed"
          value={formatSpeed(settings.defaultPlaybackSpeed)}
          onPress={() => setPicker('speed')}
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
            settings.smartSpeedSavedSeconds >= 5
              ? `Shortens dead air dynamically • Saved ${formatSavedShort(settings.smartSpeedSavedSeconds)}`
              : 'Automatically shortens dead air without changing voices'
          }
          switchValue={settings.smartSpeed}
          onSwitchChange={(v) => updateGlobalSettings({ smartSpeed: v })}
          theme={theme}
        />
        <SettingsRow
          title="Smart Speed Strength"
          subtitle="Gentle preserves natural pacing with zero voice clipping"
          value={smartSpeedLevelLabel}
          onPress={() => setPicker('smartSpeedLevel')}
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
          title={
            settings.defaultSkipIntroSeconds > 0
              ? `Start at +${settings.defaultSkipIntroSeconds}s`
              : 'Start at beginning'
          }
          showChevron={false}
          rightElement={
            <StepperControl
              onDecrement={() => adjustIntro(-15)}
              onIncrement={() => adjustIntro(15)}
              theme={theme}
            />
          }
          theme={theme}
        />
        <SettingsRow
          title={
            settings.defaultSkipOutroSeconds > 0
              ? `Finish ${settings.defaultSkipOutroSeconds}s early`
              : 'Finish at end'
          }
          showChevron={false}
          rightElement={
            <StepperControl
              onDecrement={() => adjustOutro(-15)}
              onIncrement={() => adjustOutro(15)}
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
          switchValue={settings.showActionsButton}
          onSwitchChange={(v) => updateGlobalSettings({ showActionsButton: v })}
          theme={theme}
        />
        <SettingsRow
          title="Gestures"
          subtitle="Tap left/right of player to skip, double-tap center to play/pause"
          switchValue={settings.gesturesEnabled}
          onSwitchChange={(v) => updateGlobalSettings({ gesturesEnabled: v })}
          theme={theme}
        />
        <SettingsRow
          title="Single-Finger Swipe Skip"
          subtitle="Use 1-finger swipe instead of 2-finger swipe in Player"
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
            <Text style={[styles.volumeBound, { color: theme.colors.textSecondary }]}>
              -3
            </Text>
            <Slider
              style={{ flex: 1, marginHorizontal: 8 }}
              minimumValue={-3}
              maximumValue={3}
              step={1}
              value={displayedVolume}
              minimumTrackTintColor={theme.colors.accent}
              maximumTrackTintColor={theme.colors.scrubberTrack}
              onValueChange={(val) => setVolumeDraft(Math.round(val))}
              onSlidingComplete={(val) => {
                const rounded = Math.round(val);
                setVolumeDraft(null);
                updateGlobalSettings({ volumeAdjustment: rounded }).catch(() => {});
              }}
            />
            <Text style={[styles.volumeBound, { color: theme.colors.textSecondary }]}>
              +3
            </Text>
          </View>
          <Text style={[styles.volumeValue, { color: theme.colors.text }]}>
            Current Value:{' '}
            {displayedVolume > 0
              ? `+${displayedVolume}`
              : String(displayedVolume)}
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
          onPress={async () => {
            const ok = await requestNotificationPermissionIfNeeded();
            Alert.alert(
              'Local Notifications',
              ok
                ? 'Notifications are enabled. Toggle alerts per show inside Podcast → Settings.'
                : 'Notifications are disabled in iOS Settings for Spruce.'
            );
          }}
          theme={theme}
        />
        <SettingsRow
          title={`Icon Badge: ${settings.showTabBadges ? 'Unplayed' : 'None'}`}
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
          title="Podcast Directory (Podcast Index)"
          subtitle={
            podcastIndexConfigured
              ? 'Podcast Index API v1.0 + Apple active'
              : 'Optional free API key for 4M+ shows & live artwork'
          }
          value={podcastIndexConfigured ? 'Connected' : 'Optional'}
          onPress={() => {
            openPodcastIndexModal().catch(() => {});
          }}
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

      <ActionSheetModal
        visible={picker !== null}
        title={p.title}
        items={p.items}
        onClose={() => setPicker(null)}
        theme={theme}
      />

      {/* Podcast Index API Key & Secret Modal (stored in OS Keychain) */}
      <Modal
        visible={piModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setPiModalVisible(false)}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={{ flex: 1 }}
        >
          <Pressable
            style={styles.modalBackdrop}
            onPress={() => setPiModalVisible(false)}
          >
            <Pressable
              style={[
                styles.piCard,
                {
                  backgroundColor: theme.colors.surfaceElevated,
                  borderColor: theme.colors.border,
                },
              ]}
              onPress={(e) => e.stopPropagation()}
            >
            <View style={styles.piHeaderRow}>
              <Text style={[styles.piTitle, { color: theme.colors.text }]}>
                Podcast Index Directory
              </Text>
              <TouchableOpacity
                onPress={() => setPiModalVisible(false)}
                hitSlop={8}
              >
                <Ionicons name="close" size={22} color={theme.colors.textSecondary} />
              </TouchableOpacity>
            </View>

            <Text style={[styles.piDesc, { color: theme.colors.textSecondary }]}>
              Add a free API Key &amp; Secret from Podcast Index for 4M+ open podcasts,
              real-time trending charts, video shows, and fresh cover artwork. Stored
              encrypted in your OS Keychain.
            </Text>

            <TouchableOpacity
              onPress={() =>
                Linking.openURL('https://api.podcastindex.org').catch(() => {})
              }
              style={styles.piLinkBtn}
            >
              <Ionicons name="open-outline" size={14} color={theme.colors.accent} />
              <Text style={[styles.piLinkText, { color: theme.colors.accent }]}>
                Get a free key at https://api.podcastindex.org
              </Text>
            </TouchableOpacity>

            <Text style={[styles.piLabel, { color: theme.colors.textSecondary }]}>
              API Key
            </Text>
            <TextInput
              value={piKeyInput}
              onChangeText={setPiKeyInput}
              placeholder="Podcast Index API Key"
              placeholderTextColor={theme.colors.textTertiary}
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.piInput,
                {
                  color: theme.colors.text,
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            />

            <Text style={[styles.piLabel, { color: theme.colors.textSecondary }]}>
              API Secret
            </Text>
            <TextInput
              value={piSecretInput}
              onChangeText={setPiSecretInput}
              placeholder={
                podcastIndexConfigured
                  ? 'Saved in Keychain (enter new to replace)'
                  : 'Podcast Index API Secret'
              }
              placeholderTextColor={theme.colors.textTertiary}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.piInput,
                {
                  color: theme.colors.text,
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            />

            <View style={styles.piBtnRow}>
              <TouchableOpacity
                onPress={handleTestPodcastIndex}
                disabled={piBusy}
                style={[
                  styles.piHalfBtn,
                  {
                    backgroundColor: theme.colors.accentSubtle,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                {piBusy ? (
                  <ActivityIndicator size="small" color={theme.colors.accent} />
                ) : (
                  <Text style={{ color: theme.colors.accent, fontWeight: '700' }}>
                    Test
                  </Text>
                )}
              </TouchableOpacity>

              <TouchableOpacity
                onPress={handleSavePodcastIndex}
                disabled={piBusy}
                style={[styles.piHalfBtn, { backgroundColor: theme.colors.accent }]}
              >
                <Text style={{ color: theme.colors.accentText, fontWeight: '700' }}>
                  Save to Keychain
                </Text>
              </TouchableOpacity>
            </View>

            {podcastIndexConfigured ? (
              <TouchableOpacity
                onPress={handleClearPodcastIndex}
                disabled={piBusy}
                style={styles.piClearBtn}
              >
                <Text
                  style={{
                    color: theme.colors.destructive,
                    fontSize: 13.5,
                    fontWeight: '600',
                  }}
                >
                  Clear Saved Credentials
                </Text>
              </TouchableOpacity>
            ) : null}
            </Pressable>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  stepperBox: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 8,
    overflow: 'hidden',
    height: 30,
  },
  stepperBtn: {
    width: 42,
    height: 30,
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
    width: 24,
    textAlign: 'center',
  },
  volumeValue: {
    textAlign: 'center',
    fontSize: 16,
    fontWeight: '600',
    marginTop: 4,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  piCard: {
    width: '100%',
    maxWidth: 400,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
  },
  piHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  piTitle: {
    fontSize: 17,
    fontWeight: '700',
  },
  piDesc: {
    fontSize: 13,
    lineHeight: 18,
  },
  piLinkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 8,
    marginBottom: 12,
  },
  piLinkText: {
    fontSize: 13,
    fontWeight: '600',
  },
  piLabel: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 6,
    marginBottom: 4,
  },
  piInput: {
    height: 40,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 14,
  },
  piBtnRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 16,
  },
  piHalfBtn: {
    flex: 1,
    height: 40,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
  },
  piClearBtn: {
    alignItems: 'center',
    paddingTop: 14,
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

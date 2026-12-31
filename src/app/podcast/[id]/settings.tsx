import React, { useEffect, useState } from 'react';
import {
  Alert,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text, TextInput } from '../../../components/ScaledText';
import { router, useLocalSearchParams } from 'expo-router';
import { usePineStore } from '../../../store/usePineStore';
import { usePineTheme } from '../../../theme/theme';
import {
  AutoDeletePlayedMode,
  AutoDownloadMode,
  EpisodesToKeepMode,
  PodcastOverrideSettings,
  SmartSkipMode,
} from '../../../models/types';
import {
  ActionSheetItem,
  ActionSheetModal,
  confirmAction,
  GroupedSection,
  SettingsRow,
} from '../../../components/DowncastUI';
import { notificationsSettingsGuidance } from '../../../engine/utils/confirmationCopy';
import { safeDecodeParam } from '../../../engine/utils/formatters';
import { formatSpeedLabel } from '../../../engine/playback/speedSteps';
import { SpeedPickerModal } from '../../../components/SpeedPicker';
import { usePodcastSmartSpeedOverride } from '../../../components/useSmartSpeedSwitch';
import { requestNotificationPermissionIfNeeded } from '../../../engine/refresh/backgroundTask';
import {
  isPodcastExcludedFromNotes,
  usePineNotesStore,
} from '../../../engine/notes/notesService';
import { useReadableContentStyle } from '../../../components/safeLayout';
import {
  PRIORITY_LEVELS,
  priorityLabelOf,
  priorityLevelOf,
} from '../../../engine/library/podcastPriority';
import {
  findPodcastById,
  podcastHasVideoEpisodes,
} from '../../../engine/library/lookupIndex';

const AUTO_DOWNLOAD_LABELS: Record<AutoDownloadMode, string> = {
  global: 'Use Global Default',
  off: 'Off (Manual)',
  latest_1: 'Latest 1 Episode',
  latest_3: 'Latest 3 Episodes',
  latest_5: 'Latest 5 Episodes',
  all_new: 'All New Episodes',
};

const KEEP_LABELS: Record<EpisodesToKeepMode, string> = {
  global: 'Use Global Default',
  all_unplayed: 'All Unplayed',
  all: 'All Episodes',
  '1': 'Keep 1 Episode',
  '2': 'Keep 2 Episodes',
  '3': 'Keep 3 Episodes',
  '5': 'Keep 5 Episodes',
  '10': 'Keep 10 Episodes',
  '20': 'Keep 20 Episodes',
};

const DELETE_PLAYED_LABELS: Record<AutoDeletePlayedMode, string> = {
  global: 'Use Global Default',
  never: 'Never',
  immediately: 'Immediately',
  after_24h: 'After 24 Hours',
  after_7d: 'After 7 Days',
  after_30d: 'After 30 Days',
};

const SKIP_INTERVAL_OPTIONS: (number | null)[] = [null, 5, 10, 15, 30, 45, 60, 90];

const INTRO_OUTRO_OPTIONS: (number | null)[] = [
  null, 0, 10, 15, 20, 30, 45, 60, 90, 120, 180,
];

type PickerKind =
  | null
  | 'autoDownload'
  | 'episodesToKeep'
  | 'autoDeletePlayed'
  | 'voiceBoost'
  | 'smartSpeed'
  | 'smartSkipMode'
  | 'skipIntro'
  | 'skipOutro'
  | 'skipBackward'
  | 'skipForward'
  | 'priority';

const SMART_SKIP_SHORT_LABEL: Record<SmartSkipMode, string> = {
  auto: 'Auto',
  manual: 'Manual',
  off: 'Off',
};

/**
 * Downcast's signature Per-Podcast Settings screen.
 * Every playback, download, retention, skip, artwork, and authentication rule
 * can inherit the Global Default or be overridden specifically for this show.
 */
export default function PodcastSettingsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const podcastId = safeDecodeParam(id);

  const podcast = usePineStore((s) => findPodcastById(s.podcasts, podcastId));
  const hasVideoEpisodes = usePineStore((s) =>
    podcastHasVideoEpisodes(s.episodes, podcastId)
  );
  const settings = usePineStore((s) => s.settings);
  const updatePodcastSettings = usePineStore((s) => s.updatePodcastSettings);
  const {
    audioAccess: smartSpeedAudioAccess,
    globalActive: globalSmartSpeedActive,
    setOverride: setPodcastSmartSpeed,
  } = usePodcastSmartSpeedOverride(podcastId);
  const setPodcastPriorityLevel = usePineStore((s) => s.setPodcastPriorityLevel);
  const previewRetentionCleanup = usePineStore((s) => s.previewRetentionCleanup);
  const refreshPodcast = usePineStore((s) => s.refreshPodcast);
  const runRetentionCleanupForPodcast = usePineStore(
    (s) => s.runRetentionCleanupForPodcast
  );
  const unsubscribeFromPodcast = usePineStore((s) => s.unsubscribeFromPodcast);
  const notesInitialized = usePineNotesStore((s) => s.initialized);
  const initializeNotes = usePineNotesStore((s) => s.initializeNotes);
  const excludedFeedUrls = usePineNotesStore((s) => s.preferences.excludedFeedUrls);
  const setPodcastExcluded = usePineNotesStore((s) => s.setPodcastExcluded);
  const archiveEnabled = usePineNotesStore((s) => s.archivePreferences.enabled);
  const archiveExcludedFeedUrls = usePineNotesStore((s) => s.archivePreferences.excludedFeedUrls);
  const setArchivePodcastExcluded = usePineNotesStore((s) => s.setArchivePodcastExcluded);
  const theme = usePineTheme(settings.theme);
  const readableContent = useReadableContentStyle();

  const [picker, setPicker] = useState<PickerKind>(null);
  const [speedPickerVisible, setSpeedPickerVisible] = useState(false);
  const [customArtInput, setCustomArtInput] = useState(
    podcast?.settings.customArtworkUrl ?? ''
  );
  const [usernameInput, setUsernameInput] = useState(
    podcast?.settings.username ?? ''
  );
  const [passwordInput, setPasswordInput] = useState('');

  // Another show's settings start from that show's saved values.
  const [formPodcastId, setFormPodcastId] = useState(podcast?.id);
  if (formPodcastId !== podcast?.id) {
    setFormPodcastId(podcast?.id);
    setCustomArtInput(podcast?.settings.customArtworkUrl ?? '');
    setUsernameInput(podcast?.settings.username ?? '');
    setPasswordInput('');
  }

  useEffect(() => {
    if (!notesInitialized) {
      initializeNotes().catch(() => {});
    }
  }, [notesInitialized, initializeNotes]);

  if (!podcast) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.groupedBackground }]}>
        <Text style={{ color: theme.colors.textSecondary }}>Podcast not found.</Text>
      </View>
    );
  }

  const ps = podcast.settings;
  const priorityLevel = priorityLevelOf(ps.priority);

  /** A retention value deletes downloads as soon as it is saved, so say how many first. */
  const saveRetentionSetting = (
    patch: Pick<Partial<PodcastOverrideSettings>, 'episodesToKeep' | 'autoDeletePlayed'>
  ) => {
    const save = () => {
      updatePodcastSettings(podcastId, patch).catch(() => {});
    };
    const count = previewRetentionCleanup({ podcastId, podcastPatch: patch }).length;
    if (count === 0) {
      save();
      return;
    }
    Alert.alert(
      `Delete ${count} download${count === 1 ? '' : 's'} now?`,
      `This setting removes these downloaded episodes of "${podcast.title}" from this device right away. Played state is kept.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: save },
      ]
    );
  };

  const getPickerConfig = (): { title: string; items: ActionSheetItem[] } => {
    switch (picker) {
      case 'autoDownload':
        return {
          title: 'Auto-Download New Episodes',
          items: (Object.keys(AUTO_DOWNLOAD_LABELS) as AutoDownloadMode[]).map(
            (mode) => ({
              label: AUTO_DOWNLOAD_LABELS[mode],
              selected: ps.autoDownload === mode,
              onPress: () => updatePodcastSettings(podcastId, { autoDownload: mode }),
            })
          ),
        };
      case 'episodesToKeep':
        return {
          title: 'Episodes to Keep (Retention)',
          items: (Object.keys(KEEP_LABELS) as EpisodesToKeepMode[]).map((mode) => ({
            label: KEEP_LABELS[mode],
            selected: ps.episodesToKeep === mode,
            onPress: () => saveRetentionSetting({ episodesToKeep: mode }),
          })),
        };
      case 'autoDeletePlayed':
        return {
          title: 'Auto-Delete Played Episodes',
          items: (Object.keys(DELETE_PLAYED_LABELS) as AutoDeletePlayedMode[]).map(
            (mode) => ({
              label: DELETE_PLAYED_LABELS[mode],
              selected: ps.autoDeletePlayed === mode,
              onPress: () => saveRetentionSetting({ autoDeletePlayed: mode }),
            })
          ),
        };
      case 'voiceBoost':
        return {
          title: 'Voice Boost & Leveling',
          items: [
            {
              label: `Use Global (${settings.voiceBoost ? 'On' : 'Off'})`,
              selected: ps.voiceBoost === null || ps.voiceBoost === undefined,
              onPress: () => updatePodcastSettings(podcastId, { voiceBoost: null }),
            },
            {
              label: 'On (Voice Boost & Leveling)',
              selected: ps.voiceBoost === true,
              onPress: () => updatePodcastSettings(podcastId, { voiceBoost: true }),
            },
            {
              label: 'Off (Raw Audio)',
              selected: ps.voiceBoost === false,
              onPress: () => updatePodcastSettings(podcastId, { voiceBoost: false }),
            },
          ],
        };
      case 'smartSpeed':
        return {
          title: 'Smart Speed (Trim Silence)',
          items: [
            {
              label: `Use Global (${globalSmartSpeedActive ? 'On' : 'Off'})`,
              selected: ps.smartSpeed === null || ps.smartSpeed === undefined,
              onPress: () => {
                setPodcastSmartSpeed(null).catch(() => {});
              },
            },
            {
              label:
                Platform.OS === 'android' && smartSpeedAudioAccess !== true
                  ? 'On (Requires Audio Access)'
                  : 'On (Trim Silence)',
              selected: ps.smartSpeed === true,
              onPress: () => {
                setPodcastSmartSpeed(true).catch(() => {});
              },
            },
            {
              label: 'Off (Original Pacing)',
              selected: ps.smartSpeed === false,
              onPress: () => {
                setPodcastSmartSpeed(false).catch(() => {});
              },
            },
          ],
        };
      case 'smartSkipMode': {
        const globalMode: SmartSkipMode = settings.smartSkipMode ?? 'auto';
        return {
          title: 'Smart Skip (Ads)',
          items: [
            {
              label: `Use Global (${SMART_SKIP_SHORT_LABEL[globalMode]})`,
              selected: ps.smartSkipMode === null || ps.smartSkipMode === undefined,
              onPress: () =>
                updatePodcastSettings(podcastId, { smartSkipMode: null, smartSkip: null }),
            },
            {
              label: 'Auto Smart Skip (Skip Automatically)',
              selected: ps.smartSkipMode === 'auto',
              onPress: () =>
                updatePodcastSettings(podcastId, { smartSkipMode: 'auto', smartSkip: true }),
            },
            {
              label: 'Manual Smart Skip (Skip Ad Button)',
              selected: ps.smartSkipMode === 'manual',
              onPress: () =>
                updatePodcastSettings(podcastId, {
                  smartSkipMode: 'manual',
                  smartSkip: true,
                }),
            },
            {
              label: 'Off (Play Ads Normally)',
              selected: ps.smartSkipMode === 'off',
              onPress: () =>
                updatePodcastSettings(podcastId, { smartSkipMode: 'off', smartSkip: false }),
            },
          ],
        };
      }
      case 'priority':
        return {
          title: 'Priority',
          items: PRIORITY_LEVELS.map(({ level, label }) => ({
            label,
            selected: priorityLevel === level,
            onPress: () => {
              setPodcastPriorityLevel(podcastId, level).catch(() => {});
            },
          })),
        };
      case 'skipIntro':
        return {
          title: 'Auto-Skip Intro',
          items: INTRO_OUTRO_OPTIONS.map((secs) => ({
            label:
              secs === null
                ? `Use Global (${settings.defaultSkipIntroSeconds}s)`
                : secs === 0
                  ? 'Off (0s)'
                  : `${secs} seconds`,
            selected: ps.skipIntroSeconds === secs,
            onPress: () => updatePodcastSettings(podcastId, { skipIntroSeconds: secs }),
          })),
        };
      case 'skipOutro':
        return {
          title: 'Auto-Skip Outro',
          items: INTRO_OUTRO_OPTIONS.map((secs) => ({
            label:
              secs === null
                ? `Use Global (${settings.defaultSkipOutroSeconds}s)`
                : secs === 0
                  ? 'Off (0s)'
                  : `${secs} seconds`,
            selected: ps.skipOutroSeconds === secs,
            onPress: () => updatePodcastSettings(podcastId, { skipOutroSeconds: secs }),
          })),
        };
      case 'skipBackward':
        return {
          title: 'Skip Backward Interval',
          items: SKIP_INTERVAL_OPTIONS.map((secs) => ({
            label:
              secs === null
                ? `Use Global (${settings.skipBackwardSeconds}s)`
                : `${secs} seconds`,
            selected: ps.skipBackwardSeconds === secs,
            onPress: () =>
              updatePodcastSettings(podcastId, { skipBackwardSeconds: secs }),
          })),
        };
      case 'skipForward':
        return {
          title: 'Skip Forward Interval',
          items: SKIP_INTERVAL_OPTIONS.map((secs) => ({
            label:
              secs === null
                ? `Use Global (${settings.skipForwardSeconds}s)`
                : `${secs} seconds`,
            selected: ps.skipForwardSeconds === secs,
            onPress: () =>
              updatePodcastSettings(podcastId, { skipForwardSeconds: secs }),
          })),
        };
      default:
        return { title: '', items: [] };
    }
  };

  const pickerConfig = getPickerConfig();

  const handleSaveCustomFields = async () => {
    const nextUsername = usernameInput.trim() || undefined;
    const credentialsChanged =
      passwordInput.length > 0 || nextUsername !== podcast.settings.username;
    await updatePodcastSettings(
      podcastId,
      {
        customArtworkUrl: customArtInput.trim() || undefined,
        username: nextUsername,
      },
      passwordInput.length > 0 ? passwordInput : undefined
    );
    setPasswordInput('');
    if (credentialsChanged && !podcast.isImportedMedia) {
      refreshPodcast(podcastId, true).catch(() => {});
    }
    Alert.alert(
      'Saved',
      'Custom artwork and feed credentials updated (passwords are stored securely on this device).'
    );
  };

  const handleClearStoredPassword = async () => {
    await updatePodcastSettings(podcastId, {}, null);
    setPasswordInput('');
    Alert.alert('Password Removed', 'Stored feed password removed from this device.');
  };

  const handleToggleNotifications = async (enabled: boolean) => {
    if (enabled) {
      const granted = await requestNotificationPermissionIfNeeded();
      if (!granted) {
        const guidance = notificationsSettingsGuidance(Platform.OS, 'alerts');
        confirmAction(guidance, () => {
          Linking.openSettings().catch(() => {
            Alert.alert(guidance.title, guidance.message);
          });
        });
        return;
      }
    }
    await updatePodcastSettings(podcastId, { notificationsEnabled: enabled });
  };

  const handleUnsubscribe = () => {
    Alert.alert(
      'Unsubscribe',
      `Unsubscribe from "${podcast.title}" and remove all its downloaded episodes?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unsubscribe',
          style: 'destructive',
          onPress: async () => {
            await unsubscribeFromPodcast(podcastId);
            router.replace('/(tabs)/podcasts');
          },
        },
      ]
    );
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 40 }, readableContent]}
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
    >
      <GroupedSection title="Priority" theme={theme}>
        <SettingsRow
          icon="podium-outline"
          title="Priority"
          subtitle="Higher priority shows come first in priority-ordered lists"
          value={priorityLabelOf(priorityLevel)}
          onPress={() => setPicker('priority')}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {!podcast.isImportedMedia ? (
        <GroupedSection
          title="Downloads & Retention"
          footer="Overrides global download & cleanup rules exclusively for this podcast. Starred episodes are never auto-deleted."
          theme={theme}
        >
          <SettingsRow
            icon="cloud-download-outline"
            title="Auto-Download"
            value={AUTO_DOWNLOAD_LABELS[ps.autoDownload]}
            onPress={() => setPicker('autoDownload')}
            theme={theme}
          />
          <SettingsRow
            icon="layers-outline"
            title="Episodes to Keep"
            value={KEEP_LABELS[ps.episodesToKeep]}
            onPress={() => setPicker('episodesToKeep')}
            theme={theme}
          />
          <SettingsRow
            icon="trash-outline"
            title="Auto-Delete Played"
            value={DELETE_PLAYED_LABELS[ps.autoDeletePlayed]}
            onPress={() => setPicker('autoDeletePlayed')}
            theme={theme}
          />
          <SettingsRow
            icon="sparkles-outline"
            title="Run Retention Cleanup Now"
            onPress={async () => {
              const count = await runRetentionCleanupForPodcast(podcastId);
              Alert.alert(
                'Cleanup Complete',
                count > 0
                  ? `Deleted ${count} expired download(s).`
                  : 'No downloaded episodes matched cleanup rules.'
              );
            }}
            isLast
            theme={theme}
          />
        </GroupedSection>
      ) : null}

      <GroupedSection
        title="Playback & Skipping"
        footer="Audio podcasts play up to 2.0x natively (video up to 3.0x). Skip Intro jumps past sponsor intros; Skip Outro finishes early before closing ads."
        theme={theme}
      >
        <SettingsRow
          icon="speedometer-outline"
          title="Playback Speed"
          value={
            ps.playbackSpeed !== null
              ? formatSpeedLabel(ps.playbackSpeed)
              : `Global (${formatSpeedLabel(settings.defaultPlaybackSpeed)})`
          }
          onPress={() => setSpeedPickerVisible(true)}
          theme={theme}
        />
        <SettingsRow
          icon="mic-outline"
          title="Voice Boost & Leveling"
          value={
            ps.voiceBoost === true
              ? 'On'
              : ps.voiceBoost === false
                ? 'Off'
                : `Global (${settings.voiceBoost ? 'On' : 'Off'})`
          }
          onPress={() => setPicker('voiceBoost')}
          theme={theme}
        />
        <SettingsRow
          icon="flash-outline"
          title="Smart Speed (Trim Silence)"
          value={
            ps.smartSpeed === true
              ? Platform.OS === 'android' && smartSpeedAudioAccess !== true
                ? 'On (Needs Access)'
                : 'On'
              : ps.smartSpeed === false
                ? 'Off'
                : `Global (${globalSmartSpeedActive ? 'On' : 'Off'})`
          }
          onPress={() => setPicker('smartSpeed')}
          theme={theme}
        />
        <SettingsRow
          icon="play-skip-forward-outline"
          title="Smart Skip (Ads)"
          value={
            ps.smartSkipMode
              ? SMART_SKIP_SHORT_LABEL[ps.smartSkipMode]
              : `Global (${SMART_SKIP_SHORT_LABEL[settings.smartSkipMode ?? 'auto']})`
          }
          onPress={() => setPicker('smartSkipMode')}
          theme={theme}
        />
        <SettingsRow
          icon="play-skip-forward-outline"
          title="Skip Intro"
          value={
            ps.skipIntroSeconds !== null
              ? `${ps.skipIntroSeconds}s`
              : `Global (${settings.defaultSkipIntroSeconds}s)`
          }
          onPress={() => setPicker('skipIntro')}
          theme={theme}
        />
        <SettingsRow
          icon="play-skip-back-outline"
          title="Skip Outro"
          value={
            ps.skipOutroSeconds !== null
              ? `${ps.skipOutroSeconds}s`
              : `Global (${settings.defaultSkipOutroSeconds}s)`
          }
          onPress={() => setPicker('skipOutro')}
          theme={theme}
        />
        <SettingsRow
          icon="play-back-outline"
          title="Skip Backward Interval"
          value={
            ps.skipBackwardSeconds !== null
              ? `${ps.skipBackwardSeconds}s`
              : `Global (${settings.skipBackwardSeconds}s)`
          }
          onPress={() => setPicker('skipBackward')}
          theme={theme}
        />
        <SettingsRow
          icon="play-forward-outline"
          title="Skip Forward Interval"
          value={
            ps.skipForwardSeconds !== null
              ? `${ps.skipForwardSeconds}s`
              : `Global (${settings.skipForwardSeconds}s)`
          }
          onPress={() => setPicker('skipForward')}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {!podcast.isImportedMedia ? (
        <GroupedSection title="Notes & Notifications" theme={theme}>
          <SettingsRow
            icon="document-text-outline"
            title="Transcribe Episodes"
            subtitle="Include this podcast in Notes & Transcripts"
            switchValue={!isPodcastExcludedFromNotes(podcast.feedUrl, excludedFeedUrls)}
            onSwitchChange={(enabled) => {
              setPodcastExcluded(podcast.feedUrl, !enabled).catch(() => {});
            }}
            theme={theme}
          />
          {archiveEnabled ? (
            <SettingsRow
              icon="archive-outline"
              title="Include in Archive"
              subtitle="Archive episodes you download from this podcast"
              switchValue={!isPodcastExcludedFromNotes(podcast.feedUrl, archiveExcludedFeedUrls)}
              onSwitchChange={(enabled) => {
                setArchivePodcastExcluded(podcast.feedUrl, !enabled).catch(() => {});
              }}
              theme={theme}
            />
          ) : null}
          <SettingsRow
            icon="notifications-outline"
            title="New Episode Alerts"
            subtitle="Sends a local notification when background or manual refresh finds new episodes"
            switchValue={ps.notificationsEnabled}
            onSwitchChange={(v) => {
              handleToggleNotifications(v).catch(() => {});
            }}
            isLast
            theme={theme}
          />
        </GroupedSection>
      ) : null}

      {!podcast.isImportedMedia ? (
        <GroupedSection
          title="Custom Artwork & Private Feed Credentials"
          footer="Assign custom artwork URL or HTTP Basic Auth credentials for Patreon/member-only RSS feeds."
          theme={theme}
        >
          <View
            style={[
              styles.inputRow,
              { borderBottomColor: theme.colors.separator },
            ]}
          >
            <Text style={[styles.inputLabel, { color: theme.colors.textSecondary }]}>
              Custom Artwork URL
            </Text>
            <TextInput
              value={customArtInput}
              onChangeText={setCustomArtInput}
              placeholder="https://… (leave blank for feed default)"
              placeholderTextColor={theme.colors.textTertiary}
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.textInput, { color: theme.colors.text }]}
            />
          </View>
          <View
            style={[
              styles.inputRow,
              { borderBottomColor: theme.colors.separator },
            ]}
          >
            <Text style={[styles.inputLabel, { color: theme.colors.textSecondary }]}>
              Feed Username (Optional)
            </Text>
            <TextInput
              value={usernameInput}
              onChangeText={setUsernameInput}
              placeholder="Private feed username"
              placeholderTextColor={theme.colors.textTertiary}
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.textInput, { color: theme.colors.text }]}
            />
          </View>
          <View style={styles.inputRow}>
            <Text style={[styles.inputLabel, { color: theme.colors.textSecondary }]}>
              Feed Password (Optional • Stored securely on this device)
            </Text>
            <TextInput
              value={passwordInput}
              onChangeText={setPasswordInput}
              placeholder={
                ps.hasPassword
                  ? 'Stored securely on this device (enter new to replace)'
                  : 'Private feed password'
              }
              placeholderTextColor={theme.colors.textTertiary}
              secureTextEntry
              autoCapitalize="none"
              style={[styles.textInput, { color: theme.colors.text }]}
            />
          </View>
          <TouchableOpacity
            activeOpacity={0.75}
            onPress={handleSaveCustomFields}
            style={[
              styles.saveInlineBtn,
              {
                backgroundColor: theme.colors.accentSubtle,
                borderTopColor: theme.colors.separator,
              },
            ]}
          >
            <Text style={{ color: theme.colors.accent, fontWeight: '600', fontSize: 14.5 }}>
              Save Artwork & Credentials
            </Text>
          </TouchableOpacity>
          {ps.hasPassword ? (
            <TouchableOpacity
              activeOpacity={0.75}
              onPress={() => handleClearStoredPassword().catch(() => {})}
              style={[
                styles.saveInlineBtn,
                {
                  borderTopColor: theme.colors.separator,
                },
              ]}
            >
              <Text style={{ color: theme.colors.destructive, fontWeight: '600', fontSize: 13.5 }}>
                Clear Saved Feed Password
              </Text>
            </TouchableOpacity>
          ) : null}
        </GroupedSection>
      ) : null}

      <GroupedSection theme={theme}>
        <SettingsRow
          icon="trash-outline"
          title={
            podcast.isImportedMedia
              ? 'Delete All Imported Media Files'
              : 'Unsubscribe from Podcast'
          }
          destructive
          onPress={handleUnsubscribe}
          showChevron={false}
          isLast
          theme={theme}
        />
      </GroupedSection>

      <SpeedPickerModal
        visible={speedPickerVisible}
        title="Playback Speed Override"
        speed={ps.playbackSpeed ?? settings.defaultPlaybackSpeed}
        media={hasVideoEpisodes ? 'video' : 'audio'}
        useGlobalLabel={`Use Global (${formatSpeedLabel(settings.defaultPlaybackSpeed)})`}
        usingGlobal={ps.playbackSpeed === null}
        onUseGlobal={() => {
          updatePodcastSettings(podcastId, { playbackSpeed: null }).catch(() => {});
        }}
        onChangeSpeed={(rate) => {
          updatePodcastSettings(podcastId, { playbackSpeed: rate }).catch(() => {});
        }}
        onClose={() => setSpeedPickerVisible(false)}
        theme={theme}
      />

      <ActionSheetModal
        visible={picker !== null}
        title={pickerConfig.title}
        items={pickerConfig.items}
        onClose={() => setPicker(null)}
        theme={theme}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  inputRow: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  inputLabel: { fontSize: 12, fontWeight: '600', marginBottom: 4 },
  textInput: { fontSize: 14.5, paddingVertical: 4 },
  saveInlineBtn: {
    paddingVertical: 12,
    alignItems: 'center',
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});

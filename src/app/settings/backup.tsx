import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../../components/ScaledText';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { switchColors } from '../../theme/switchColors';
import { CloudBackupCategory } from '../../models/types';
import { GroupedSection, SettingsRow } from '../../components/DowncastUI';
import {
  getCloudBackupProviderLabel,
  getCloudBackupSnapshotInfo,
  getCloudDriveLabel,
  isAnyCloudBackupEnabled,
} from '../../engine/storage/cloudBackup';
import { shareTextAsFile } from '../../engine/downloads/downloadManager';
import { formatKilobytes } from '../../engine/utils/formatters';
import { skippedRestoreShowsNote } from '../../engine/library/libraryEdits';
import { runBackupRestoreFlow } from '../../components/backupRestoreFlow';
import { useReadableContentStyle } from '../../components/safeLayout';

const CATEGORY_META: Array<{
  key: CloudBackupCategory;
  title: string;
  detail: string;
}> = [
  {
    key: 'settings',
    title: 'Settings',
    detail: 'Playback, download rules, appearance & preferences',
  },
  {
    key: 'episodes',
    title: 'Episodes',
    detail: 'Play progress, played status, stars & bookmarks',
  },
  {
    key: 'podcasts',
    title: 'Podcasts',
    detail: 'Subscriptions & per-podcast overrides',
  },
  {
    key: 'playlists',
    title: 'Playlists',
    detail: 'Smart & Manual playlists',
  },
];

function formatBackupTimestamp(ts: number | null): string {
  if (!ts) return 'Never';
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: 'numeric',
      day: 'numeric',
      year: '2-digit',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return 'Never';
  }
}

/**
 * Downcast-faithful Cloud Backup screen (iOS iCloud Backup / Android Google Backup):
 *  - Strictly for automatic lost-phone Backup & Restore (NOT live multi-device sync).
 *  - Four toggle rows (Settings, Episodes, Podcasts, Playlists) showing status,
 *    Last backed up, and Last restored timestamps.
 *  - Excludes large downloaded media (`pine_media/`) and Pear cache (`pine_pear_store/`)
 *    so OS cloud backups stay compact and reliable.
 */
export default function CloudBackupScreen() {
  const settings = usePineStore((s) => s.settings);
  const setCloudBackupCategoryEnabled = usePineStore(
    (s) => s.setCloudBackupCategoryEnabled
  );
  const runCloudBackupNow = usePineStore((s) => s.runCloudBackupNow);
  const restoreFromOsCloudBackup = usePineStore((s) => s.restoreFromOsCloudBackup);
  const exportFullBackupJson = usePineStore((s) => s.exportFullBackupJson);

  const theme = usePineTheme(settings.theme);
  const readableContent = useReadableContentStyle();
  const [backingUp, setBackingUp] = useState(false);
  const [driveBusy, setDriveBusy] = useState(false);
  const [restoringBackup, setRestoringBackup] = useState(false);

  const providerLabel = getCloudBackupProviderLabel();
  const driveLabel = getCloudDriveLabel();
  const cloudBackup = settings.cloudBackup;
  const anyEnabled = isAnyCloudBackupEnabled(cloudBackup);

  const snapshotInfo = useMemo(() => {
    return getCloudBackupSnapshotInfo();
    // Re-read snapshot size whenever any lastBackedUpAt updates
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    cloudBackup.settings.lastBackedUpAt,
    cloudBackup.episodes.lastBackedUpAt,
    cloudBackup.podcasts.lastBackedUpAt,
    cloudBackup.playlists.lastBackedUpAt,
  ]);

  const handleBackUpNow = async () => {
    if (!anyEnabled) {
      Alert.alert(
        'Cloud Backup Disabled',
        'Enable at least one category above (Settings, Episodes, Podcasts, or Playlists) before backing up.'
      );
      return;
    }
    setBackingUp(true);
    try {
      const res = await runCloudBackupNow();
      Alert.alert(
        `${providerLabel} Updated`,
        `Saved a compact ${formatKilobytes(res.sizeBytes)} recovery snapshot for automatic ${providerLabel} lost-phone recovery. Large media downloads remain excluded.`
      );
    } catch (err) {
      Alert.alert('Backup Error', err instanceof Error ? err.message : String(err));
    } finally {
      setBackingUp(false);
    }
  };

  // Export, restore, and snapshot backup each read or rewrite the whole library: one at a time.
  const libraryBusy = driveBusy || backingUp || restoringBackup;

  const handleExportToCloudDrive = async () => {
    if (libraryBusy) return;
    setDriveBusy(true);
    try {
      const json = exportFullBackupJson();
      await shareTextAsFile(
        `spruce-backup-${new Date().toISOString().slice(0, 10)}.json`,
        json,
        'application/json',
        `Save Spruce Backup to ${driveLabel}`
      );
    } catch (err) {
      Alert.alert('Backup Error', err instanceof Error ? err.message : String(err));
    } finally {
      setDriveBusy(false);
    }
  };

  const handleRestoreFromCloudDrive = async () => {
    if (libraryBusy) return;
    await runBackupRestoreFlow((busy) => {
      setDriveBusy(busy);
      setRestoringBackup(busy);
    });
  };

  const backupFooter =
    Platform.OS === 'ios'
      ? 'Automatic iCloud Device Backup protects your Spruce library and your Spruce Credits recovery key if you lose or replace your iPhone. Downloaded audio/video files and temporary sync data are automatically excluded so backups stay tiny and reliable. This is for lost-phone backup & restore — not live multi-device sync.'
      : 'Automatic Google Auto Backup protects your Spruce library and your Spruce Credits recovery key if you lose or replace your Android phone. Downloaded audio/video files and temporary sync data are excluded so backups stay compact. This is for lost-phone backup & restore — not live multi-device sync.';

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 48 }, readableContent]}
    >
      {/* Four Downcast-style Cloud Backup Toggle Rows */}
      <GroupedSection
        title={`${providerLabel} Options`}
        footer={backupFooter}
        theme={theme}
      >
        {CATEGORY_META.map((cat, idx) => {
          const st = cloudBackup[cat.key];
          const isLast = idx === CATEGORY_META.length - 1;
          const statusLabel = !st.enabled
            ? 'Off'
            : st.lastBackedUpAt
              ? 'Up to date'
              : 'Pending first backup';

          return (
            <View
              key={cat.key}
              style={[
                styles.catRow,
                !isLast && {
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
            >
              <View style={styles.catLeft}>
                <Text style={[styles.catTitle, { color: theme.colors.text }]}>
                  {cat.title}
                </Text>
                <Text
                  style={[
                    styles.catStatus,
                    {
                      color: st.enabled
                        ? theme.colors.accent
                        : theme.colors.textTertiary,
                    },
                  ]}
                >
                  {statusLabel}
                </Text>
                <Text style={[styles.catDetail, { color: theme.colors.textSecondary }]}>
                  {cat.detail}
                </Text>
                <Text style={[styles.catMeta, { color: theme.colors.textTertiary }]}>
                  Last backed up: {formatBackupTimestamp(st.lastBackedUpAt)}
                </Text>
                <Text style={[styles.catMeta, { color: theme.colors.textTertiary }]}>
                  Last restored: {formatBackupTimestamp(st.lastRestoredAt)}
                </Text>
              </View>

              <Switch
                value={st.enabled}
                onValueChange={(v) => {
                  setCloudBackupCategoryEnabled(cat.key, v).catch(() => {});
                }}
                {...switchColors(theme, st.enabled)}
              />
            </View>
          );
        })}
      </GroupedSection>

      {/* Immediate OS Backup Snapshot Button */}
      <View style={styles.actionWrap}>
        <TouchableOpacity
          onPress={handleBackUpNow}
          disabled={backingUp}
          style={[
            styles.primaryBtn,
            {
              backgroundColor: anyEnabled ? theme.colors.accent : theme.colors.border,
            },
          ]}
        >
          {backingUp ? (
            <ActivityIndicator
              size="small"
              color={anyEnabled ? theme.colors.accentText : theme.colors.textTertiary}
            />
          ) : (
            <Ionicons
              name="cloud-upload-outline"
              size={19}
              color={anyEnabled ? theme.colors.accentText : theme.colors.textTertiary}
            />
          )}
          <Text
            chrome
            style={[
              styles.primaryBtnText,
              {
                color: anyEnabled
                  ? theme.colors.accentText
                  : theme.colors.textTertiary,
              },
            ]}
          >
            {backingUp ? 'Updating Backup…' : 'Back Up Now'}
          </Text>
        </TouchableOpacity>

        {snapshotInfo.exists ? (
          <Text style={[styles.snapshotNote, { color: theme.colors.textTertiary }]}>
            Recovery snapshot ready ({formatKilobytes(snapshotInfo.sizeBytes)}) • Media downloads excluded
          </Text>
        ) : null}
      </View>

      {snapshotInfo.exists ? (
        <GroupedSection title="Device Recovery Snapshot" theme={theme}>
          <SettingsRow
            icon="cloud-download-outline"
            title={`Restore from ${providerLabel}`}
            subtitle="Restore saved settings, shows, playlists, progress & Credits key"
            onPress={() => {
              if (backingUp || driveBusy) return;
              Alert.alert(
                `Restore from ${providerLabel}`,
                'Restore your Spruce library, settings, and Spruce Credits key from the saved device backup snapshot?',
                [
                  { text: 'Cancel', style: 'cancel' },
                  {
                    text: 'Restore',
                    onPress: async () => {
                      setBackingUp(true);
                      try {
                        const res = await restoreFromOsCloudBackup();
                        Alert.alert(
                          'Backup Restored',
                          `Restored ${res.podcastsRestored} podcast(s), ${res.playlistsRestored} playlist(s), and ${res.episodeStatesApplied} episode state(s).` +
                            skippedRestoreShowsNote(res.podcastsSkipped) +
                            (res.podcastsDeferred ? ' Waiting to restore ' + res.podcastsDeferred +
                              ' show(s). Try Restore again when online, or add the shows from their previews.' : '')
                        );
                      } catch (err) {
                        Alert.alert(
                          'Restore Error',
                          err instanceof Error ? err.message : String(err)
                        );
                      } finally {
                        setBackingUp(false);
                      }
                    },
                  },
                ]
              );
            }}
            isLast
            theme={theme}
          />
        </GroupedSection>
      ) : null}

      {/* 1-Tap Manual File Export / Restore to iCloud Drive or Google Drive */}
      <GroupedSection
        title={`Manual ${driveLabel} Copy`}
        footer={`Save a portable .json copy of your shows, playlists, progress, settings, and Recovery Key directly to ${driveLabel} or Files, or restore a previous backup file anytime. My Notes, Notes & Transcripts, and Credits history are backed up automatically via ${providerLabel}, not the manual .json file. Private feed passwords and device sync keys stay securely on this device.`}
        theme={theme}
      >
        <SettingsRow
          icon="cloud-upload-outline"
          title={`Back Up to ${driveLabel}`}
          subtitle="Export portable .json snapshot via system Files / Drive"
          onPress={handleExportToCloudDrive}
          disabled={libraryBusy}
          theme={theme}
        />
        <SettingsRow
          icon="cloud-download-outline"
          title={`Restore from ${driveLabel}`}
          subtitle={
            restoringBackup
              ? 'Restoring shows and progress. This can take a minute.'
              : 'Pick a saved Spruce .json backup file to restore'
          }
          rightElement={
            restoringBackup ? (
              <ActivityIndicator size="small" color={theme.colors.accent} />
            ) : undefined
          }
          onPress={handleRestoreFromCloudDrive}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* Live Multi-Device Sync Pointer */}
      <GroupedSection
        title="Sync Between Your Devices"
        footer="Use Device Sync to keep your phones and tablets in sync directly, with no server."
        theme={theme}
      >
        <SettingsRow
          icon="git-network-outline"
          title="Open Device Sync"
          value={settings.pearSync.enabled ? 'Active' : 'Configure'}
          onPress={() => router.push('/settings/sync')}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {driveBusy ? (
        <View style={styles.busyNote}>
          <ActivityIndicator size="small" color={theme.colors.accent} />
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  catRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 13,
    gap: 12,
  },
  catLeft: {
    flex: 1,
  },
  catTitle: {
    fontSize: 16,
    fontWeight: '600',
  },
  catStatus: {
    fontSize: 13,
    fontWeight: '600',
    marginTop: 2,
  },
  catDetail: {
    fontSize: 12,
    marginTop: 2,
  },
  catMeta: {
    fontSize: 11.5,
    marginTop: 2,
    fontVariant: ['tabular-nums'],
  },
  actionWrap: {
    paddingHorizontal: 16,
    marginTop: 18,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 44,
    paddingVertical: 8,
    borderRadius: 10,
  },
  primaryBtnText: {
    fontSize: 15.5,
    fontWeight: '700',
  },
  snapshotNote: {
    fontSize: 12,
    textAlign: 'center',
    marginTop: 8,
  },
  busyNote: {
    paddingTop: 12,
    alignItems: 'center',
  },
});

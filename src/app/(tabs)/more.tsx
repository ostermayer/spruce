import { subscribedShows } from '../../engine/library/hiddenShows';
import React, { useEffect, useMemo } from 'react';
import {
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../../components/ScaledText';
import { useContentAppFactor } from '../../theme/textSizeContext';
import { router, useIsFocused } from 'expo-router';
import { IMPORTED_MEDIA_PODCAST_ID, usePineStore } from '../../store/usePineStore';
import { useFocusGatedStore } from '../../components/focusGatedStore';
import { DownloadStatus } from '../../models/types';
import { getActiveStyleLabel, usePineTheme } from '../../theme/theme';
import { GroupedSection, SettingsRow } from '../../components/DowncastUI';
import { isAnyCloudBackupEnabled } from '../../engine/storage/cloudBackup';
import {
  formatUsdFromMicros,
  isPodcastExcludedFromNotes,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { APP_VERSION_LABEL } from '../../engine/utils/installedAppVersion';
import { formatFileSize } from '../../engine/utils/formatters';
import { useHorizontalSafeArea } from '../../components/safeLayout';
import { useDeviceFreeSpace } from '../../components/useDeviceFreeSpace';

const SHORTCUTS_TITLE = Platform.OS === 'ios' ? 'Siri Shortcuts' : 'Shortcuts';
const UNFINISHED_DOWNLOAD_STATUSES: ReadonlySet<DownloadStatus> = new Set([
  'queued',
  'downloading',
  'failed',
]);

/**
 * Exact Downcast `More` Tab (Screenshot 9):
 *  - Group 1: "Siri Shortcuts"
 *  - Group 2: "Settings", "Tools", "Device Sync", "Help & Feedback"
 *  - Centered Storage Summary footer: Podcasts, Episodes, Media & Data, Imported files, Available, Version
 */
export default function MoreTabScreen() {
  const isFocused = useIsFocused();
  const episodes = useFocusGatedStore(isFocused, (s) => s.episodes);
  const allPodcasts = useFocusGatedStore(isFocused, (s) => s.podcasts);
  const podcasts = useMemo(() => subscribedShows(allPodcasts), [allPodcasts]);
  const themePref = usePineStore((s) => s.settings.theme);
  const accentTint = usePineStore((s) => s.settings.accentTint);
  // Matches SettingsRow: while Text Size raises the text, the row's value sits under its title.
  const styleRaised = useContentAppFactor() > 1;
  const pearSyncEnabled = usePineStore((s) => s.settings.pearSync.enabled);
  const gpodderEnabled = usePineStore((s) => s.settings.gpodder.enabled);
  const gpodderServerType = usePineStore((s) => s.settings.gpodder.serverType);
  const cloudBackup = usePineStore((s) => s.settings.cloudBackup);
  const pearRuntime = usePineStore((s) => s.pearRuntime);
  const notesWallet = usePineNotesStore((s) => s.wallet);
  const notesExcludedFeedUrls = usePineNotesStore(
    (s) => s.preferences.excludedFeedUrls
  );
  const notesArchiveEnabled = usePineNotesStore(
    (s) => s.archivePreferences?.enabled ?? false
  );
  const notesInitialized = usePineNotesStore((s) => s.initialized);
  const initializeNotes = usePineNotesStore((s) => s.initializeNotes);
  const theme = usePineTheme();
  const sidePadding = useHorizontalSafeArea();

  const notesExcludedCount = useMemo(
    () =>
      podcasts.filter(
        (p) =>
          !p.isImportedMedia &&
          isPodcastExcludedFromNotes(p.feedUrl, notesExcludedFeedUrls)
      ).length,
    [podcasts, notesExcludedFeedUrls]
  );

  useEffect(() => {
    if (!notesInitialized) {
      initializeNotes().catch(() => {});
    }
  }, [notesInitialized, initializeNotes]);

  const summary = useMemo(() => {
    let mediaBytes = 0;
    let importedBytes = 0;
    let downloadedCount = 0;
    let unfinishedCount = 0;

    for (const ep of episodes) {
      if (UNFINISHED_DOWNLOAD_STATUSES.has(ep.downloadStatus)) unfinishedCount++;
      if (ep.downloadStatus === 'downloaded') {
        downloadedCount++;
        const sz = ep.fileSizeBytes || 0;
        if (ep.podcastId === IMPORTED_MEDIA_PODCAST_ID) {
          importedBytes += sz;
        } else {
          mediaBytes += sz;
        }
      }
    }

    return {
      podcastCount: podcasts.filter((p) => !p.isImportedMedia).length,
      episodeCount: downloadedCount,
      mediaBytes,
      importedBytes,
      unfinishedCount,
    };
  }, [episodes, podcasts]);

  const availableBytes = useDeviceFreeSpace({
    downloadedCount: summary.episodeCount,
    downloadedBytes: summary.mediaBytes + summary.importedBytes,
    unfinishedCount: summary.unfinishedCount,
  });

  const syncValue = useMemo(() => {
    if (!pearSyncEnabled) {
      if (!gpodderEnabled) return 'Off';
      return gpodderServerType === 'nextcloud' ? 'Nextcloud' : 'gPodder';
    }
    if (pearRuntime.status === 'connected') {
      return `${pearRuntime.peerCount} peer${pearRuntime.peerCount === 1 ? '' : 's'}`;
    }
    if (pearRuntime.status === 'searching' || pearRuntime.status === 'connecting') {
      return 'Searching…';
    }
    if (pearRuntime.status === 'unavailable') {
      return 'Unavailable';
    }
    return 'Disconnected';
  }, [pearSyncEnabled, gpodderEnabled, gpodderServerType, pearRuntime]);

  const cloudBackupValue = useMemo(() => {
    const cb = cloudBackup;
    if (!isAnyCloudBackupEnabled(cb)) return 'Off';
    const hasBackup =
      (cb.settings.enabled && cb.settings.lastBackedUpAt) ||
      (cb.episodes.enabled && cb.episodes.lastBackedUpAt) ||
      (cb.podcasts.enabled && cb.podcasts.lastBackedUpAt) ||
      (cb.playlists.enabled && cb.playlists.lastBackedUpAt);
    return hasBackup ? 'Up to date' : 'On';
  }, [cloudBackup]);

  const notesSummaryValue = useMemo(() => {
    const balance =
      notesWallet.balanceMicros > 0
        ? formatUsdFromMicros(notesWallet.balanceMicros)
        : notesWallet.creditKey
          ? '$0.00'
          : 'Add Credits';
    return notesExcludedCount > 0 ? `${balance} · ${notesExcludedCount} off` : balance;
  }, [notesWallet.balanceMicros, notesWallet.creditKey, notesExcludedCount]);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 48 }, sidePadding]}
    >
      <GroupedSection theme={theme}>
        <SettingsRow
          title={SHORTCUTS_TITLE}
          onPress={() => router.push('/settings/shortcuts')}
          isLast
          theme={theme}
        />
      </GroupedSection>

      <GroupedSection theme={theme}>
        <SettingsRow
          title="Appearance & Style"
          onPress={() => router.push('/settings/appearance')}
          showChevron
          rightElement={
            // Moved under the title while Text Size raises it: the label takes the full width.
            <View style={[styles.styleSwatchRow, styleRaised && styles.styleSwatchRowStacked]}>
              <View
                style={[
                  styles.styleMiniSwatch,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View
                  style={[
                    styles.styleMiniAccent,
                    { backgroundColor: theme.colors.accent },
                  ]}
                />
              </View>
              <Text
                numberOfLines={styleRaised ? 2 : 1}
                style={[styles.styleValueLabel, { color: theme.colors.textSecondary }]}
              >
                {getActiveStyleLabel(themePref, accentTint)}
              </Text>
            </View>
          }
          theme={theme}
        />
        <SettingsRow
          title="Settings"
          onPress={() => router.push('/settings/global')}
          theme={theme}
        />
        <SettingsRow
          title="Tools"
          onPress={() => router.push('/settings/tools')}
          theme={theme}
        />
        <SettingsRow
          title={Platform.OS === 'ios' ? 'iCloud Backup' : 'Google Backup'}
          value={cloudBackupValue}
          onPress={() => router.push('/settings/backup')}
          theme={theme}
        />
        <SettingsRow
          title="Device Sync"
          value={syncValue}
          onPress={() => router.push('/settings/sync')}
          theme={theme}
        />
        <SettingsRow
          title="Notes & Transcripts"
          value={notesSummaryValue}
          onPress={() => router.push('/settings/notes')}
          theme={theme}
        />
        <SettingsRow
          title="Credits & Spending"
          value={formatUsdFromMicros(notesWallet.balanceMicros)}
          onPress={() => router.push('/credits')}
          theme={theme}
        />
        <SettingsRow
          title="Archive"
          value={notesArchiveEnabled ? 'On' : 'Off'}
          onPress={() => router.push('/settings/archive')}
          theme={theme}
        />
        <SettingsRow
          title="Help & Feedback"
          onPress={() => router.push('/settings/about')}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* Subtle spruceapp.fm Web Site link */}
      <TouchableOpacity
        onPress={() => Linking.openURL('https://spruceapp.fm').catch(() => {})}
        style={styles.websiteLinkBtn}
        accessibilityRole="link"
        accessibilityLabel="Open spruceapp.fm website"
      >
        <Text style={[styles.websiteLinkText, { color: theme.colors.accent }]}>
          spruceapp.fm
        </Text>
      </TouchableOpacity>

      {/* Exact Downcast Storage Summary Footer (Screenshot 9) */}
      <View style={styles.storageBlock}>
        <Text style={[styles.storageHeading, { color: theme.colors.textSecondary }]}>
          Storage Summary
        </Text>
        <Text style={[styles.storagePrimary, { color: theme.colors.text }]}>
          Podcasts: {summary.podcastCount}, Downloaded: {summary.episodeCount}
        </Text>

        <View style={styles.storageGrid}>
          <View style={styles.storageRow}>
            <Text style={[styles.storageLabel, { color: theme.colors.textSecondary }]}>
              Media &amp; Data:
            </Text>
            <Text style={[styles.storageVal, { color: theme.colors.text }]}>
              {formatFileSize(summary.mediaBytes) || '0 bytes'}
            </Text>
          </View>
          <View style={styles.storageRow}>
            <Text style={[styles.storageLabel, { color: theme.colors.textSecondary }]}>
              Imported files:
            </Text>
            <Text style={[styles.storageVal, { color: theme.colors.text }]}>
              {formatFileSize(summary.importedBytes) || '0 bytes'}
            </Text>
          </View>
          {availableBytes > 0 ? (
            <View style={styles.storageRow}>
              <Text style={[styles.storageLabel, { color: theme.colors.textSecondary }]}>
                Available:
              </Text>
              <Text style={[styles.storageVal, { color: theme.colors.text }]}>
                {formatFileSize(availableBytes)}
              </Text>
            </View>
          ) : null}
        </View>

        <Text style={[styles.versionText, { color: theme.colors.textTertiary }]}>
          Spruce v{APP_VERSION_LABEL} • Free &amp; Open-Source
        </Text>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  styleSwatchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    maxWidth: 165,
  },
  styleSwatchRowStacked: {
    maxWidth: '100%',
  },
  styleMiniSwatch: {
    width: 22,
    height: 16,
    borderRadius: 5,
    borderWidth: 1,
    alignItems: 'flex-end',
    justifyContent: 'center',
    paddingRight: 2.5,
  },
  styleMiniAccent: {
    width: 9,
    height: 9,
    borderRadius: 5,
  },
  styleValueLabel: {
    fontSize: 16,
    flexShrink: 1,
  },
  websiteLinkBtn: {
    alignItems: 'center',
    paddingTop: 22,
    paddingBottom: 2,
  },
  websiteLinkText: {
    fontSize: 14,
    fontWeight: '600',
  },
  storageBlock: {
    alignItems: 'center',
    paddingTop: 18,
    paddingHorizontal: 24,
  },
  storageHeading: {
    fontSize: 15.5,
    fontWeight: '400',
  },
  storagePrimary: {
    fontSize: 15.5,
    fontWeight: '500',
    marginTop: 8,
  },
  storageGrid: {
    marginTop: 18,
    gap: 8,
    width: '100%',
    maxWidth: 270,
  },
  storageRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 8,
  },
  storageLabel: {
    fontSize: 15,
    textAlign: 'right',
    width: 130,
  },
  storageVal: {
    fontSize: 15,
    width: 110,
    fontVariant: ['tabular-nums'],
  },
  versionText: {
    fontSize: 13,
    marginTop: 24,
  },
});

import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import * as DocumentPicker from 'expo-document-picker';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { GroupedSection, SettingsRow } from '../../components/DowncastUI';
import {
  readTextFileFromUri,
  shareTextAsFile,
} from '../../engine/downloads/downloadManager';

/**
 * Exact Downcast `More → Tools` Screen:
 *  - Export / Import OPML Subscriptions
 *  - Import Local Audio / Video Media
 *  - Full Pine Backup / Restore (.json)
 *  - Storage & Offline Library, Listening Statistics, Cleanup actions
 */
export default function ToolsScreen() {
  const settings = usePineStore((s) => s.settings);
  const isRefreshingArtwork = usePineStore((s) => s.isRefreshingArtwork);
  const exportOpmlXml = usePineStore((s) => s.exportOpmlXml);
  const importOpmlXml = usePineStore((s) => s.importOpmlXml);
  const importLocalMediaFile = usePineStore((s) => s.importLocalMediaFile);
  const importMediaFromUrl = usePineStore((s) => s.importMediaFromUrl);
  const playEpisode = usePineStore((s) => s.playEpisode);
  const exportFullBackupJson = usePineStore((s) => s.exportFullBackupJson);
  const importFullBackupJson = usePineStore((s) => s.importFullBackupJson);
  const refreshAllArtwork = usePineStore((s) => s.refreshAllArtwork);
  const deleteAllPlayedDownloads = usePineStore((s) => s.deleteAllPlayedDownloads);
  const deleteAllDownloads = usePineStore((s) => s.deleteAllDownloads);
  const theme = usePineTheme(settings.theme);

  const [busyOpml, setBusyOpml] = useState(false);
  const [busyMedia, setBusyMedia] = useState(false);
  const [busyBackup, setBusyBackup] = useState(false);
  const [opmlProgress, setOpmlProgress] = useState<{ done: number; total: number } | null>(
    null
  );
  const [directMediaUrl, setDirectMediaUrl] = useState('');
  const [directMediaTitle, setDirectMediaTitle] = useState('');
  const [importingUrl, setImportingUrl] = useState(false);
  const [urlImportProgress, setUrlImportProgress] = useState(0);

  const handleExportOpml = async () => {
    if (busyOpml) return;
    setBusyOpml(true);
    try {
      const xml = exportOpmlXml();
      await shareTextAsFile(
        'spruce-subscriptions.opml',
        xml,
        'text/x-opml',
        'Export Spruce Subscriptions (OPML)'
      );
    } catch (err) {
      Alert.alert('Export Error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyOpml(false);
    }
  };

  const handleImportOpml = async () => {
    if (busyOpml) return;
    setBusyOpml(true);
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['text/xml', 'application/xml', 'text/x-opml', '*/*'],
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets?.[0]) return;
      setOpmlProgress(null);
      const xml = await readTextFileFromUri(picked.assets[0].uri);
      const res = await importOpmlXml(xml, (done, total) =>
        setOpmlProgress({ done, total })
      );
      Alert.alert(
        'OPML Import Complete',
        `Subscribed to ${res.imported} podcast(s). Skipped ${res.skipped} already subscribed, ${res.failed} failed.`
      );
    } catch (err) {
      Alert.alert('Import Error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyOpml(false);
      setOpmlProgress(null);
    }
  };

  const handleImportMedia = async () => {
    if (busyMedia) return;
    setBusyMedia(true);
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['audio/*', 'video/*'],
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets || picked.assets.length === 0) return;
      for (const asset of picked.assets) {
        await importLocalMediaFile({
          uri: asset.uri,
          name: asset.name,
          mimeType: asset.mimeType,
          size: asset.size,
        });
      }
      Alert.alert(
        'Media Imported',
        `Imported ${picked.assets.length} file(s) into Imported Media.`
      );
    } catch (err) {
      Alert.alert('Import Failed', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMedia(false);
    }
  };

  const handleImportMediaFromUrl = async () => {
    const trimmedUrl = directMediaUrl.trim();
    if (!trimmedUrl) {
      Alert.alert('Enter Media URL', 'Paste a direct link to an MP3, M4A, or MP4 file.');
      return;
    }
    setImportingUrl(true);
    setUrlImportProgress(0);
    try {
      const ep = await importMediaFromUrl({
        url: trimmedUrl,
        title: directMediaTitle.trim() || undefined,
        onProgress: (ratio) => setUrlImportProgress(ratio),
      });
      setDirectMediaUrl('');
      setDirectMediaTitle('');
      Alert.alert(
        'Media Downloaded',
        `"${ep.title}" has been added to Imported Media and is ready offline.`,
        [
          {
            text: 'Play Now',
            onPress: () => {
              playEpisode(ep.id)
                .then(() => router.push('/player'))
                .catch(() => {});
            },
          },
          { text: 'OK' },
        ]
      );
    } catch (err) {
      Alert.alert(
        'Download Failed',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setImportingUrl(false);
      setUrlImportProgress(0);
    }
  };

  const handleExportBackup = async () => {
    if (busyBackup) return;
    setBusyBackup(true);
    try {
      const json = exportFullBackupJson();
      await shareTextAsFile(
        `spruce-backup-${new Date().toISOString().slice(0, 10)}.json`,
        json,
        'application/json',
        'Export Full Spruce Backup'
      );
    } catch (err) {
      Alert.alert('Backup Error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyBackup(false);
    }
  };

  const handleImportBackup = async () => {
    if (busyBackup) return;
    setBusyBackup(true);
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['application/json', '*/*'],
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets?.[0]) return;
      const text = await readTextFileFromUri(picked.assets[0].uri);
      const res = await importFullBackupJson(text);
      Alert.alert(
        'Backup Restored',
        `Restored ${res.podcastsRestored} podcast(s) and ${res.playlistsRestored} playlist(s).`
      );
    } catch (err) {
      Alert.alert('Restore Error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyBackup(false);
    }
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={{ paddingBottom: 48 }}
    >
      <GroupedSection
        title="OPML Subscriptions"
        footer='You can also send OPML directly from Downcast via "Send to Application → Spruce".'
        theme={theme}
      >
        <SettingsRow
          title="Export Subscriptions (OPML)"
          onPress={handleExportOpml}
          theme={theme}
        />
        <SettingsRow
          title={
            busyOpml
              ? opmlProgress
                ? `Importing OPML (${opmlProgress.done}/${opmlProgress.total})…`
                : 'Importing OPML…'
              : 'Import Subscriptions (OPML)'
          }
          onPress={handleImportOpml}
          isLast
          theme={theme}
        />
      </GroupedSection>

      <GroupedSection
        title="Import Media"
        footer="Imported files and direct URL downloads appear in Imported Media with Voice Boost, Smart Speed, and bookmarks."
        theme={theme}
      >
        <SettingsRow
          title="Import Local Audio / Video Files"
          subtitle="MP3, M4A, M4B audiobooks, MP4 videos"
          onPress={handleImportMedia}
          theme={theme}
        />
        <View style={styles.urlImportBox}>
          <Text style={[styles.urlImportHeading, { color: theme.colors.text }]}>
            Download Audio / Video from URL
          </Text>
          <Text style={[styles.urlImportSub, { color: theme.colors.textSecondary }]}>
            Paste a direct MP3, M4A, AAC, WAV, OGG, or MP4 download link
          </Text>
          <TextInput
            value={directMediaUrl}
            onChangeText={setDirectMediaUrl}
            placeholder="https://example.com/talk.mp3"
            placeholderTextColor={theme.colors.textTertiary}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            editable={!importingUrl}
            style={[
              styles.urlInput,
              {
                color: theme.colors.text,
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
              },
            ]}
          />
          <TextInput
            value={directMediaTitle}
            onChangeText={setDirectMediaTitle}
            placeholder="Custom title (optional)"
            placeholderTextColor={theme.colors.textTertiary}
            editable={!importingUrl}
            style={[
              styles.urlInput,
              {
                marginTop: 8,
                color: theme.colors.text,
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
              },
            ]}
          />
          {importingUrl ? (
            <View
              style={[
                styles.progressTrack,
                { backgroundColor: theme.colors.border },
              ]}
            >
              <View
                style={[
                  styles.progressFill,
                  {
                    backgroundColor: theme.colors.accent,
                    width: `${Math.max(4, Math.round(urlImportProgress * 100))}%`,
                  },
                ]}
              />
            </View>
          ) : null}
          <TouchableOpacity
            onPress={handleImportMediaFromUrl}
            disabled={importingUrl || !directMediaUrl.trim()}
            style={[
              styles.downloadUrlBtn,
              {
                backgroundColor:
                  !importingUrl && directMediaUrl.trim()
                    ? theme.colors.accent
                    : theme.colors.border,
              },
            ]}
          >
            {importingUrl ? (
              <ActivityIndicator size="small" color={theme.colors.accentText} />
            ) : null}
            <Text
              style={[
                styles.downloadUrlBtnText,
                {
                  color:
                    !importingUrl && directMediaUrl.trim()
                      ? theme.colors.accentText
                      : theme.colors.textTertiary,
                },
              ]}
            >
              {importingUrl
                ? `Downloading… ${Math.round(urlImportProgress * 100)}%`
                : 'Download to Imported Media'}
            </Text>
          </TouchableOpacity>
        </View>
      </GroupedSection>

      <GroupedSection title="Full Backup & Restore" theme={theme}>
        <SettingsRow
          title="Export Full Spruce Backup (.json)"
          onPress={handleExportBackup}
          theme={theme}
        />
        <SettingsRow
          title="Restore From Backup (.json)"
          onPress={handleImportBackup}
          isLast
          theme={theme}
        />
      </GroupedSection>

      <GroupedSection title="Storage & Insights" theme={theme}>
        <SettingsRow
          title={
            isRefreshingArtwork
              ? 'Refreshing Podcast Artwork…'
              : 'Refresh All Podcast Artwork'
          }
          subtitle="Force-reloads show covers from RSS feeds & directories"
          showChevron={false}
          onPress={async () => {
            if (isRefreshingArtwork) return;
            try {
              const res = await refreshAllArtwork();
              Alert.alert(
                'Artwork Refreshed',
                `Checked ${res.refreshed} show(s) and updated ${res.updated} cover image URL(s).`
              );
            } catch (err) {
              Alert.alert(
                'Artwork Refresh Error',
                err instanceof Error ? err.message : String(err)
              );
            }
          }}
          theme={theme}
        />
        <SettingsRow
          title="Manage Offline Downloads & Storage"
          onPress={() => router.push('/storage')}
          theme={theme}
        />
        <SettingsRow
          title="Listening Statistics"
          onPress={() => router.push('/settings/stats')}
          theme={theme}
        />
        <SettingsRow
          title="Delete All Played Downloads"
          showChevron={false}
          onPress={() => {
            Alert.alert(
              'Delete Played Downloads',
              'Remove locally downloaded media files for played episodes? Starred, imported, and currently playing episodes are kept.',
              [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Delete Played',
                  style: 'destructive',
                  onPress: async () => {
                    const count = await deleteAllPlayedDownloads();
                    Alert.alert(
                      'Cleanup Complete',
                      `Removed ${count} played download(s).`
                    );
                  },
                },
              ]
            );
          }}
          theme={theme}
        />
        <SettingsRow
          title="Delete All Downloaded Episodes"
          destructive
          showChevron={false}
          isLast
          onPress={() => {
            Alert.alert(
              'Delete All Downloads',
              'Remove all locally downloaded podcast episodes? Subscriptions, imported files, and play progress are preserved.',
              [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Delete All',
                  style: 'destructive',
                  onPress: async () => {
                    const count = await deleteAllDownloads();
                    Alert.alert('Done', `Deleted ${count} file(s).`);
                  },
                },
              ]
            );
          }}
          theme={theme}
        />
      </GroupedSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  urlImportBox: {
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  urlImportHeading: {
    fontSize: 15,
    fontWeight: '600',
  },
  urlImportSub: {
    fontSize: 12.5,
    marginTop: 2,
    marginBottom: 10,
  },
  urlInput: {
    height: 40,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 11,
    fontSize: 14,
  },
  progressTrack: {
    height: 5,
    borderRadius: 3,
    overflow: 'hidden',
    marginTop: 10,
  },
  progressFill: {
    height: '100%',
    borderRadius: 3,
  },
  downloadUrlBtn: {
    marginTop: 10,
    height: 42,
    borderRadius: 9,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  downloadUrlBtnText: {
    fontSize: 14.5,
    fontWeight: '700',
  },
});

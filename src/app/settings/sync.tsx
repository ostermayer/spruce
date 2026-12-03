import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import * as DocumentPicker from 'expo-document-picker';
import { Ionicons } from '@expo/vector-icons';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import {
  GroupedSection,
  SegmentedBar,
  SettingsRow,
} from '../../components/DowncastUI';
import { GPodderServerType } from '../../models/types';
import {
  canonicalizeGPodderServerUrl,
  testGPodderConnection,
} from '../../engine/sync/gpodderSync';
import { SecureSecrets } from '../../engine/storage/secureSecrets';
import { formatPearPairingLink } from '../../engine/sync/pearSyncModel';
import {
  getCloudBackupProviderLabel,
  getCloudDriveLabel,
} from '../../engine/storage/cloudBackup';
import {
  readTextFileFromUri,
  shareTextAsFile,
} from '../../engine/downloads/downloadManager';

/**
 * Pine Sync & Backup Center:
 *  1. Primary: Pear / Holepunch Zero-Server P2P Sync (Hyperswarm + Hypercore Bare worklet)
 *  2. Universal OPML 2.0 Export / Import
 *  3. Full Pine JSON Backup / Restore
 *  4. Optional Secondary: gPodder / Nextcloud Podcast Sync (AntennaPod-compatible)
 */
export default function SyncBackupSettingsScreen() {
  const settings = usePineStore((s) => s.settings);
  const pearRuntime = usePineStore((s) => s.pearRuntime);
  const isSyncingGPodder = usePineStore((s) => s.isSyncingGPodder);

  const createPearSyncGroup = usePineStore((s) => s.createPearSyncGroup);
  const joinPearSyncGroup = usePineStore((s) => s.joinPearSyncGroup);
  const triggerPearSyncNow = usePineStore((s) => s.triggerPearSyncNow);
  const leavePearSyncGroup = usePineStore((s) => s.leavePearSyncGroup);
  const getPearSyncKeyForDisplay = usePineStore((s) => s.getPearSyncKeyForDisplay);

  const updateGlobalSettings = usePineStore((s) => s.updateGlobalSettings);
  const syncWithGPodder = usePineStore((s) => s.syncWithGPodder);
  const exportOpmlXml = usePineStore((s) => s.exportOpmlXml);
  const importOpmlXml = usePineStore((s) => s.importOpmlXml);
  const exportFullBackupJson = usePineStore((s) => s.exportFullBackupJson);
  const importFullBackupJson = usePineStore((s) => s.importFullBackupJson);

  const theme = usePineTheme(settings.theme);

  // Pear P2P state
  const [joinKeyInput, setJoinKeyInput] = useState('');
  const [pearBusy, setPearBusy] = useState(false);
  const [revealedLink, setRevealedLink] = useState<string | null>(null);

  // Optional gPodder / Nextcloud state
  const [showServerSync, setShowServerSync] = useState(settings.gpodder.enabled);
  const [serverType, setServerType] = useState<GPodderServerType>(
    settings.gpodder.serverType
  );
  const [serverUrl, setServerUrl] = useState(settings.gpodder.serverUrl);
  const [username, setUsername] = useState(settings.gpodder.username);
  const [password, setPassword] = useState('');
  const [deviceId, setDeviceId] = useState(settings.gpodder.deviceId);
  const [testingGPodder, setTestingGPodder] = useState(false);
  const [ioBusy, setIoBusy] = useState(false);

  // Sync local form state when backup restore changes settings
  useEffect(() => {
    setServerType(settings.gpodder.serverType);
    setServerUrl(settings.gpodder.serverUrl);
    setUsername(settings.gpodder.username);
    setDeviceId(settings.gpodder.deviceId);
    if (settings.gpodder.enabled) {
      setShowServerSync(true);
    }
  }, [
    settings.gpodder.serverType,
    settings.gpodder.serverUrl,
    settings.gpodder.username,
    settings.gpodder.deviceId,
    settings.gpodder.enabled,
  ]);

  // ── Pear / Holepunch P2P Actions ────────────────────────────────────────────
  const handleCreatePearGroup = async () => {
    if (pearBusy) return;
    setPearBusy(true);
    try {
      const { pairingLink } = await createPearSyncGroup();
      setRevealedLink(pairingLink);
      Alert.alert(
        'Pear P2P Sync Created',
        'Your private 256-bit Holepunch sync group is live! Share or copy the pairing link onto your other iPhone or Android device to sync directly peer-to-peer with zero servers.',
        [
          {
            text: 'Share Pairing Link',
            onPress: () =>
              Share.share({
                title: 'Spruce P2P Sync Pairing Link',
                message: pairingLink,
              }).catch(() => {}),
          },
          { text: 'Done' },
        ]
      );
    } catch (err) {
      Alert.alert('Pear Sync Error', err instanceof Error ? err.message : String(err));
    } finally {
      setPearBusy(false);
    }
  };

  const handleJoinPearGroup = async () => {
    if (pearBusy) return;
    const trimmed = joinKeyInput.trim();
    if (!trimmed) {
      Alert.alert(
        'Enter Pairing Link or Key',
        'Paste the spruce://pair?key=… link or 64-character sync key from your other device.'
      );
      return;
    }
    setPearBusy(true);
    try {
      await joinPearSyncGroup(trimmed);
      setJoinKeyInput('');
      setRevealedLink(null);
      Alert.alert(
        'Joined Pear P2P Group',
        'Connecting over Hyperswarm to sync subscriptions, playlists, bookmarks, and playback positions.'
      );
    } catch (err) {
      Alert.alert('Invalid Sync Key', err instanceof Error ? err.message : String(err));
    } finally {
      setPearBusy(false);
    }
  };

  const handleToggleRevealKey = async () => {
    if (revealedLink) {
      setRevealedLink(null);
      return;
    }
    const key = await getPearSyncKeyForDisplay();
    if (!key) {
      Alert.alert('Key Not Found', 'No Pear sync key is stored on this device.');
      return;
    }
    setRevealedLink(formatPearPairingLink(key));
  };

  const handleSharePairingLink = async () => {
    const key = await getPearSyncKeyForDisplay();
    if (!key) {
      Alert.alert('Key Not Found', 'No Pear sync key is stored on this device.');
      return;
    }
    const link = formatPearPairingLink(key);
    Share.share({
      title: 'Spruce P2P Sync Pairing Link',
      message: link,
    }).catch(() => {});
  };

  const handleTriggerPearSync = async () => {
    if (pearBusy) return;
    setPearBusy(true);
    try {
      await triggerPearSyncNow();
      const peers = usePineStore.getState().pearRuntime.peerCount;
      Alert.alert(
        peers > 0 ? 'P2P Sync Sent' : 'Sync Queued',
        peers > 0
          ? `Shared latest library snapshot with ${peers} connected peer${peers === 1 ? '' : 's'}.`
          : 'No peers are currently connected. Your latest changes will sync automatically when another device comes online.'
      );
    } catch (err) {
      Alert.alert('Pear Sync Error', err instanceof Error ? err.message : String(err));
    } finally {
      setPearBusy(false);
    }
  };

  const handleLeavePearGroup = () => {
    Alert.alert(
      'Leave Pear P2P Sync Group',
      'Disconnect this device from the P2P swarm and delete the local sync key? Your podcasts and episodes stay intact on this phone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Leave Group',
          style: 'destructive',
          onPress: async () => {
            setPearBusy(true);
            try {
              await leavePearSyncGroup();
              setRevealedLink(null);
            } finally {
              setPearBusy(false);
            }
          },
        },
      ]
    );
  };

  // ── Optional gPodder / Nextcloud Actions ────────────────────────────────────
  const isSameSavedGPodderIdentity = (nextUrl: string, nextUser: string): boolean => {
    const live = usePineStore.getState().settings.gpodder;
    return (
      canonicalizeGPodderServerUrl(nextUrl) ===
        canonicalizeGPodderServerUrl(live.serverUrl) &&
      nextUser.trim() === (live.username || '').trim()
    );
  };

  const persistGPodderFields = async (opts?: {
    enabledOverride?: boolean;
    serverType?: GPodderServerType;
    serverUrl?: string;
  }) => {
    const live = usePineStore.getState().settings.gpodder;
    const effectiveType = opts?.serverType ?? serverType;
    const rawUrl = opts?.serverUrl !== undefined ? opts.serverUrl : serverUrl;
    const nextUrl =
      rawUrl.trim() || (effectiveType === 'gpodder' ? 'https://gpodder.net' : '');
    const nextUser = username.trim();
    const sameIdentity = isSameSavedGPodderIdentity(nextUrl, nextUser);

    let hasPassword = sameIdentity ? live.hasPassword : false;
    if (password.length > 0) {
      await SecureSecrets.setGPodderPassword(password);
      setPassword('');
      hasPassword = true;
    }

    await updateGlobalSettings({
      gpodder: {
        ...live,
        enabled: hasPassword ? (opts?.enabledOverride ?? live.enabled) : false,
        serverType: effectiveType,
        serverUrl: nextUrl,
        username: nextUser,
        hasPassword,
        deviceId: deviceId.trim() || live.deviceId,
        ...(!sameIdentity
          ? {
              lastSyncedAt: null,
              lastSubscriptionsTimestamp: 0,
              lastActionsTimestamp: 0,
            }
          : {}),
      },
    });
  };

  const handleTestGPodder = async () => {
    setTestingGPodder(true);
    try {
      const nextUrl =
        serverUrl.trim() || (serverType === 'gpodder' ? 'https://gpodder.net' : '');
      const nextUser = username.trim();
      const sameIdentity = isSameSavedGPodderIdentity(nextUrl, nextUser);

      if (password.length === 0 && !sameIdentity) {
        Alert.alert(
          'Password Required',
          'Server URL or username changed. Enter the password for this account before testing.'
        );
        return;
      }

      const effectivePassword =
        password.length > 0
          ? password
          : sameIdentity
            ? (await SecureSecrets.getGPodderPassword()) ?? ''
            : '';
      const live = usePineStore.getState().settings.gpodder;
      const cfg = {
        ...live,
        serverType,
        serverUrl: nextUrl,
        username: nextUser,
        deviceId: deviceId.trim() || live.deviceId,
      };
      // Test BEFORE enabling sync
      const res = await testGPodderConnection(cfg, effectivePassword);
      if (res.ok) {
        await persistGPodderFields();
      }
      Alert.alert(res.ok ? 'Connection Successful' : 'Connection Failed', res.message);
    } finally {
      setTestingGPodder(false);
    }
  };

  const handleGPodderSyncNow = async () => {
    const nextUrl =
      serverUrl.trim() || (serverType === 'gpodder' ? 'https://gpodder.net' : '');
    const nextUser = username.trim();
    if (!nextUrl) {
      Alert.alert('Server URL Required', 'Enter your server URL before syncing.');
      return;
    }
    if (password.length === 0 && !isSameSavedGPodderIdentity(nextUrl, nextUser)) {
      Alert.alert(
        'Password Required',
        'Server URL or username changed. Enter the password for this account before syncing.'
      );
      return;
    }
    await persistGPodderFields();
    try {
      const res = await syncWithGPodder({ allowManual: true });
      if (!usePineStore.getState().settings.gpodder.enabled) {
        await persistGPodderFields({ enabledOverride: true });
      }
      Alert.alert(
        'Sync Complete',
        `Added ${res.added} show(s), removed ${res.removed} show(s), updated ${res.actionsApplied} episode playback state(s).`
      );
    } catch (err) {
      Alert.alert('Sync Failed', err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearGPodderPassword = async () => {
    await SecureSecrets.setGPodderPassword(undefined);
    setPassword('');
    const live = usePineStore.getState().settings.gpodder;
    await updateGlobalSettings({
      gpodder: {
        ...live,
        enabled: false,
        hasPassword: false,
      },
    });
    Alert.alert(
      'Password Cleared',
      'Stored gPodder / Nextcloud password removed from this device.'
    );
  };

  // ── OPML & Backup Actions ───────────────────────────────────────────────────
  const handleExportOpml = async () => {
    if (ioBusy) return;
    setIoBusy(true);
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
      setIoBusy(false);
    }
  };

  const handleImportOpmlFile = async () => {
    if (ioBusy) return;
    setIoBusy(true);
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['text/xml', 'application/xml', '*/*'],
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets?.[0]) return;
      const xml = await readTextFileFromUri(picked.assets[0].uri);
      const res = await importOpmlXml(xml);
      Alert.alert(
        'OPML Imported',
        `Added ${res.imported} show(s), skipped ${res.skipped}, failed ${res.failed}.`
      );
    } catch (err) {
      Alert.alert('Import Error', err instanceof Error ? err.message : String(err));
    } finally {
      setIoBusy(false);
    }
  };

  const handleExportBackup = async () => {
    if (ioBusy) return;
    setIoBusy(true);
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
      setIoBusy(false);
    }
  };

  const handleImportBackup = async () => {
    if (ioBusy) return;
    setIoBusy(true);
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
        `Restored ${res.podcastsRestored} podcast(s), ${res.playlistsRestored} playlist(s), settings, and episode playback positions.`
      );
    } catch (err) {
      Alert.alert('Restore Error', err instanceof Error ? err.message : String(err));
    } finally {
      setIoBusy(false);
    }
  };

  const pearStatusLabel = (() => {
    if (!settings.pearSync.enabled) return 'Not paired';
    if (pearRuntime.lastError) return pearRuntime.lastError;
    switch (pearRuntime.status) {
      case 'connected':
        return `Connected (${pearRuntime.peerCount} peer${pearRuntime.peerCount === 1 ? '' : 's'})`;
      case 'searching':
        return 'Searching Hyperswarm DHT for your other devices…';
      case 'connecting':
        return 'Starting Holepunch Bare worklet…';
      case 'unavailable':
        return 'Native dev build required for Bare P2P worklet';
      default:
        return 'Idle';
    }
  })();

  const pearDotColor =
    pearRuntime.status === 'connected'
      ? theme.colors.accent
      : pearRuntime.status === 'searching' || pearRuntime.status === 'connecting'
        ? theme.colors.warning
        : pearRuntime.lastError || pearRuntime.status === 'unavailable'
          ? theme.colors.destructive
          : theme.colors.textTertiary;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={{ paddingBottom: 48 }}
    >
      {/* ── PRIMARY: PEAR / HOLEPUNCH ZERO-SERVER P2P SYNC ─────────────────── */}
      <GroupedSection
        title="Pear / Holepunch P2P Sync (Zero Server)"
        footer="Direct end-to-end encrypted phone-to-phone sync powered by Holepunch Hyperswarm & Hypercore (docs.pears.com). No cloud account, subscription, or Nextcloud server required — syncs podcasts, Smart Playlists, bookmarks, and playback positions across iOS & Android."
        theme={theme}
      >
        <View
          style={[
            styles.pearStatusCard,
            { borderBottomColor: theme.colors.separator },
          ]}
        >
          <View style={[styles.statusDot, { backgroundColor: pearDotColor }]} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.pearStatusTitle, { color: theme.colors.text }]}>
              {settings.pearSync.enabled ? 'Pear P2P Swarm Active' : 'Zero-Server P2P Sync'}
            </Text>
            <Text style={[styles.pearStatusSub, { color: theme.colors.textSecondary }]}>
              {pearStatusLabel}
            </Text>
            {settings.pearSync.lastSyncedAt ? (
              <Text style={[styles.pearMeta, { color: theme.colors.textTertiary }]}>
                Last peer sync: {new Date(settings.pearSync.lastSyncedAt).toLocaleString()}
              </Text>
            ) : null}
          </View>
          <Ionicons
            name="git-network-outline"
            size={22}
            color={settings.pearSync.enabled ? theme.colors.accent : theme.colors.textTertiary}
          />
        </View>

        {!settings.pearSync.enabled ? (
          <View style={{ padding: 14, gap: 12 }}>
            <TouchableOpacity
              onPress={handleCreatePearGroup}
              disabled={pearBusy}
              style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
            >
              {pearBusy ? (
                <ActivityIndicator size="small" color={theme.colors.accentText} />
              ) : (
                <Ionicons name="add-circle-outline" size={19} color={theme.colors.accentText} />
              )}
              <Text style={[styles.primaryBtnText, { color: theme.colors.accentText }]}>
                Create New P2P Sync Group
              </Text>
            </TouchableOpacity>

            <View
              style={[
                styles.dividerRow,
                { borderTopColor: theme.colors.separator },
              ]}
            >
              <Text style={[styles.fieldLabel, { color: theme.colors.textSecondary }]}>
                OR JOIN AN EXISTING DEVICE
              </Text>
              <TextInput
                value={joinKeyInput}
                onChangeText={setJoinKeyInput}
                placeholder="Paste spruce://pair?key=… or 64-char hex sync key"
                placeholderTextColor={theme.colors.textTertiary}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.joinInput,
                  {
                    color: theme.colors.text,
                    backgroundColor: theme.colors.surfaceElevated,
                    borderColor: theme.colors.border,
                  },
                ]}
              />
              <TouchableOpacity
                onPress={handleJoinPearGroup}
                disabled={pearBusy || !joinKeyInput.trim()}
                style={[
                  styles.secondaryBtn,
                  {
                    backgroundColor: theme.colors.accentSubtle,
                    borderColor: theme.colors.border,
                    opacity: joinKeyInput.trim() ? 1 : 0.6,
                  },
                ]}
              >
                <Ionicons name="link-outline" size={18} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.accent, fontWeight: '700', fontSize: 14 }}>
                  Join P2P Sync Group
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : (
          <>
            {revealedLink ? (
              <View
                style={[
                  styles.keyRevealBox,
                  {
                    backgroundColor: theme.colors.accentSubtle,
                    borderBottomColor: theme.colors.separator,
                  },
                ]}
              >
                <Text style={[styles.fieldLabel, { color: theme.colors.accent }]}>
                  PRIVATE PAIRING LINK (KEEP SECRET)
                </Text>
                <Text
                  selectable
                  style={{
                    color: theme.colors.text,
                    fontSize: 12,
                    fontFamily: 'Courier',
                    marginTop: 4,
                  }}
                >
                  {revealedLink}
                </Text>
              </View>
            ) : null}

            <SettingsRow
              icon="sync-outline"
              title={pearBusy ? 'Syncing with Peers…' : 'Sync with Connected Peers Now'}
              subtitle={`Device ID: ${settings.pearSync.deviceId}`}
              onPress={handleTriggerPearSync}
              theme={theme}
            />
            <SettingsRow
              icon="eye-outline"
              title={revealedLink ? 'Hide Pairing Link' : 'Reveal Pairing Link'}
              subtitle="Display your private sync key on screen to copy"
              onPress={handleToggleRevealKey}
              showChevron={false}
              theme={theme}
            />
            <SettingsRow
              icon="share-outline"
              title="Share Pairing Link"
              subtitle="Send pairing link to another iPhone or Android running Spruce"
              onPress={handleSharePairingLink}
              theme={theme}
            />
            <SettingsRow
              icon="exit-outline"
              title="Leave P2P Sync Group"
              destructive
              showChevron={false}
              onPress={handleLeavePearGroup}
              isLast
              theme={theme}
            />
          </>
        )}
      </GroupedSection>

      {/* ── CLOUD BACKUP (iCLOUD / GOOGLE PLAY AUTO BACKUP — LOST-PHONE RECOVERY) ── */}
      <GroupedSection
        title={`Cloud Backup (${getCloudBackupProviderLabel()})`}
        footer="Automatic lost-phone backup & new-phone recovery (Settings, Episodes, Podcasts & Playlists). Large downloaded media files stay excluded. For live multi-device sync, use Pear P2P Sync above."
        theme={theme}
      >
        <SettingsRow
          icon="cloud-done-outline"
          title={getCloudBackupProviderLabel()}
          subtitle="Configure Settings, Episodes, Podcasts & Playlists backup"
          value={
            [
              settings.cloudBackup.settings.enabled,
              settings.cloudBackup.episodes.enabled,
              settings.cloudBackup.podcasts.enabled,
              settings.cloudBackup.playlists.enabled,
            ].filter(Boolean).length > 0
              ? `${
                  [
                    settings.cloudBackup.settings.enabled,
                    settings.cloudBackup.episodes.enabled,
                    settings.cloudBackup.podcasts.enabled,
                    settings.cloudBackup.playlists.enabled,
                  ].filter(Boolean).length
                }/4 On`
              : 'Off'
          }
          onPress={() => router.push('/settings/backup')}
          theme={theme}
        />
        <SettingsRow
          icon="cloud-upload-outline"
          title={`Back Up to ${getCloudDriveLabel()}`}
          subtitle="Export portable .json snapshot via Files / Drive"
          onPress={handleExportBackup}
          theme={theme}
        />
        <SettingsRow
          icon="cloud-download-outline"
          title={`Restore from ${getCloudDriveLabel()}`}
          subtitle="Import a Spruce .json backup from Files / Drive"
          onPress={handleImportBackup}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* ── OPML SUBSCRIPTIONS ─────────────────────────────────────────────── */}
      <GroupedSection
        title="OPML Subscriptions"
        footer="Universal OPML 2.0 format supported by Downcast, AntennaPod, Overcast, Pocket Casts, and Apple Podcasts."
        theme={theme}
      >
        <SettingsRow
          icon="share-outline"
          title="Export Subscriptions (OPML)"
          subtitle="Share or save your podcast feed list as .opml"
          onPress={handleExportOpml}
          theme={theme}
        />
        <SettingsRow
          icon="download-outline"
          title="Import Subscriptions (OPML)"
          subtitle="Load feeds from an .opml or .xml file"
          onPress={handleImportOpmlFile}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* ── FULL PINE JSON BACKUP ──────────────────────────────────────────── */}
      <GroupedSection
        title="Full Spruce Backup & Restore"
        footer="Exports your subscriptions, custom Smart Playlists, per-podcast overrides, bookmarks, playback positions, and preferences as JSON (passwords & P2P keys stay stored securely on this device)."
        theme={theme}
      >
        <SettingsRow
          icon="archive-outline"
          title="Export Full Backup (.json)"
          onPress={handleExportBackup}
          theme={theme}
        />
        <SettingsRow
          icon="refresh-circle-outline"
          title="Restore From Backup (.json)"
          onPress={handleImportBackup}
          isLast
          theme={theme}
        />
      </GroupedSection>

      {/* ── OPTIONAL SECONDARY: GPODDER / NEXTCLOUD SERVER SYNC ────────────── */}
      <GroupedSection
        title="Optional Server Sync (gPodder / Nextcloud)"
        footer="Only needed if you want to sync Spruce with AntennaPod or an existing gpodder.net / self-hosted Nextcloud GPodderSync server. Most users should use Pear P2P Sync above."
        theme={theme}
      >
        <SettingsRow
          icon="server-outline"
          title="Configure gPodder / Nextcloud"
          value={settings.gpodder.enabled ? 'Active' : showServerSync ? 'Hide' : 'Optional'}
          onPress={() => setShowServerSync((v) => !v)}
          isLast={!showServerSync}
          theme={theme}
        />

        {showServerSync ? (
          <>
            <SettingsRow
              icon="sync-outline"
              title="Enable Server Sync"
              switchValue={settings.gpodder.enabled}
              onSwitchChange={(v) => {
                if (v) {
                  if (serverType === 'nextcloud' && !serverUrl.trim()) {
                    Alert.alert(
                      'Server URL Required',
                      'Enter your Nextcloud server URL before enabling server sync.'
                    );
                    return;
                  }
                  if (password.length === 0 && !settings.gpodder.hasPassword) {
                    Alert.alert(
                      'Password Required',
                      'Enter your gPodder or Nextcloud app password before enabling server sync.'
                    );
                    return;
                  }
                }
                persistGPodderFields({ enabledOverride: v }).catch(() => {});
              }}
              theme={theme}
            />

            <View style={[styles.fieldRow, { borderBottomColor: theme.colors.separator }]}>
              <Text style={[styles.fieldLabel, { color: theme.colors.textSecondary }]}>
                Server Type
              </Text>
              <View style={{ marginTop: 4 }}>
                <SegmentedBar<GPodderServerType>
                  value={serverType}
                  onChange={(t) => {
                    setServerType(t);
                    const curUrl = serverUrl.trim();
                    let nextUrl = curUrl;
                    if (t === 'nextcloud' && curUrl === 'https://gpodder.net') {
                      nextUrl = '';
                      setServerUrl('');
                    } else if (t === 'gpodder' && !curUrl) {
                      nextUrl = 'https://gpodder.net';
                      setServerUrl(nextUrl);
                    }
                    persistGPodderFields({ serverType: t, serverUrl: nextUrl }).catch(
                      () => {}
                    );
                  }}
                  theme={theme}
                  options={[
                    { value: 'gpodder', label: 'gPodder v2' },
                    { value: 'nextcloud', label: 'Nextcloud GPodderSync' },
                  ]}
                />
              </View>
            </View>

            <View style={[styles.fieldRow, { borderBottomColor: theme.colors.separator }]}>
              <Text style={[styles.fieldLabel, { color: theme.colors.textSecondary }]}>
                Server URL (HTTPS Required)
              </Text>
              <TextInput
                value={serverUrl}
                onChangeText={setServerUrl}
                onBlur={() => persistGPodderFields().catch(() => {})}
                placeholder={
                  serverType === 'nextcloud'
                    ? 'https://cloud.example.com/index.php/apps/gpoddersync'
                    : 'https://gpodder.net'
                }
                placeholderTextColor={theme.colors.textTertiary}
                autoCapitalize="none"
                autoCorrect={false}
                style={[styles.input, { color: theme.colors.text }]}
              />
            </View>

            <View style={[styles.fieldRow, { borderBottomColor: theme.colors.separator }]}>
              <Text style={[styles.fieldLabel, { color: theme.colors.textSecondary }]}>
                Username
              </Text>
              <TextInput
                value={username}
                onChangeText={setUsername}
                onBlur={() => persistGPodderFields().catch(() => {})}
                placeholder="Username"
                placeholderTextColor={theme.colors.textTertiary}
                autoCapitalize="none"
                autoCorrect={false}
                style={[styles.input, { color: theme.colors.text }]}
              />
            </View>

            <View style={[styles.fieldRow, { borderBottomColor: theme.colors.separator }]}>
              <Text style={[styles.fieldLabel, { color: theme.colors.textSecondary }]}>
                Password / App Password (Stored securely on this device)
              </Text>
              <TextInput
                value={password}
                onChangeText={setPassword}
                onBlur={() => persistGPodderFields().catch(() => {})}
                placeholder={
                  settings.gpodder.hasPassword
                    ? 'Stored securely on this device (enter new to update)'
                    : 'Password or Nextcloud App Password'
                }
                placeholderTextColor={theme.colors.textTertiary}
                secureTextEntry
                autoCapitalize="none"
                style={[styles.input, { color: theme.colors.text }]}
              />
            </View>

            <View style={[styles.fieldRow, { borderBottomColor: theme.colors.separator }]}>
              <Text style={[styles.fieldLabel, { color: theme.colors.textSecondary }]}>
                Device ID
              </Text>
              <TextInput
                value={deviceId}
                onChangeText={setDeviceId}
                onBlur={() => persistGPodderFields().catch(() => {})}
                placeholder="spruce-device-id"
                placeholderTextColor={theme.colors.textTertiary}
                autoCapitalize="none"
                autoCorrect={false}
                style={[styles.input, { color: theme.colors.text }]}
              />
            </View>

            <View style={styles.btnRow}>
              <TouchableOpacity
                onPress={handleTestGPodder}
                disabled={testingGPodder}
                style={[
                  styles.halfBtn,
                  {
                    backgroundColor: theme.colors.accentSubtle,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                {testingGPodder ? (
                  <ActivityIndicator size="small" color={theme.colors.accent} />
                ) : (
                  <Text style={{ color: theme.colors.accent, fontWeight: '600' }}>
                    Test Connection
                  </Text>
                )}
              </TouchableOpacity>

              <TouchableOpacity
                onPress={handleGPodderSyncNow}
                disabled={isSyncingGPodder}
                style={[styles.halfBtn, { backgroundColor: theme.colors.accent }]}
              >
                {isSyncingGPodder ? (
                  <ActivityIndicator size="small" color={theme.colors.accentText} />
                ) : (
                  <Text style={{ color: theme.colors.accentText, fontWeight: '700' }}>
                    Sync Now
                  </Text>
                )}
              </TouchableOpacity>
            </View>

            {settings.gpodder.hasPassword ? (
              <SettingsRow
                icon="key-outline"
                title="Clear Stored Server Password"
                destructive
                showChevron={false}
                onPress={handleClearGPodderPassword}
                isLast
                theme={theme}
              />
            ) : null}

            {settings.gpodder.lastSyncedAt ? (
              <Text
                style={{
                  fontSize: 12,
                  color: theme.colors.textTertiary,
                  textAlign: 'center',
                  paddingBottom: 10,
                }}
              >
                Last synced: {new Date(settings.gpodder.lastSyncedAt).toLocaleString()}
              </Text>
            ) : null}
          </>
        ) : null}
      </GroupedSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  pearStatusCard: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  statusDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  pearStatusTitle: { fontSize: 15, fontWeight: '700' },
  pearStatusSub: { fontSize: 12.5, marginTop: 2 },
  pearMeta: { fontSize: 11.5, marginTop: 3 },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 44,
    borderRadius: 10,
  },
  primaryBtnText: { fontSize: 15, fontWeight: '700' },
  dividerRow: {
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  joinInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 10,
    height: 40,
    fontSize: 13.5,
  },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 40,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
  keyRevealBox: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  fieldRow: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  fieldLabel: { fontSize: 12, fontWeight: '600', marginBottom: 4 },
  input: { fontSize: 14.5, paddingVertical: 4 },
  btnRow: {
    flexDirection: 'row',
    gap: 10,
    padding: 12,
  },
  halfBtn: {
    flex: 1,
    height: 40,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

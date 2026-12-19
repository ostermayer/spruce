import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  Share,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text, TextInput } from '../../components/ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { usePineStore } from '../../store/usePineStore';
import { PINE_MONO_FONT, usePineTheme } from '../../theme/theme';
import {
  GroupedSection,
  SegmentedBar,
  SettingsRow,
} from '../../components/DowncastUI';
import { GPodderServerType } from '../../models/types';
import { testGPodderConnection } from '../../engine/sync/gpodderSync';
import {
  bindGPodderSecret,
  GPodderIdentity,
  isSameGPodderIdentity,
  resolveGPodderCredential,
  unlockGPodderSecret,
} from '../../engine/sync/gpodderCredentials';
import { SecureSecrets } from '../../engine/storage/secureSecrets';
import { formatPearPairingLink } from '../../engine/sync/pearSyncModel';
import {
  deviceSyncStatusLabel,
  plainDeviceSyncError,
} from '../../engine/sync/deviceSyncCopy';
import { useReadableContentStyle } from '../../components/safeLayout';

const PAIRING_LINK_SHARE_TITLE = 'Spruce pairing link';
const NO_PAIRING_LINK_TITLE = 'No Pairing Link';
const NO_PAIRING_LINK_MESSAGE =
  'This device has no pairing link saved. Stop syncing this device, then set it up again.';
// Saving or reading the account fails only in this device's storage, whose errors are technical.
const GPODDER_STORAGE_ERROR = "Couldn't read or save your sync account on this device. Try again.";
// Leaving fails only when this device can't save the change; the error text is technical.
const STOP_SYNC_FAILED_MESSAGE = "This device couldn't save the change. Try again.";

/**
 * Device Sync (More → Device Sync): keeps this phone in step with the user's other devices.
 *  1. Primary: direct, end-to-end encrypted sync (Pear / Holepunch, no server)
 *  2. Optional: gPodder / Nextcloud server sync (AntennaPod-compatible)
 * Backups and OPML live in More → iCloud Backup and More → Tools.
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

  const theme = usePineTheme(settings.theme);
  const readableContent = useReadableContentStyle();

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

  // Sync local form state when backup restore changes settings
  const saved = settings.gpodder;
  const [formSource, setFormSource] = useState(saved);
  if (
    formSource.serverType !== saved.serverType ||
    formSource.serverUrl !== saved.serverUrl ||
    formSource.username !== saved.username ||
    formSource.deviceId !== saved.deviceId ||
    formSource.enabled !== saved.enabled
  ) {
    setFormSource(saved);
    setServerType(saved.serverType);
    setServerUrl(saved.serverUrl);
    setUsername(saved.username);
    setDeviceId(saved.deviceId);
    if (saved.enabled) {
      setShowServerSync(true);
    }
  }

  // ── Pear / Holepunch P2P Actions ────────────────────────────────────────────
  const handleCreatePearGroup = async () => {
    if (pearBusy) return;
    setPearBusy(true);
    try {
      const { pairingLink } = await createPearSyncGroup();
      setRevealedLink(pairingLink);
      Alert.alert(
        'Device Sync Is On',
        'Send the pairing link to your other device. In Spruce there, open More → Device Sync, paste the link, and tap Join Another Device.',
        [
          {
            text: 'Share Pairing Link',
            onPress: () =>
              Share.share({
                title: PAIRING_LINK_SHARE_TITLE,
                message: pairingLink,
              }).catch(() => {}),
          },
          { text: 'Done' },
        ]
      );
    } catch (err) {
      Alert.alert("Couldn't Set Up Device Sync", plainDeviceSyncError(err));
    } finally {
      setPearBusy(false);
    }
  };

  const handleJoinPearGroup = async () => {
    if (pearBusy) return;
    const trimmed = joinKeyInput.trim();
    if (!trimmed) {
      Alert.alert('Paste a Pairing Link', 'Paste the pairing link from your other device.');
      return;
    }
    setPearBusy(true);
    try {
      await joinPearSyncGroup(trimmed);
      setJoinKeyInput('');
      setRevealedLink(null);
      Alert.alert(
        'Device Sync Is On',
        'Your shows, playlists, bookmarks and positions sync when your other device is online.'
      );
    } catch (err) {
      Alert.alert("Couldn't Join", plainDeviceSyncError(err));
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
      Alert.alert(NO_PAIRING_LINK_TITLE, NO_PAIRING_LINK_MESSAGE);
      return;
    }
    setRevealedLink(formatPearPairingLink(key));
  };

  const handleSharePairingLink = async () => {
    const key = await getPearSyncKeyForDisplay();
    if (!key) {
      Alert.alert(NO_PAIRING_LINK_TITLE, NO_PAIRING_LINK_MESSAGE);
      return;
    }
    const link = formatPearPairingLink(key);
    Share.share({
      title: PAIRING_LINK_SHARE_TITLE,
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
        peers > 0 ? 'Synced' : 'Waiting for Your Other Devices',
        peers > 0
          ? `Sent your latest changes to ${peers} other device${peers === 1 ? '' : 's'}.`
          : 'No other device is online right now. Your changes sync when one comes online.'
      );
    } catch (err) {
      Alert.alert('Sync Failed', plainDeviceSyncError(err));
    } finally {
      setPearBusy(false);
    }
  };

  const handleLeavePearGroup = () => {
    Alert.alert(
      'Stop Syncing This Device?',
      'This device stops syncing and forgets its pairing link. Your shows and episodes stay on this device.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Stop Syncing',
          style: 'destructive',
          onPress: async () => {
            setPearBusy(true);
            try {
              await leavePearSyncGroup();
              setRevealedLink(null);
            } catch {
              Alert.alert("Couldn't Stop Syncing", STOP_SYNC_FAILED_MESSAGE);
            } finally {
              setPearBusy(false);
            }
          },
        },
      ]
    );
  };

  // ── Optional gPodder / Nextcloud Actions ────────────────────────────────────
  const formIdentity = (type: GPodderServerType, rawUrl: string): GPodderIdentity => ({
    serverUrl: rawUrl.trim() || (type === 'gpodder' ? 'https://gpodder.net' : ''),
    username: username.trim(),
  });

  /** Which password this form may use; a saved one never goes to another server or user. */
  const credentialFor = (identity: GPodderIdentity) =>
    resolveGPodderCredential({
      saved: usePineStore.getState().settings.gpodder,
      next: identity,
      typedPassword: password,
    });

  const persistGPodderFields = async (opts?: {
    enabledOverride?: boolean;
    serverType?: GPodderServerType;
    serverUrl?: string;
  }) => {
    const live = usePineStore.getState().settings.gpodder;
    const effectiveType = opts?.serverType ?? serverType;
    const identity = formIdentity(
      effectiveType,
      opts?.serverUrl !== undefined ? opts.serverUrl : serverUrl
    );
    const sameIdentity = isSameGPodderIdentity(live, identity);
    const credential = credentialFor(identity);

    if (credential.source === 'typed') {
      await SecureSecrets.setGPodderPassword(bindGPodderSecret(identity, password));
      setPassword('');
    } else if (credential.clearStored) {
      await SecureSecrets.setGPodderPassword(undefined);
    }
    const hasPassword = credential.hasPassword;

    await updateGlobalSettings({
      gpodder: {
        ...live,
        enabled: hasPassword ? (opts?.enabledOverride ?? live.enabled) : false,
        serverType: effectiveType,
        serverUrl: identity.serverUrl,
        username: identity.username,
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

  /** Saves the form; a storage failure rejects with plain words, ready for an alert. */
  const saveGPodderFields = (opts?: Parameters<typeof persistGPodderFields>[0]) =>
    persistGPodderFields(opts).catch(() => {
      throw new Error(GPODDER_STORAGE_ERROR);
    });

  const handleTestGPodder = async () => {
    setTestingGPodder(true);
    try {
      const identity = formIdentity(serverType, serverUrl);
      const credential = credentialFor(identity);
      if (credential.source === 'none') {
        Alert.alert('Password needed', 'Enter the password for this account, then test again.');
        return;
      }

      const live = usePineStore.getState().settings.gpodder;
      const effectivePassword =
        credential.source === 'typed'
          ? password
          : unlockGPodderSecret(await SecureSecrets.getGPodderPassword(), live) ?? '';
      const cfg = {
        ...live,
        serverType,
        serverUrl: identity.serverUrl,
        username: identity.username,
        deviceId: deviceId.trim() || live.deviceId,
      };
      // Test BEFORE enabling sync
      const res = await testGPodderConnection(cfg, effectivePassword);
      if (res.ok) {
        await persistGPodderFields();
      }
      Alert.alert(res.ok ? 'Connection Successful' : 'Connection Failed', res.message);
    } catch {
      Alert.alert('Connection Test Failed', GPODDER_STORAGE_ERROR);
    } finally {
      setTestingGPodder(false);
    }
  };

  const handleGPodderSyncNow = async () => {
    const identity = formIdentity(serverType, serverUrl);
    if (!identity.serverUrl) {
      Alert.alert('Server URL Required', 'Enter your server URL before syncing.');
      return;
    }
    if (credentialFor(identity).source === 'none') {
      Alert.alert('Password needed', 'Enter the password for this account, then sync again.');
      return;
    }
    try {
      await saveGPodderFields();
      const res = await syncWithGPodder({ allowManual: true });
      if (!usePineStore.getState().settings.gpodder.enabled) {
        await saveGPodderFields({ enabledOverride: true });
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

  const pearStatusLabel = deviceSyncStatusLabel({
    enabled: settings.pearSync.enabled,
    ...pearRuntime,
  });

  const joinDisabled = pearBusy || !joinKeyInput.trim();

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
      contentContainerStyle={[{ paddingBottom: 48 }, readableContent]}
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
    >
      {/* ── PRIMARY: DIRECT DEVICE SYNC (PEAR / HOLEPUNCH, NO SERVER) ───────── */}
      <GroupedSection
        title="Sync Between Your Devices"
        footer="Keeps your shows, playlists, bookmarks and positions in step between your phones, directly and end-to-end encrypted. No account or server."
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
              Device Sync
            </Text>
            <Text style={[styles.pearStatusSub, { color: theme.colors.textSecondary }]}>
              {pearStatusLabel}
            </Text>
            {settings.pearSync.lastSyncedAt ? (
              <Text style={[styles.pearMeta, { color: theme.colors.textTertiary }]}>
                Last synced: {new Date(settings.pearSync.lastSyncedAt).toLocaleString()}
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
              accessibilityRole="button"
              accessibilityLabel="Set Up on This Device"
              accessibilityState={{ disabled: pearBusy, busy: pearBusy }}
              style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
            >
              {pearBusy ? (
                <ActivityIndicator size="small" color={theme.colors.accentText} />
              ) : (
                <Ionicons name="add-circle-outline" size={19} color={theme.colors.accentText} />
              )}
              <Text chrome style={[styles.primaryBtnText, { color: theme.colors.accentText }]}>
                Set Up on This Device
              </Text>
            </TouchableOpacity>

            <View
              style={[
                styles.dividerRow,
                { borderTopColor: theme.colors.separator },
              ]}
            >
              <Text style={[styles.fieldLabel, { color: theme.colors.textSecondary }]}>
                Already set up on another device?
              </Text>
              <TextInput
                value={joinKeyInput}
                onChangeText={setJoinKeyInput}
                placeholder="Paste the pairing link from your other device"
                accessibilityLabel="Pairing link from your other device"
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
                disabled={joinDisabled}
                accessibilityRole="button"
                accessibilityLabel="Join Another Device"
                accessibilityState={{ disabled: joinDisabled, busy: pearBusy }}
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
                <Text chrome style={{ color: theme.colors.accent, fontWeight: '700', fontSize: 14 }}>
                  Join Another Device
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
                  Pairing link. Keep it private: anyone with it can sync your library.
                </Text>
                <Text
                  selectable
                  style={{
                    color: theme.colors.text,
                    fontSize: 12,
                    fontFamily: PINE_MONO_FONT,
                    marginTop: 4,
                  }}
                >
                  {revealedLink}
                </Text>
              </View>
            ) : null}

            <SettingsRow
              icon="sync-outline"
              title={pearBusy ? 'Syncing…' : 'Sync Now'}
              subtitle={`Device ID: ${settings.pearSync.deviceId}`}
              onPress={handleTriggerPearSync}
              theme={theme}
            />
            <SettingsRow
              icon="eye-outline"
              title={revealedLink ? 'Hide Pairing Link' : 'Show Pairing Link'}
              subtitle="Shows the link on screen so you can copy it"
              onPress={handleToggleRevealKey}
              showChevron={false}
              theme={theme}
            />
            <SettingsRow
              icon="share-outline"
              title="Share Pairing Link"
              subtitle="Send it to your other phone or tablet with Spruce"
              onPress={handleSharePairingLink}
              theme={theme}
            />
            <SettingsRow
              icon="exit-outline"
              title="Stop Syncing This Device"
              destructive
              showChevron={false}
              onPress={handleLeavePearGroup}
              isLast
              theme={theme}
            />
          </>
        )}
      </GroupedSection>

      {/* ── OPTIONAL SECONDARY: GPODDER / NEXTCLOUD SERVER SYNC ────────────── */}
      <GroupedSection
        title="Optional Server Sync (gPodder / Nextcloud)"
        footer="Only needed if you want to sync Spruce with another gPodder-compatible app or an existing gpodder.net / self-hosted Nextcloud GPodderSync server. Most people should use Device Sync above."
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
                  <Text chrome style={{ color: theme.colors.accent, fontWeight: '600' }}>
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
                  <Text chrome style={{ color: theme.colors.accentText, fontWeight: '700' }}>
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
    minHeight: 44,
    paddingVertical: 8,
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
    minHeight: 40,
    fontSize: 13.5,
  },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 40,
    paddingVertical: 6,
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
    minHeight: 40,
    paddingVertical: 6,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

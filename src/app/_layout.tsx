import '../components/installSecureRandom';
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  Modal,
  Platform,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import '../components/decorativeIcons';
import { Stack, router, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePineStore } from '../store/usePineStore';
import { usePineNotesStore } from '../engine/notes/notesService';
import { PINE_TYPOGRAPHY, usePineTheme } from '../theme/theme';
import { MiniPlayerBar } from '../components/MiniPlayerBar';
import { safeDecodeParam } from '../engine/utils/formatters';
import { countsAsUnplayed, getBacklogIndex } from '../engine/library/backlog';
import {
  deleteLocalMediaFile,
  readTextFileFromUri,
} from '../engine/downloads/downloadManager';
import { parseOpml } from '../engine/parser/opml';
import {
  enqueueIncomingUrl,
  enqueueInitialIncomingUrl,
  registerIncomingUrlListener,
} from '../engine/utils/incomingFileBus';
import { startCarPlayBridge } from '../engine/carplay/carplayBridge';
import { removeLegacyUnlockReceipt } from '../engine/storage/legacyUnlockCleanup';
import { DismissUndoHud } from '../components/DismissUndoHud';

SplashScreen.preventAutoHideAsync().catch(() => {});

const MEDIA_EXTENSIONS = new Set([
  'mp3',
  'm4a',
  'm4b',
  'aac',
  'wav',
  'ogg',
  'opus',
  'flac',
  'mp4',
  'mov',
  'm4v',
  'webm',
]);

function extractFilenameFromUri(uri: string): string {
  const withoutQuery = uri.split('?')[0];
  const segment = withoutQuery.split('/').pop() || 'file';
  return safeDecodeParam(segment);
}

function cleanupInboxFileIfApplicable(uri: string): void {
  if (uri.includes('/Documents/Inbox/') || uri.includes('/Inbox/')) {
    deleteLocalMediaFile(uri);
  }
}

interface ImportBannerState {
  title: string;
  detail: string;
}

const SHORTCUTS_SCREEN_TITLE = Platform.OS === 'ios' ? 'Siri Shortcuts' : 'Shortcuts';

// Shortcuts run without any screen to show progress, so a failure must surface here.
function alertShortcutFailure(err: unknown): void {
  Alert.alert('Shortcut failed', err instanceof Error ? err.message : String(err));
}

function handleCustomSchemeLink(url: string) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const pathId = safeDecodeParam(parsed.pathname.replace(/^\/+/, ''));
    const store = usePineStore.getState();

    if (host === 'now-playing' || host === 'player') {
      router.push('/player');
      return;
    }

    if (host === 'play') {
      if (!store.playback.currentEpisodeId) {
        const backlog = getBacklogIndex(store.podcasts, store.episodes);
        const firstUnplayed = store.episodes
          .filter((e) => !e.isArchived && countsAsUnplayed(e, backlog))
          .sort((a, b) => (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt))[0];
        if (firstUnplayed) {
          store.playEpisode(firstUnplayed.id).catch(alertShortcutFailure);
        }
      } else if (!store.playback.isPlaying) {
        store.togglePlayPause().catch(alertShortcutFailure);
      }
      return;
    }

    if (host === 'pause') {
      store.pausePlayback();
      return;
    }

    if (host === 'next') {
      store.playNextEpisode().catch(alertShortcutFailure);
      return;
    }

    if (host === 'previous') {
      store.playPreviousEpisode().catch(alertShortcutFailure);
      return;
    }

    if (host === 'skip-forward') {
      const customSec = Number(parsed.searchParams.get('seconds'));
      if (Number.isFinite(customSec) && customSec > 0) {
        const target = Math.min(
          store.playback.durationMs || Number.MAX_SAFE_INTEGER,
          store.playback.positionMs + customSec * 1000
        );
        store.seekToMs(target).catch(alertShortcutFailure);
      } else {
        store.skipForward().catch(alertShortcutFailure);
      }
      return;
    }

    if (host === 'skip-back') {
      const customSec = Number(parsed.searchParams.get('seconds'));
      if (Number.isFinite(customSec) && customSec > 0) {
        const target = Math.max(0, store.playback.positionMs - customSec * 1000);
        store.seekToMs(target).catch(alertShortcutFailure);
      } else {
        store.skipBackward().catch(alertShortcutFailure);
      }
      return;
    }

    const currentEpForSpeed = store.playback.currentEpisodeId
      ? store.episodes.find((e) => e.id === store.playback.currentEpisodeId)
      : undefined;
    const currentPodForSpeed = currentEpForSpeed
      ? store.podcasts.find((p) => p.id === currentEpForSpeed.podcastId)
      : undefined;
    const preservePerShowSpeed = Boolean(
      currentPodForSpeed &&
        currentPodForSpeed.settings.playbackSpeed !== null &&
        currentPodForSpeed.settings.playbackSpeed !== undefined
    );

    if (host === 'set-speed') {
      const rate = Number(parsed.searchParams.get('rate'));
      if (Number.isFinite(rate) && rate >= 0.5 && rate <= 3.0) {
        store.setPlaybackSpeed(rate, preservePerShowSpeed).catch(alertShortcutFailure);
      }
      return;
    }

    if (host === 'speed-up') {
      store
        .setPlaybackSpeed(
          Math.min(3.0, Math.round((store.playback.playbackSpeed + 0.25) * 100) / 100),
          preservePerShowSpeed
        )
        .catch(alertShortcutFailure);
      return;
    }

    if (host === 'slow-down') {
      store
        .setPlaybackSpeed(
          Math.max(0.5, Math.round((store.playback.playbackSpeed - 0.25) * 100) / 100),
          preservePerShowSpeed
        )
        .catch(alertShortcutFailure);
      return;
    }

    if (host === 'play-playlist' && pathId) {
      store
        .playPlaylist(pathId)
        .then((ok) => {
          if (ok) router.push('/player');
          else Alert.alert('Nothing to play', 'This playlist is missing or has no episodes.');
        })
        .catch(alertShortcutFailure);
      return;
    }

    if (host === 'play-podcast' && pathId) {
      const backlog = getBacklogIndex(store.podcasts, store.episodes);
      const eps = store.episodes
        .filter((e) => e.podcastId === pathId && !e.isArchived && countsAsUnplayed(e, backlog))
        .sort((a, b) => (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt));
      const target =
        eps[0] ??
        store.episodes
          .filter((e) => e.podcastId === pathId && !e.isArchived)
          .sort((a, b) => (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt))[0];
      if (target) {
        store
          .playEpisode(target.id)
          .then(() => router.push('/player'))
          .catch(alertShortcutFailure);
      }
      return;
    }

    if (host === 'subscribe') {
      const feedUrl = parsed.searchParams.get('url');
      if (feedUrl && /^https?:\/\//i.test(feedUrl)) {
        Alert.alert(
          'Subscribe to Podcast?',
          `Add this RSS feed to Spruce?\n\n${feedUrl}`,
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Subscribe',
              onPress: () => {
                store
                  .subscribeToFeed(feedUrl)
                  .then(() => router.push('/(tabs)/podcasts'))
                  .catch((err) =>
                    Alert.alert(
                      'Subscription Failed',
                      err instanceof Error ? err.message : String(err)
                    )
                  );
              },
            },
          ]
        );
      }
      return;
    }

    if (host === 'pair') {
      const key = parsed.searchParams.get('key');
      if (key) {
        Alert.alert(
          'Join Pear P2P Sync Group?',
          'Pair this device over Holepunch Hyperswarm to sync subscriptions, playlists, and playback positions directly with your other device.',
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Pair Device',
              onPress: () => {
                store
                  .joinPearSyncGroup(key)
                  .then(() => router.push('/settings/sync'))
                  .catch((err) =>
                    Alert.alert(
                      'Pairing Failed',
                      err instanceof Error ? err.message : String(err)
                    )
                  );
              },
            },
          ]
        );
      }
    }
  } catch {
    // Ignore malformed URLs
  }
}

/**
 * Keeps Downcast's MiniPlayerBar visible even on pushed detail screens
 * (`podcast/[id]`, `playlist/[id]`, `episode/[id]`, `downloads`, `settings/*`).
 * Hidden on tab screens (which render MiniPlayerBar right above the tab bar) and modals.
 */
function DetailStackMiniPlayer() {
  const segments = useSegments();
  const insets = useSafeAreaInsets();
  const theme = usePineTheme(usePineStore((s) => s.settings.theme));
  const hasEpisode = usePineStore((s) => Boolean(s.playback.currentEpisodeId));

  if (!hasEpisode) return null;

  const segList = segments as string[];
  const rootSeg = segList[0];
  const secondSeg = segList[1];
  const isTabScreen = !rootSeg || rootSeg === '(tabs)';
  const isModalScreen =
    rootSeg === 'player' || (rootSeg === 'playlist' && secondSeg === 'editor');

  if (isTabScreen || isModalScreen) return null;

  return (
    <View
      style={{
        backgroundColor: theme.colors.surfaceElevated,
        paddingBottom: insets.bottom,
      }}
    >
      <MiniPlayerBar />
    </View>
  );
}

export default function RootLayout() {
  const initialized = usePineStore((s) => s.initialized);
  const initialize = usePineStore((s) => s.initialize);
  const settings = usePineStore((s) => s.settings);
  const theme = usePineTheme(settings.theme);
  const [importProgress, setImportProgress] = useState<ImportBannerState | null>(null);

  useEffect(() => {
    const stopCarPlay = startCarPlayBridge();
    initialize().finally(() => {
      SplashScreen.hideAsync().catch(() => {});
      usePineNotesStore.getState().initializeNotes().catch(() => {});
      removeLegacyUnlockReceipt();
    });
    return () => {
      stopCarPlay();
    };
  }, [initialize]);

  const handleIncomingDocumentFile = useCallback(async (uri: string) => {
    const filename = extractFilenameFromUri(uri);
    const ext = filename.toLowerCase().split('.').pop() || '';
    const store = usePineStore.getState();

    // 1. Standalone audio/video media files -> Imported Media
    if (MEDIA_EXTENSIONS.has(ext)) {
      const isVideo = ext === 'mp4' || ext === 'mov' || ext === 'm4v' || ext === 'webm';
      Alert.alert(
        'Import Media to Spruce?',
        `Add "${filename}" to your Imported Media library?`,
        [
          {
            text: 'Cancel',
            style: 'cancel',
            onPress: () => cleanupInboxFileIfApplicable(uri),
          },
          {
            text: 'Import',
            onPress: async () => {
              setImportProgress({ title: 'Importing Media…', detail: filename });
              try {
                await store.importLocalMediaFile({
                  uri,
                  name: filename,
                  mimeType: isVideo ? `video/${ext}` : `audio/${ext}`,
                });
                router.push('/(tabs)/podcasts');
                Alert.alert('Imported', `"${filename}" added to Imported Media.`);
              } catch (err) {
                Alert.alert(
                  'Import Failed',
                  err instanceof Error ? err.message : String(err)
                );
              } finally {
                setImportProgress(null);
                cleanupInboxFileIfApplicable(uri);
              }
            },
          },
        ]
      );
      return;
    }

    // 2. Read text payload to inspect OPML / XML / JSON backup
    let content = '';
    try {
      content = await readTextFileFromUri(uri);
    } catch (err) {
      cleanupInboxFileIfApplicable(uri);
      Alert.alert(
        'Could Not Open File',
        err instanceof Error ? err.message : `Unable to read "${filename}".`
      );
      return;
    }

    const trimmed = content.trim();

    // 2a. Pine JSON Backup
    if (ext === 'json' || trimmed.startsWith('{')) {
      Alert.alert(
        'Restore Spruce Backup?',
        `Restore podcasts, Smart Playlists, settings, and playback progress from "${filename}"?`,
        [
          {
            text: 'Cancel',
            style: 'cancel',
            onPress: () => cleanupInboxFileIfApplicable(uri),
          },
          {
            text: 'Restore Backup',
            onPress: async () => {
              setImportProgress({ title: 'Restoring Backup…', detail: filename });
              try {
                const res = await store.importFullBackupJson(content);
                router.push('/(tabs)/podcasts');
                Alert.alert(
                  'Backup Restored',
                  `Restored ${res.podcastsRestored} podcast(s) and ${res.playlistsRestored} playlist(s).`
                );
              } catch (err) {
                Alert.alert(
                  'Restore Failed',
                  err instanceof Error ? err.message : String(err)
                );
              } finally {
                setImportProgress(null);
                cleanupInboxFileIfApplicable(uri);
              }
            },
          },
        ]
      );
      return;
    }

    // 2b. OPML Podcast Subscription List (from Downcast "Send to Application", Files, etc.)
    if (
      ext === 'opml' ||
      ext === 'xml' ||
      trimmed.includes('<opml') ||
      trimmed.includes('<outline')
    ) {
      let entriesCount = 0;
      try {
        entriesCount = parseOpml(content).length;
      } catch (err) {
        cleanupInboxFileIfApplicable(uri);
        Alert.alert(
          'Invalid OPML File',
          err instanceof Error ? err.message : 'Could not parse OPML subscriptions.'
        );
        return;
      }

      if (entriesCount === 0) {
        cleanupInboxFileIfApplicable(uri);
        Alert.alert('Empty OPML', `No podcast feeds were found inside "${filename}".`);
        return;
      }

      Alert.alert(
        'Import OPML Subscriptions?',
        `Found ${entriesCount} podcast${entriesCount === 1 ? '' : 's'} in "${filename}". Import into Spruce?`,
        [
          {
            text: 'Cancel',
            style: 'cancel',
            onPress: () => cleanupInboxFileIfApplicable(uri),
          },
          {
            text: `Import ${entriesCount} Podcast${entriesCount === 1 ? '' : 's'}`,
            onPress: async () => {
              setImportProgress({
                title: 'Importing OPML Subscriptions…',
                detail: `0 / ${entriesCount} podcasts`,
              });
              try {
                const res = await store.importOpmlXml(content, (done, total) => {
                  setImportProgress({
                    title: 'Importing OPML Subscriptions…',
                    detail: `${done} / ${total} podcasts`,
                  });
                });
                router.push('/(tabs)/podcasts');
                Alert.alert(
                  'OPML Import Complete',
                  `Subscribed to ${res.imported} podcast(s). Skipped ${res.skipped} already subscribed, ${res.failed} failed.`
                );
              } catch (err) {
                Alert.alert(
                  'OPML Import Failed',
                  err instanceof Error ? err.message : String(err)
                );
              } finally {
                setImportProgress(null);
                cleanupInboxFileIfApplicable(uri);
              }
            },
          },
        ]
      );
      return;
    }

    cleanupInboxFileIfApplicable(uri);
    Alert.alert(
      'Unsupported File',
      `"${filename}" is not a recognized OPML subscription list, Spruce backup, or audio/video file.`
    );
  }, []);

  const handleIncomingUrl = useCallback(
    (url: string) => {
      if (url.startsWith('file://') || url.startsWith('content://')) {
        handleIncomingDocumentFile(url).catch(() => {});
      } else if (/^(spruce|pine):\/\//i.test(url)) {
        handleCustomSchemeLink(url);
      }
    },
    [handleIncomingDocumentFile]
  );

  // Siri Shortcuts, Android Intents, Pear P2P Pairing, and iOS "Send to Application" OPML files
  useEffect(() => {
    if (!initialized) return;

    const unregisterBus = registerIncomingUrlListener(handleIncomingUrl);

    Linking.getInitialURL()
      .then((initialUrl) => enqueueInitialIncomingUrl(initialUrl ?? null))
      .catch(() => {});

    const sub = Linking.addEventListener('url', ({ url }) => {
      if (url) {
        enqueueIncomingUrl(url);
      }
    });
    return () => {
      unregisterBus();
      sub.remove();
    };
  }, [initialized, handleIncomingUrl]);

  // Adaptive per-podcast refresh on foreground resume + drain queued downloads + retention
  useEffect(() => {
    if (!initialized) return;

    const appSub = AppState.addEventListener('change', (next) => {
      // The icon badge is seen from the Home Screen, so recount it on the way out.
      if (next === 'background') {
        usePineStore.getState().refreshAppIconBadge();
      }
      if (next === 'active') {
        const state = usePineStore.getState();
        if (state.settings.autoRefreshIntervalMinutes > 0) {
          state.refreshDuePodcasts().catch(() => {});
        }
        state.drainQueuedDownloads().catch(() => {});
        state.runRetentionCleanupAll().catch(() => {});
        usePineNotesStore.getState().pollPendingJobs().catch(() => {});
        if (state.settings.gpodder.enabled && state.settings.gpodder.hasPassword) {
          state.syncWithGPodder().catch(() => {});
        }
      }
    });
    return () => appSub.remove();
  }, [initialized]);

  const headerOpts = {
    headerStyle: { backgroundColor: theme.colors.headerBackground },
    headerTintColor: theme.colors.accent,
    headerTitleStyle: {
      color: theme.colors.text,
      ...PINE_TYPOGRAPHY.screenHeader,
    },
    headerShadowVisible: true,
    contentStyle: { backgroundColor: theme.colors.background },
  };

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <StatusBar style={theme.isDark ? 'light' : 'dark'} />
        <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
          <View style={{ flex: 1 }}>
            <Stack screenOptions={headerOpts}>
              <Stack.Screen
                name="(tabs)"
                options={{ headerShown: false, title: 'Back' }}
              />
              <Stack.Screen
                name="player"
                options={{
                  headerShown: false,
                  presentation: 'fullScreenModal',
                  animation: 'slide_from_bottom',
                  // On iOS a full-screen modal's own view controller sets the status bar, so
                  // expo-status-bar (root controller) cannot lighten it over the dark player.
                  // Dismissing the modal hands control back, restoring the previous style.
                  statusBarStyle: 'light',
                }}
              />
              <Stack.Screen
                name="podcast/[id]"
                options={{ title: 'Podcast', headerBackTitle: 'Podcasts' }}
              />
              <Stack.Screen
                name="podcast/[id]/settings"
                options={{ title: 'Podcast Settings', headerBackTitle: 'Podcast' }}
              />
              <Stack.Screen
                name="episode/[id]"
                options={{ title: 'Episode', headerBackTitle: 'Back' }}
              />
              <Stack.Screen
                name="note/[id]"
                options={{ title: 'Episode Note', headerBackTitle: 'Notes' }}
              />
              <Stack.Screen
                name="note/[id]/edit"
                options={{ title: 'My Notes', presentation: 'modal' }}
              />
              <Stack.Screen
                name="playlist/[id]"
                options={{ title: 'Playlist', headerBackTitle: 'Playlists' }}
              />
              <Stack.Screen
                name="playlist/editor"
                options={{
                  title: 'Edit Playlist',
                  presentation: 'modal',
                }}
              />
              <Stack.Screen
                name="storage"
                options={{ title: 'Offline Storage', headerBackTitle: 'Back' }}
              />
              <Stack.Screen
                name="credits"
                options={{ title: 'Credits & Spending', headerBackTitle: 'Back' }}
              />
              <Stack.Screen
                name="settings/global"
                options={{ title: 'Settings', headerBackTitle: 'More' }}
              />
              <Stack.Screen
                name="settings/appearance"
                options={{ title: 'Appearance & Style', headerBackTitle: 'More' }}
              />
              <Stack.Screen
                name="settings/notes"
                options={{ title: 'Notes & Transcripts', headerBackTitle: 'Back' }}
              />
              <Stack.Screen
                name="settings/archive"
                options={{ title: 'Archive', headerBackTitle: 'Back' }}
              />
              <Stack.Screen
                name="settings/tools"
                options={{ title: 'Tools', headerBackTitle: 'More' }}
              />
              <Stack.Screen
                name="settings/backup"
                options={{
                  title: Platform.OS === 'ios' ? 'iCloud Backup' : 'Google Backup',
                  headerBackTitle: 'More',
                }}
              />
              <Stack.Screen
                name="settings/sync"
                options={{ title: 'Device Sync', headerBackTitle: 'More' }}
              />
              <Stack.Screen
                name="settings/shortcuts"
                options={{ title: SHORTCUTS_SCREEN_TITLE, headerBackTitle: 'More' }}
              />
              <Stack.Screen
                name="settings/stats"
                options={{ title: 'Listening Statistics', headerBackTitle: 'Tools' }}
              />
              <Stack.Screen
                name="settings/about"
                options={{ title: 'Help & Feedback', headerBackTitle: 'More' }}
              />
            </Stack>
          </View>
          <DetailStackMiniPlayer />
          <DismissUndoHud />
        </View>

        {/* Live OPML / Backup / Media Import Progress Overlay */}
        <Modal visible={Boolean(importProgress)} transparent animationType="fade">
          <View style={styles.importBackdrop}>
            <View
              style={[
                styles.importCard,
                {
                  backgroundColor: theme.colors.surfaceElevated,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <ActivityIndicator size="large" color={theme.colors.accent} />
              <Text style={[styles.importTitle, { color: theme.colors.text }]}>
                {importProgress?.title}
              </Text>
              <Text style={[styles.importDetail, { color: theme.colors.textSecondary }]}>
                {importProgress?.detail}
              </Text>
            </View>
          </View>
        </Modal>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  importBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
  },
  importCard: {
    width: '100%',
    maxWidth: 300,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 24,
    paddingHorizontal: 20,
    alignItems: 'center',
    gap: 10,
  },
  importTitle: {
    fontSize: 16,
    fontWeight: '700',
    textAlign: 'center',
    marginTop: 4,
  },
  importDetail: {
    fontSize: 13.5,
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
  },
});

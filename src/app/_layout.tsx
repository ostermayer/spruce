import '../components/installSecureRandom';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  AppStateStatus,
  Linking,
  Modal,
  Platform,
  StyleSheet,
  View,
} from 'react-native';
import { Text } from '../components/ScaledText';
import '../components/decorativeIcons';
import { Stack, router, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { usePineStore } from '../store/usePineStore';
import { usePineNotesStore } from '../engine/notes/notesService';
import { PINE_TYPOGRAPHY, usePineTheme } from '../theme/theme';
import { TextSizeProvider, useHeaderTitleFontSize } from '../theme/textSizeContext';
import { screenStatusBarOptions } from '../theme/screenStatusBar';
import { renderDetailScreenLayout } from '../components/DetailMiniPlayer';
import { safeDecodeParam } from '../engine/utils/formatters';
import { countsAsUnplayed, getBacklogIndex } from '../engine/library/backlog';
import { hasVisibleLibraryContent } from '../engine/library/hiddenShows';
import { skippedRestoreShowsNote } from '../engine/library/libraryEdits';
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
import {
  isDeepLinkLaunchUrl,
  markInitialLaunchRouteCompleted,
  resolveInitialLaunchRoutes,
  setInitialLaunchPushPending,
} from '../engine/navigation/launchRoute';
import { handleOpenEpisodeLink } from '../engine/navigation/openEpisodeFlow';
import { wantsPlayback } from '../engine/playback/playbackGuards';
import { audioController } from '../engine/playback/audioController';
import { handBackInlineVideo } from '../engine/playback/inlineYoutube';
import { sharedVideoLookup } from '../engine/playback/videoLookupService';
import { pearSyncClient } from '../engine/sync/pearSyncClient';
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
      router.navigate('/player');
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
      } else if (!handBackInlineVideo() && !wantsPlayback(store.playback)) {
        // A YouTube video playing inline hands back to the podcast instead (Play means audio).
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
      store.flushLivePlaybackState();
      const livePb = usePineStore.getState().playback;
      const customSec = Number(parsed.searchParams.get('seconds'));
      if (Number.isFinite(customSec) && customSec > 0) {
        const target = Math.min(
          livePb.durationMs || Number.MAX_SAFE_INTEGER,
          livePb.positionMs + customSec * 1000
        );
        store.seekToMs(target).catch(alertShortcutFailure);
      } else {
        store.skipForward().catch(alertShortcutFailure);
      }
      return;
    }

    if (host === 'skip-back') {
      store.flushLivePlaybackState();
      const livePb = usePineStore.getState().playback;
      const customSec = Number(parsed.searchParams.get('seconds'));
      if (Number.isFinite(customSec) && customSec > 0) {
        const target = Math.max(0, livePb.positionMs - customSec * 1000);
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
          if (ok) router.navigate('/player');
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
          .then(() => router.navigate('/player'))
          .catch(alertShortcutFailure);
      }
      return;
    }

    if (host === 'open-episode') {
      handleOpenEpisodeLink(url);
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
                  .then(() => router.navigate('/(tabs)/podcasts'))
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

export default function RootLayout() {
  const initialized = usePineStore((s) => s.initialized);
  const initialize = usePineStore((s) => s.initialize);
  const themePref = usePineStore((s) => s.settings.theme);
  const theme = usePineTheme(themePref);
  // Native stack header: iOS does not apply Dynamic Type to UINavigationBar titles, so pass
  // `nativeStack: true` so raised Text Size scales monotonically on iOS too.
  const headerTitleSize = useHeaderTitleFontSize(PINE_TYPOGRAPHY.screenHeader.fontSize, {
    nativeStack: true,
  });
  const segments = useSegments();
  const segmentsRef = useRef<string[]>(segments as string[]);
  const launchRoutedRef = useRef(false);
  const splashHiddenRef = useRef(false);
  const initSplashSafetyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [launchRouteReady, setLaunchRouteReady] = useState(false);
  const [importProgress, setImportProgress] = useState<ImportBannerState | null>(null);

  const hideSplashOnce = useCallback(() => {
    if (initSplashSafetyTimerRef.current) {
      clearTimeout(initSplashSafetyTimerRef.current);
      initSplashSafetyTimerRef.current = null;
    }
    if (splashHiddenRef.current) return;
    splashHiddenRef.current = true;
    SplashScreen.hideAsync().catch(() => {});
  }, []);

  useEffect(() => {
    segmentsRef.current = segments as string[];
  }, [segments]);

  useEffect(() => {
    const stopCarPlay = startCarPlayBridge();
    let mounted = true;
    // Unconditional 10s mount safety timer so a wedged DB open can never trap the native splash forever.
    initSplashSafetyTimerRef.current = setTimeout(() => {
      initSplashSafetyTimerRef.current = null;
      hideSplashOnce();
    }, 10_000);

    const startInit = () => {
      initialize()
        .then(() => {
          if (!mounted) return;
          usePineNotesStore.getState().initializeNotes().catch(() => {});
          sharedVideoLookup.load().catch(() => {});
          removeLegacyUnlockReceipt();
        })
        .catch((err) => {
          if (!mounted) return;
          markInitialLaunchRouteCompleted();
          setLaunchRouteReady(true);
          hideSplashOnce();
          router.replace('/(tabs)/podcasts');
          const detail =
            err instanceof Error && err.message
              ? err.message
              : 'Spruce could not open your local library database.';
          Alert.alert('Could Not Open Library', detail, [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Retry', onPress: startInit },
          ]);
        });
    };

    startInit();
    return () => {
      mounted = false;
      if (initSplashSafetyTimerRef.current) {
        clearTimeout(initSplashSafetyTimerRef.current);
        initSplashSafetyTimerRef.current = null;
      }
      stopCarPlay();
    };
  }, [initialize, hideSplashOnce]);

  // One-time cold-launch routing: honors Default Open Screen + Auto-Open to Now Playing
  // while letting cold-start deep links / Siri Shortcuts / OPML files take precedence.
  useEffect(() => {
    if (!initialized || launchRoutedRef.current) return;
    launchRoutedRef.current = true;

    let cancelled = false;
    let finished = false;
    const finishLaunchRouting = () => {
      setInitialLaunchPushPending(false);
      if (finished) return;
      finished = true;
      clearTimeout(splashFallbackTimer);
      markInitialLaunchRouteCompleted();
      setLaunchRouteReady(true);
      hideSplashOnce();
    };
    // Safety fallback so SplashScreen & deep-link listeners never hang (e.g. if rAF is paused in background).
    const splashFallbackTimer = setTimeout(finishLaunchRouting, 1_500);
    const rafHandles: number[] = [];
    const scheduleFrame = (fn: () => void) => {
      const id = requestAnimationFrame(() => {
        if (!cancelled) fn();
      });
      rafHandles.push(id);
    };

    Linking.getInitialURL()
      .catch(() => null)
      .then((initialUrl) => {
        if (cancelled) {
          hideSplashOnce();
          return;
        }
        const onIndexRoute =
          segmentsRef.current.length === 0 || segmentsRef.current[0] === 'index';
        if (finished && !onIndexRoute) {
          return;
        }

        if (isDeepLinkLaunchUrl(initialUrl)) {
          if (onIndexRoute) {
            router.replace('/(tabs)/podcasts');
          }
          // Wait 2 frames so router.replace commits behind SplashScreen before revealing UI
          scheduleFrame(() => {
            scheduleFrame(finishLaunchRouting);
          });
          return;
        }

        const state = usePineStore.getState();
        const launch = resolveInitialLaunchRoutes({
          defaultOpenScreen: state.settings.defaultOpenScreen,
          playlists: state.playlists,
          playback: state.playback,
          episodes: state.episodes,
          hasLibraryContent: hasVisibleLibraryContent(state.podcasts, state.episodes),
        });

        const pushPlaylist =
          launch.baseTab === '/(tabs)/playlists' && Boolean(launch.playlistId);

        if (pushPlaylist && !finished) {
          setInitialLaunchPushPending(true);
        }

        router.replace(launch.baseTab);

        if (pushPlaylist && launch.playlistId) {
          const targetPlaylistId = launch.playlistId;
          scheduleFrame(() => {
            router.push({
              pathname: '/playlist/[id]',
              params: { id: targetPlaylistId },
            });
            if (launch.openNowPlaying) {
              scheduleFrame(() => {
                router.push('/player');
                scheduleFrame(finishLaunchRouting);
              });
            } else {
              scheduleFrame(finishLaunchRouting);
            }
          });
        } else if (launch.openNowPlaying) {
          scheduleFrame(() => {
            router.push('/player');
            scheduleFrame(finishLaunchRouting);
          });
        } else {
          scheduleFrame(() => {
            scheduleFrame(finishLaunchRouting);
          });
        }
      })
      .catch(() => {
        if (!cancelled) finishLaunchRouting();
        else hideSplashOnce();
      });

    return () => {
      cancelled = true;
      clearTimeout(splashFallbackTimer);
      for (const id of rafHandles) cancelAnimationFrame(id);
      setInitialLaunchPushPending(false);
    };
  }, [initialized, hideSplashOnce]);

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
                router.navigate('/(tabs)/podcasts');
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
                router.navigate('/(tabs)/podcasts');
                Alert.alert(
                  'Backup Restored',
                  `Restored ${res.podcastsRestored} podcast(s) and ${res.playlistsRestored} playlist(s).` +
                    skippedRestoreShowsNote(res.podcastsSkipped, res.podcastsDeferred)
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
                router.navigate('/(tabs)/podcasts');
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
    if (!initialized || !launchRouteReady) return;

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
  }, [initialized, launchRouteReady, handleIncomingUrl]);

  // AppState lifecycle: suspend Pear P2P & Notes polling in background, notify audioController,
  // flush live playback/stats/backup on background, and run foreground maintenance ONLY on
  // genuine 'background' -> 'active' returns (not transient 'inactive' -> 'active' overlays!).
  useEffect(() => {
    if (!initialized) return;

    const PEAR_BACKGROUND_SUSPEND_GRACE_MS = 1_500;
    const FOREGROUND_MAINTENANCE_COOLDOWN_MS = 60_000;

    // Seed audioController immediately with the initial AppState so background launches stay accurate.
    (
      audioController as { setAppInBackground?: (inBackground: boolean) => void }
    ).setAppInBackground?.(AppState.currentState !== 'active');

    let previousAppState: AppStateStatus | string | null | undefined = AppState.currentState;
    let wasInBackground = AppState.currentState === 'background';
    let pearSuspendTimer: ReturnType<typeof setTimeout> | null = null;
    let lastRetentionCleanupAt = 0;
    let lastGPodderSyncAt = 0;

    const appSub = AppState.addEventListener('change', (next) => {
      const prev = previousAppState;
      previousAppState = next;

      (
        audioController as { setAppInBackground?: (inBackground: boolean) => void }
      ).setAppInBackground?.(next !== 'active');

      if (next !== 'active') {
        usePineNotesStore.getState().pauseJobPolling();
      }

      if (next === 'background') {
        wasInBackground = true;
        usePineStore.getState().handleAppBackground();
        // Ad-time polls go on only for the episode that plays.
        usePineNotesStore.getState().pauseAdTimesPolling();

        if (pearSuspendTimer) clearTimeout(pearSuspendTimer);
        pearSuspendTimer = setTimeout(() => {
          pearSuspendTimer = null;
          if (AppState.currentState !== 'active') {
            pearSyncClient.suspend();
          }
        }, PEAR_BACKGROUND_SUSPEND_GRACE_MS);
        return;
      }

      if (next === 'active') {
        if (pearSuspendTimer) {
          clearTimeout(pearSuspendTimer);
          pearSuspendTimer = null;
        }

        const state = usePineStore.getState();
        // Immediately sync any screen-off live position/trimming/sleep updates into React UI
        state.flushLivePlaybackState();

        const returnedFromBackground = wasInBackground || prev === 'background';
        wasInBackground = false;

        if (!returnedFromBackground) {
          // Transient 'inactive' -> 'active' (Control Center / Face ID / Share sheet / alerts):
          // resume Notes timer if needed, without firing heavy refresh/retention/sync bursts.
          usePineNotesStore.getState().resumeJobPollingIfNeeded();
          return;
        }

        // Genuine foreground return from background (covers iOS 'background'->'inactive'->'active'
        // as well as Android 'background'->'active').
        state.resumeOrStartPearSync().catch(() => {});

        if (state.settings.autoRefreshIntervalMinutes > 0) {
          // Listings run once below (regardless of wifiOnlyRefresh / autoRefreshIntervalMinutes).
          state.refreshDuePodcasts({ skipFeedListings: true }).catch(() => {});
        }
        state.drainQueuedDownloads().catch(() => {});
        usePineNotesStore.getState().resumeAdTimesPolling();
        // Failed or due feed listing answers (ADR-047), whatever the refresh setting.
        state.refreshFeedListings();

        const now = Date.now();
        if (now - lastRetentionCleanupAt >= FOREGROUND_MAINTENANCE_COOLDOWN_MS) {
          lastRetentionCleanupAt = now;
          state.runRetentionCleanupAll().catch(() => {});
        }

        usePineNotesStore
          .getState()
          .pollPendingJobs({ silent: true, reconcileTopups: true })
          .catch(() => {});

        if (
          state.settings.gpodder.enabled &&
          state.settings.gpodder.hasPassword &&
          now - lastGPodderSyncAt >= FOREGROUND_MAINTENANCE_COOLDOWN_MS
        ) {
          lastGPodderSyncAt = now;
          state.syncWithGPodder().catch(() => {});
        }
      }
    });
    return () => {
      appSub.remove();
      if (pearSuspendTimer) {
        clearTimeout(pearSuspendTimer);
        pearSuspendTimer = null;
      }
    };
  }, [initialized]);

  // Android split screen: Settings in the other window can allow audio access while Spruce
  // stays active, and only the window regaining focus tells. Check again (never ask).
  useEffect(() => {
    if (!initialized || Platform.OS !== 'android') return;
    const focusSub = AppState.addEventListener('focus', () => {
      audioController.refreshAudioAccessIfUsed();
    });
    return () => focusSub.remove();
  }, [initialized]);

  const headerOpts = {
    headerStyle: { backgroundColor: theme.colors.headerBackground },
    headerTintColor: theme.colors.accent,
    headerTitleStyle: {
      color: theme.colors.text,
      ...PINE_TYPOGRAPHY.screenHeader,
      fontSize: headerTitleSize,
    },
    headerShadowVisible: true,
    contentStyle: { backgroundColor: theme.colors.background },
    ...screenStatusBarOptions(Platform.OS, theme.isDark),
  };

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <TextSizeProvider>
        <SafeAreaProvider>
          <StatusBar style={theme.isDark ? 'light' : 'dark'} />
          <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
            {/* A pushed detail screen renders its own now-playing bar, so the bar moves with it. */}
            <Stack screenOptions={headerOpts} screenLayout={renderDetailScreenLayout}>
              <Stack.Screen
                name="index"
                options={{ headerShown: false, animation: 'none' }}
              />
              <Stack.Screen
                name="(tabs)"
                options={{ headerShown: false, title: 'Back' }}
              />
              <Stack.Screen
                name="player"
                options={{
                  headerShown: false,
                  presentation: 'fullScreenModal',
                  // Its iOS status bar starts from `headerOpts`; player.tsx then sets its
                  // palette's, and light under the artwork viewer.
                  animation: launchRouteReady ? 'slide_from_bottom' : 'none',
                }}
              />
              <Stack.Screen
                name="show/preview"
                options={{ title: 'Show Preview', headerBackTitle: 'Back' }}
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
                options={{
                  title: 'Playlist',
                  headerBackTitle: 'Playlists',
                  animation: launchRouteReady ? 'default' : 'none',
                }}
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
                name="settings/text-size"
                options={{ title: 'Text Size', headerBackTitle: 'Appearance' }}
              />
              <Stack.Screen
                name="settings/app-icon"
                options={{ title: 'App Icon', headerBackTitle: 'Appearance' }}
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
      </TextSizeProvider>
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

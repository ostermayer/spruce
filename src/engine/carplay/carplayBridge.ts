/**
 * Runtime Bridge connecting Spruce's Zustand playback/library store to Apple CarPlay.
 *
 * - Pushes debounced library snapshots whenever podcasts, episodes, playlists, or
 *   the active episode change (and immediately when CarPlay connects).
 * - Pushes lightweight Now Playing updates whenever play/pause, speed, star status,
 *   or chapters change without re-serializing the entire library on every playback tick.
 * - Executes incoming CarPlay commands (play episode/playlist, cycle speed, star,
 *   add timestamped bookmark, jump to chapter, skip/toggle playback).
 */

import { AppState, Platform } from 'react-native';
import {
  type CarPlayCommandEvent,
  hasEverConnectedCarPlay,
  hasNativeCarPlayModule,
  isCarPlayConnected,
  showCarPlayNowPlaying,
  subscribeCarPlayCommands,
  subscribeCarPlayConnection,
  updateCarPlayLibrarySnapshot,
  updateCarPlayNowPlayingState,
} from '../../../modules/spruce-carplay';
import { selectPodcastsById, usePineStore } from '../../store/usePineStore';
import { findEpisodeById, findPodcastById } from '../library/lookupIndex';
import {
  buildCarPlayLibrarySnapshot,
  buildCarPlayNowPlayingPayload,
  getNextCarPlaySpeed,
  isCarPlayUpNextTap,
  shouldApplyChapterCommand,
} from './carplayModel';
import { createRefCountedLifecycle } from './carplayLifecycle';
import { handBackInlineVideo } from '../playback/inlineYoutube';
import { formatTimeMs } from '../utils/formatters';

let cleanupFns: (() => void)[] = [];
let librarySyncTimer: ReturnType<typeof setTimeout> | null = null;
let lastLibraryJson = '';
let lastNowPlayingJson = '';
let libraryDirty = false;
let everConnectedInSession = false;
let lastAppState: string | null | undefined = AppState.currentState;

function shouldPersistDisconnectedSnapshot(): boolean {
  return everConnectedInSession || hasEverConnectedCarPlay();
}

function clearLibrarySyncTimer(): void {
  if (librarySyncTimer) {
    clearTimeout(librarySyncTimer);
    librarySyncTimer = null;
  }
}

function pushFullLibrarySnapshot(force = false): boolean {
  if (!hasNativeCarPlayModule()) return false;
  const initialState = usePineStore.getState();
  if (!initialState.initialized) return false;
  if (isCarPlayConnected()) {
    initialState.flushLivePlaybackState?.();
  }
  const state = usePineStore.getState();

  try {
    const snap = buildCarPlayLibrarySnapshot({
      podcasts: state.podcasts,
      episodes: state.episodes,
      playlists: state.playlists,
      playback: state.playback,
      settings: state.settings,
    });
    const json = JSON.stringify(snap);
    if (!force && json === lastLibraryJson) {
      libraryDirty = false;
      return false;
    }
    // Remember only what native accepted, so a rejected snapshot is sent again next time.
    if (updateCarPlayLibrarySnapshot(json)) {
      lastLibraryJson = json;
      lastNowPlayingJson = JSON.stringify(snap.nowPlaying);
      libraryDirty = false;
      return true;
    }
  } catch {
    // CarPlay sync must never break playback or UI
  }
  return false;
}

function pushNowPlayingOnly(force = false): void {
  if (!hasNativeCarPlayModule() || !isCarPlayConnected()) return;
  const state = usePineStore.getState();
  if (!state.initialized) return;

  try {
    const podcastsById = selectPodcastsById(state.podcasts);
    const payload = buildCarPlayNowPlayingPayload({
      episodes: state.episodes,
      podcastsById,
      playback: state.playback,
    });
    const json = JSON.stringify(payload);
    if (!force && json === lastNowPlayingJson) return;
    if (updateCarPlayNowPlayingState(json)) {
      lastNowPlayingJson = json;
    }
  } catch {
    // Non-fatal
  }
}

function scheduleLibrarySnapshotPush(): void {
  if (!hasNativeCarPlayModule()) return;
  if (!isCarPlayConnected()) {
    // While disconnected, defer all Smart Playlist evaluation & disk caching until CarPlay
    // connects or the app backgrounds (flushed at most once on background transition).
    libraryDirty = true;
    clearLibrarySyncTimer();
    return;
  }
  clearLibrarySyncTimer();
  librarySyncTimer = setTimeout(() => {
    librarySyncTimer = null;
    if (!isCarPlayConnected()) {
      libraryDirty = true;
      return;
    }
    pushFullLibrarySnapshot(false);
  }, 180);
}

async function handleCarPlayCommand(cmd: CarPlayCommandEvent): Promise<void> {
  const store = usePineStore.getState();
  if (!store.initialized) {
    await store.initialize().catch(() => {});
  }
  const live = usePineStore.getState();

  try {
    switch (cmd.type) {
      case 'play_playlist': {
        if (cmd.playlistId && cmd.episodeId) {
          if (live.playback.currentEpisodeId === cmd.episodeId) {
            // A YouTube video playing inline hands back to the podcast: CarPlay plays audio.
            if (!handBackInlineVideo() && !live.playback.isPlaying) {
              await live.togglePlayPause();
            }
          } else {
            await live.playPlaylist(cmd.playlistId, cmd.episodeId);
          }
          showCarPlayNowPlaying();
        }
        break;
      }

      case 'play_episode': {
        if (cmd.episodeId) {
          if (live.playback.currentEpisodeId === cmd.episodeId) {
            // A YouTube video playing inline hands back to the podcast: CarPlay plays audio.
            if (!handBackInlineVideo() && !live.playback.isPlaying) {
              await live.togglePlayPause();
            }
          } else if (
            isCarPlayUpNextTap(live.playback, { episodeId: cmd.episodeId, source: cmd.source })
          ) {
            // An Up Next row: same queue, so the playlist, Play Next pins and removals hold.
            await live.playEpisode(cmd.episodeId, {
              playlistId: live.playback.activePlaylistId,
              queueIds: live.playback.queueEpisodeIds,
              keepQueueEdits: true,
            });
          } else {
            await live.playEpisode(cmd.episodeId);
          }
          showCarPlayNowPlaying();
        }
        break;
      }

      case 'toggle_play_pause': {
        await live.togglePlayPause();
        break;
      }

      case 'skip_forward': {
        await live.skipForward();
        break;
      }

      case 'skip_backward': {
        await live.skipBackward();
        break;
      }

      case 'cycle_speed': {
        live.flushLivePlaybackState?.();
        const latest = usePineStore.getState();
        const nextSpeed = getNextCarPlaySpeed(latest.playback.playbackSpeed);
        const currentEp = findEpisodeById(latest.episodes, latest.playback.currentEpisodeId);
        const currentPod = currentEp
          ? findPodcastById(latest.podcasts, currentEp.podcastId)
          : undefined;
        const preservePerShow = Boolean(
          currentPod &&
            currentPod.settings.playbackSpeed !== null &&
            currentPod.settings.playbackSpeed !== undefined
        );
        await latest.setPlaybackSpeed(nextSpeed, preservePerShow);
        pushNowPlayingOnly(true);
        break;
      }

      case 'toggle_star': {
        const epId = live.playback.currentEpisodeId;
        if (epId) {
          await live.toggleEpisodeStarred(epId);
          pushNowPlayingOnly(true);
        }
        break;
      }

      case 'add_bookmark': {
        live.flushLivePlaybackState?.();
        const latest = usePineStore.getState();
        const epId = latest.playback.currentEpisodeId;
        if (epId) {
          const posMs = Math.max(0, Math.round(latest.playback.positionMs));
          await latest.addBookmark(epId, posMs, `CarPlay Bookmark (${formatTimeMs(posMs)})`);
        }
        break;
      }

      case 'select_chapter': {
        if (shouldApplyChapterCommand(cmd, live.playback.currentEpisodeId)) {
          await live.seekToMs(Math.max(0, cmd.chapterStartMs));
        }
        break;
      }
    }
  } catch {
    // Never crash from an async CarPlay action
  }
}

function attachBridge(): void {
  lastAppState = AppState.currentState;

  const connSub = subscribeCarPlayConnection((evt) => {
    if (evt.connected) {
      everConnectedInSession = true;
      clearLibrarySyncTimer();
      pushFullLibrarySnapshot(true);
    } else if (librarySyncTimer !== null) {
      clearLibrarySyncTimer();
      libraryDirty = true;
    }
  });
  if (connSub) cleanupFns.push(() => connSub.remove());

  const cmdSub = subscribeCarPlayCommands((cmd) => {
    handleCarPlayCommand(cmd).catch(() => {});
  });
  if (cmdSub) cleanupFns.push(() => cmdSub.remove());

  const appStateSub = AppState.addEventListener('change', (next) => {
    const prev = lastAppState;
    lastAppState = next;
    // Flush the cold-launch disk cache snapshot at most once when leaving to background
    // while disconnected, only if this device has ever connected to CarPlay and library state changed.
    if (
      next === 'background' &&
      prev !== 'background' &&
      libraryDirty &&
      !isCarPlayConnected() &&
      hasNativeCarPlayModule() &&
      shouldPersistDisconnectedSnapshot()
    ) {
      pushFullLibrarySnapshot(false);
    }
  });
  cleanupFns.push(() => appStateSub.remove());

  const unsubStore = usePineStore.subscribe((state, prevState) => {
    if (!state.initialized) return;

    const libraryChanged =
      !prevState.initialized ||
      state.podcasts !== prevState.podcasts ||
      state.episodes !== prevState.episodes ||
      state.playlists !== prevState.playlists ||
      state.playback.currentEpisodeId !== prevState.playback.currentEpisodeId ||
      state.playback.queueEpisodeIds !== prevState.playback.queueEpisodeIds;

    if (libraryChanged) {
      scheduleLibrarySnapshotPush();
      return;
    }

    if (!isCarPlayConnected()) return;

    const nowPlayingChanged =
      state.playback.isPlaying !== prevState.playback.isPlaying ||
      state.playback.playbackSpeed !== prevState.playback.playbackSpeed;

    if (nowPlayingChanged) {
      pushNowPlayingOnly(false);
    }
  });
  cleanupFns.push(unsubStore);

  if (usePineStore.getState().initialized) {
    if (isCarPlayConnected()) {
      everConnectedInSession = true;
      pushFullLibrarySnapshot(true);
    } else {
      libraryDirty = true;
    }
  }
}

function detachBridge(): void {
  clearLibrarySyncTimer();
  libraryDirty = false;
  for (const fn of cleanupFns) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
  cleanupFns = [];
}

const acquireBridge = createRefCountedLifecycle(attachBridge, detachBridge);

/**
 * Starts the CarPlay bridge for one app mount and returns its release function (safe no-op
 * on non-iOS or when the native `SpruceCarPlay` module isn't linked). The bridge stays up
 * while any mount holds it, because a CarPlay headless mount and the phone mount overlap.
 */
export function startCarPlayBridge(): () => void {
  if (Platform.OS !== 'ios' || !hasNativeCarPlayModule()) {
    return () => {};
  }
  return acquireBridge();
}

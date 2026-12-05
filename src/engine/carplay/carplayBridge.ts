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

import { Platform } from 'react-native';
import {
  type CarPlayCommandEvent,
  hasNativeCarPlayModule,
  showCarPlayNowPlaying,
  subscribeCarPlayCommands,
  subscribeCarPlayConnection,
  updateCarPlayLibrarySnapshot,
  updateCarPlayNowPlayingState,
} from '../../../modules/spruce-carplay';
import { selectPodcastsById, usePineStore } from '../../store/usePineStore';
import {
  buildCarPlayLibrarySnapshot,
  buildCarPlayNowPlayingPayload,
  getNextCarPlaySpeed,
  shouldApplyChapterCommand,
} from './carplayModel';
import { createRefCountedLifecycle } from './carplayLifecycle';
import { formatTimeMs } from '../utils/formatters';

let cleanupFns: (() => void)[] = [];
let librarySyncTimer: ReturnType<typeof setTimeout> | null = null;
let lastLibraryJson = '';
let lastNowPlayingJson = '';

function pushFullLibrarySnapshot(force = false): void {
  if (!hasNativeCarPlayModule()) return;
  const state = usePineStore.getState();
  if (!state.initialized) return;

  try {
    const snap = buildCarPlayLibrarySnapshot({
      podcasts: state.podcasts,
      episodes: state.episodes,
      playlists: state.playlists,
      playback: state.playback,
      settings: state.settings,
    });
    const json = JSON.stringify(snap);
    if (!force && json === lastLibraryJson) return;
    // Remember only what native accepted, so a rejected snapshot is sent again next time.
    if (updateCarPlayLibrarySnapshot(json)) {
      lastLibraryJson = json;
      lastNowPlayingJson = JSON.stringify(snap.nowPlaying);
    }
  } catch {
    // CarPlay sync must never break playback or UI
  }
}

function pushNowPlayingOnly(force = false): void {
  if (!hasNativeCarPlayModule()) return;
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
  if (librarySyncTimer) clearTimeout(librarySyncTimer);
  librarySyncTimer = setTimeout(() => {
    librarySyncTimer = null;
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
            if (!live.playback.isPlaying) {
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
            if (!live.playback.isPlaying) {
              await live.togglePlayPause();
            }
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
        const nextSpeed = getNextCarPlaySpeed(live.playback.playbackSpeed);
        const currentEp = live.playback.currentEpisodeId
          ? live.episodes.find((e) => e.id === live.playback.currentEpisodeId)
          : undefined;
        const currentPod = currentEp
          ? live.podcasts.find((p) => p.id === currentEp.podcastId)
          : undefined;
        const preservePerShow = Boolean(
          currentPod &&
            currentPod.settings.playbackSpeed !== null &&
            currentPod.settings.playbackSpeed !== undefined
        );
        await live.setPlaybackSpeed(nextSpeed, preservePerShow);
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
        const epId = live.playback.currentEpisodeId;
        if (epId) {
          const posMs = Math.max(0, Math.round(live.playback.positionMs));
          await live.addBookmark(epId, posMs, `CarPlay Bookmark (${formatTimeMs(posMs)})`);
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
  const connSub = subscribeCarPlayConnection((evt) => {
    if (evt.connected) {
      pushFullLibrarySnapshot(true);
    }
  });
  if (connSub) cleanupFns.push(() => connSub.remove());

  const cmdSub = subscribeCarPlayCommands((cmd) => {
    handleCarPlayCommand(cmd).catch(() => {});
  });
  if (cmdSub) cleanupFns.push(() => cmdSub.remove());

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

    const nowPlayingChanged =
      state.playback.isPlaying !== prevState.playback.isPlaying ||
      state.playback.playbackSpeed !== prevState.playback.playbackSpeed;

    if (nowPlayingChanged) {
      pushNowPlayingOnly(false);
    }
  });
  cleanupFns.push(unsubStore);

  if (usePineStore.getState().initialized) {
    pushFullLibrarySnapshot(true);
  }
}

function detachBridge(): void {
  if (librarySyncTimer) {
    clearTimeout(librarySyncTimer);
    librarySyncTimer = null;
  }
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

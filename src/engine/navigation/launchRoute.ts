/**
 * Pure cold-launch route resolution for Spruce:
 *  - Honors the user's chosen `defaultOpenScreen` (Unplayed playlist by default, or
 *    Podcasts / any smart or custom playlist, with graceful fallback if deleted).
 *  - Whenever the user is in the middle of an episode (`isInMiddleOfEpisode`), opens
 *    `/player` on top of their chosen default base screen so dismissing `/player`
 *    reveals their chosen default screen underneath.
 *
 * ZERO React Native / Expo imports so it compiles & tests cleanly under `node --test`.
 */

import { DEFAULT_OPEN_SCREEN, DefaultOpenScreen, Episode, Playlist } from '../../models/types';
import { UNPLAYED_PLAYLIST_ID } from '../playlists/smartPlaylistEngine';

// Re-exported so the built-in playlists and the launch screen share one id.
export { UNPLAYED_PLAYLIST_ID };

let initialLaunchRouteCompleted = false;
let initialLaunchPushPending = false;
const launchPushListeners = new Set<() => void>();

function notifyLaunchPushListeners(): void {
  for (const listener of launchPushListeners) {
    listener();
  }
}

/**
 * Tracks whether cold-launch routing is about to immediately push a playlist on top of
 * `/(tabs)/playlists`, so `PlaylistsTabScreen` can skip its first all-playlists scan while
 * covered behind the splash screen.
 */
export function setInitialLaunchPushPending(pending: boolean): void {
  if (pending && initialLaunchRouteCompleted) return;
  if (initialLaunchPushPending === pending) return;
  initialLaunchPushPending = pending;
  notifyLaunchPushListeners();
}

/** Returns true while cold-launch routing is pushing a default playlist above `PlaylistsTabScreen`. */
export function isInitialLaunchPushPending(): boolean {
  return initialLaunchPushPending;
}

/** Subscribes to `initialLaunchPushPending` transitions (compatible with `useSyncExternalStore`). */
export function subscribeInitialLaunchPushPending(listener: () => void): () => void {
  launchPushListeners.add(listener);
  return () => {
    launchPushListeners.delete(listener);
  };
}

/** Marks one-time cold-launch routing as finished so `/` fallback never races `RootLayout`. */
export function markInitialLaunchRouteCompleted(): void {
  initialLaunchRouteCompleted = true;
  if (initialLaunchPushPending) {
    initialLaunchPushPending = false;
    notifyLaunchPushListeners();
  }
}

/** Returns true once `RootLayout`'s cold-launch routing effect has settled. */
export function isInitialLaunchRouteCompleted(): boolean {
  return initialLaunchRouteCompleted;
}

/** Delay after cold-launch routing settles before warming a covered deferred tab screen. */
export const POST_LAUNCH_WARM_DELAY_MS = 300;

/**
 * Returns whether a launch-deferred tab screen (such as `PlaylistsTabScreen`) should evaluate
 * immediately: never while the cold-launch stack push is still pending, and always once focused
 * or after its one-time post-launch warm has run.
 */
export function shouldEvaluateLaunchDeferredScreen(params: {
  launchPushPending: boolean;
  isFocused: boolean;
  hasEvaluated: boolean;
}): boolean {
  return !params.launchPushPending && (params.isFocused || params.hasEvaluated);
}

/**
 * Schedules a one-time post-launch warm-up once `launchPushPending` clears and the screen has
 * not yet evaluated, so a covered tab underneath a cold-launched stack route hydrates before an
 * interactive swipe-back gesture without blocking cold-launch first paint or splash hiding.
 */
export function schedulePostLaunchWarm(
  params: { launchPushPending: boolean; hasEvaluated: boolean },
  onWarm: () => void,
  delayMs = POST_LAUNCH_WARM_DELAY_MS
): (() => void) | undefined {
  if (params.launchPushPending || params.hasEvaluated) return undefined;
  const timer = setTimeout(onWarm, delayMs);
  return () => clearTimeout(timer);
}

/** Test-only helper to reset the cold-launch completion flag between test cases. */
export function resetInitialLaunchRouteCompletedForTests(): void {
  initialLaunchRouteCompleted = false;
  initialLaunchPushPending = false;
  launchPushListeners.clear();
}

export interface LaunchPlaybackSnapshot {
  currentEpisodeId: string | null;
  isPlaying: boolean;
  positionMs: number;
}

export interface ResolvedLaunchRoutes {
  baseTab: '/(tabs)/podcasts' | '/(tabs)/playlists';
  playlistId: string | null;
  openNowPlaying: boolean;
}

/**
 * Returns true if the user is in the middle of a non-archived episode:
 * either actively playing, or paused mid-episode (unplayed with position > 0).
 */
export function isInMiddleOfEpisode(params: {
  playback: LaunchPlaybackSnapshot;
  episodes: readonly Pick<Episode, 'id' | 'isArchived' | 'isPlayed' | 'positionMs'>[];
}): boolean {
  const { playback, episodes } = params;
  if (!playback.currentEpisodeId) return false;
  const ep = episodes.find((e) => e.id === playback.currentEpisodeId);
  if (!ep || ep.isArchived) return false;
  if (playback.isPlaying) return true;
  return !ep.isPlayed && (playback.positionMs > 0 || ep.positionMs > 0);
}

/**
 * Resolves the cold-launch base tab, optional playlist screen, and whether `/player`
 * should be pushed on top.
 */
export function resolveInitialLaunchRoutes(params: {
  defaultOpenScreen?: DefaultOpenScreen | null;
  playlists: readonly Pick<Playlist, 'id'>[];
  playback: LaunchPlaybackSnapshot;
  episodes: readonly Pick<Episode, 'id' | 'isArchived' | 'isPlayed' | 'positionMs'>[];
  hasLibraryContent?: boolean;
}): ResolvedLaunchRoutes {
  // Brand-new installs with zero podcasts/episodes always land on Podcasts onboarding
  // with the full tab bar instead of a pushed empty smart-playlist screen.
  if (params.hasLibraryContent === false) {
    return {
      baseTab: '/(tabs)/podcasts',
      playlistId: null,
      openNowPlaying: false,
    };
  }

  const pref = params.defaultOpenScreen ?? DEFAULT_OPEN_SCREEN;
  const openNowPlaying = isInMiddleOfEpisode({
    playback: params.playback,
    episodes: params.episodes,
  });

  if (pref.type === 'podcasts') {
    return {
      baseTab: '/(tabs)/podcasts',
      playlistId: null,
      openNowPlaying,
    };
  }

  const desiredId = pref.playlistId?.trim() || UNPLAYED_PLAYLIST_ID;
  const exact = params.playlists.find((pl) => pl.id === desiredId);
  if (exact) {
    return {
      baseTab: '/(tabs)/playlists',
      playlistId: exact.id,
      openNowPlaying,
    };
  }

  if (desiredId !== UNPLAYED_PLAYLIST_ID) {
    const unplayed = params.playlists.find((pl) => pl.id === UNPLAYED_PLAYLIST_ID);
    if (unplayed) {
      return {
        baseTab: '/(tabs)/playlists',
        playlistId: unplayed.id,
        openNowPlaying,
      };
    }
  }

  return {
    baseTab: '/(tabs)/podcasts',
    playlistId: null,
    openNowPlaying,
  };
}

/**
 * Returns true ONLY when `initialUrl` from `Linking.getInitialURL()` is a recognized
 * app deep link, shortcut, or file import (`spruce://`, `pine://`, `file://`, `content://`)
 * that should take precedence over default launch routing — explicitly excluding Expo
 * dev-client launcher URLs (`exp://`, `exp+<slug>://`, `spruce://expo-development-client`,
 * `pine://expo-development-client`) and unrecognized web schemes.
 */
export function isDeepLinkLaunchUrl(url: string | null | undefined): boolean {
  const trimmed = url?.trim();
  if (!trimmed) return false;
  if (/^(spruce|pine):\/\/expo-development-client(?:[/?#]|$)/i.test(trimmed)) return false;
  return /^(spruce|pine|file|content):\/\//i.test(trimmed);
}

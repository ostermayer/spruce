import { Platform } from 'react-native';
import {
  type EventSubscription,
  requireOptionalNativeModule,
} from 'expo-modules-core';

export interface CarPlayConnectionEvent {
  connected: boolean;
}

export type CarPlayCommandType =
  | 'play_episode'
  | 'play_playlist'
  | 'toggle_play_pause'
  | 'skip_forward'
  | 'skip_backward'
  | 'cycle_speed'
  | 'add_bookmark'
  | 'toggle_star'
  | 'select_chapter';

export interface CarPlayCommandEvent {
  type: CarPlayCommandType;
  episodeId?: string;
  playlistId?: string;
  podcastId?: string;
  chapterStartMs?: number;
  /** Set to 'up_next' only on `play_episode` rows of the Up Next (queue) list. */
  source?: 'up_next';
}

interface SpruceCarPlayNativeModule {
  isCarPlaySupported(): boolean;
  isCarPlayConnected(): boolean;
  hasEverConnectedCarPlay?: () => boolean;
  updateLibrarySnapshot(json: string): boolean;
  updateNowPlayingState(json: string): boolean;
  showNowPlaying(): boolean;
  addListener(
    eventName: 'onCarPlayConnectionChange',
    listener: (event: CarPlayConnectionEvent) => void
  ): EventSubscription;
  addListener(
    eventName: 'onCarPlayCommand',
    listener: (event: CarPlayCommandEvent) => void
  ): EventSubscription;
}

const nativeModule =
  Platform.OS === 'ios'
    ? requireOptionalNativeModule<SpruceCarPlayNativeModule>('SpruceCarPlay')
    : null;

export function hasNativeCarPlayModule(): boolean {
  return nativeModule !== null;
}

export function isCarPlayConnected(): boolean {
  if (!nativeModule) return false;
  try {
    return nativeModule.isCarPlayConnected();
  } catch {
    return false;
  }
}

export function hasEverConnectedCarPlay(): boolean {
  if (!nativeModule) return false;
  if (typeof nativeModule.hasEverConnectedCarPlay !== 'function') return true;
  try {
    return nativeModule.hasEverConnectedCarPlay();
  } catch {
    return false;
  }
}

export function updateCarPlayLibrarySnapshot(json: string): boolean {
  if (!nativeModule) return false;
  try {
    return nativeModule.updateLibrarySnapshot(json);
  } catch {
    return false;
  }
}

export function updateCarPlayNowPlayingState(json: string): boolean {
  if (!nativeModule) return false;
  try {
    return nativeModule.updateNowPlayingState(json);
  } catch {
    return false;
  }
}

export function showCarPlayNowPlaying(): boolean {
  if (!nativeModule) return false;
  try {
    return nativeModule.showNowPlaying();
  } catch {
    return false;
  }
}

export function subscribeCarPlayConnection(
  listener: (event: CarPlayConnectionEvent) => void
): EventSubscription | null {
  if (!nativeModule) return null;
  try {
    return nativeModule.addListener('onCarPlayConnectionChange', listener);
  } catch {
    return null;
  }
}

export function subscribeCarPlayCommands(
  listener: (event: CarPlayCommandEvent) => void
): EventSubscription | null {
  if (!nativeModule) return null;
  try {
    return nativeModule.addListener('onCarPlayCommand', listener);
  } catch {
    return null;
  }
}

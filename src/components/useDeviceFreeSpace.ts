import { useEffect, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useIsFocused } from 'expo-router';
import { getDeviceDiskInfo, onStorageChanged } from '../engine/downloads/downloadManager';
import { FreeSpaceReadings } from '../engine/downloads/diskSpace';

/** What a screen knows about its downloads; a change in any of them moves free space. */
export interface DownloadFootprint {
  downloadedCount: number;
  downloadedBytes: number;
  /** Queued, downloading and failed episodes: cancelling a paused one deletes its partial file. */
  unfinishedCount: number;
}

const freeSpace = new FreeSpaceReadings();

const readFreeBytes = async (): Promise<number> =>
  (await getDeviceDiskInfo()).availableDiskBytes;

const refreshFreeSpace = (): void => {
  void freeSpace.refresh(readFreeBytes);
};

/**
 * While a screen is focused, reads again when Spruce comes back from the background (space
 * freed in another app) and when Spruce's own files change: a transfer settles, or a download
 * or partial file is deleted, even one no status change shows (`onStorageChanged`). Returns
 * the cleanup.
 */
function watchWhileFocused(): () => void {
  // Focus can land while Spruce is already in the background (a transition that finishes late).
  let wasInBackground = AppState.currentState === 'background';
  const appState = AppState.addEventListener('change', (next) => {
    if (next === 'background') wasInBackground = true;
    if (next !== 'active' || !wasInBackground) return;
    wasInBackground = false;
    refreshFreeSpace();
  });
  const stopStorage = onStorageChanged(refreshFreeSpace);
  return () => {
    appState.remove();
    stopStorage();
  };
}

/**
 * Free device space in bytes, as the phone's Settings shows it; 0 while unknown, and the row
 * hides. One shared reading for every screen (`FreeSpaceReadings`). Only the focused screen
 * reads: when it gains focus, when its downloads change, when Spruce returns from the
 * background, and when Spruce's files change on disk. A mounted screen behind another reads
 * nothing.
 */
export function useDeviceFreeSpace({
  downloadedCount,
  downloadedBytes,
  unfinishedCount,
}: DownloadFootprint): number {
  const freeBytes = useSyncExternalStore(
    freeSpace.subscribe,
    freeSpace.getSnapshot,
    freeSpace.getSnapshot
  );
  const isFocused = useIsFocused();

  useEffect(() => {
    if (isFocused) refreshFreeSpace();
  }, [isFocused, downloadedCount, downloadedBytes, unfinishedCount]);

  useEffect(() => (isFocused ? watchWhileFocused() : undefined), [isFocused]);

  return freeBytes;
}

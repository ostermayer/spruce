import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useFocusEffect } from 'expo-router';
import { getDeviceDiskInfo } from '../engine/downloads/downloadManager';
import { FreeSpaceReadings } from '../engine/downloads/diskSpace';

/** What a screen knows about its downloads; a change in any of them moves free space. */
export interface DownloadFootprint {
  downloadedCount: number;
  downloadedBytes: number;
  /** Queued, downloading and failed episodes: a cancel deletes a partial file. */
  unfinishedCount: number;
}

const freeSpace = new FreeSpaceReadings();

const readFreeBytes = async (): Promise<number> =>
  (await getDeviceDiskInfo()).availableDiskBytes;

/** Stable, so `useFocusEffect` runs it once per focus. */
const refreshFreeSpace = (): void => {
  void freeSpace.refresh(readFreeBytes);
};

/**
 * Free device space in bytes, as the phone's Settings shows it; 0 while unknown, and the row
 * hides. One shared reading for every screen (`FreeSpaceReadings`). Reads again when the screen
 * gains focus, and when its downloads change, so space freed elsewhere or by a cancel shows.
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

  useFocusEffect(refreshFreeSpace);

  // The focus read covers the first render; this one reads again only on a later change.
  const sawFirstFootprint = useRef(false);
  useEffect(() => {
    if (sawFirstFootprint.current) refreshFreeSpace();
    sawFirstFootprint.current = true;
  }, [downloadedCount, downloadedBytes, unfinishedCount]);

  return freeBytes;
}

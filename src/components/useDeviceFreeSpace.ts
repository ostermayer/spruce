import { useEffect, useState } from 'react';
import { getDeviceDiskInfo } from '../engine/downloads/downloadManager';
import { isKnownByteCount } from '../engine/downloads/diskSpace';

/** The last reading on any screen, so a screen opened again shows its row at once. */
let lastFreeBytes = 0;

/**
 * Free device space in bytes, as the phone's Settings shows it; 0 until the first reading.
 * Reads again when the downloaded count or size changes, since downloads and deletes move
 * free space. Keeps the last value while it reads, so the row never blinks out. A reading
 * that lands after unmount, or after a newer read started, is dropped.
 */
export function useDeviceFreeSpace(downloadedCount: number, downloadedBytes: number): number {
  const [freeBytes, setFreeBytes] = useState(lastFreeBytes);

  useEffect(() => {
    let current = true;
    getDeviceDiskInfo()
      .then(({ availableDiskBytes }) => {
        if (!current || !isKnownByteCount(availableDiskBytes)) return;
        lastFreeBytes = availableDiskBytes;
        setFreeBytes(availableDiskBytes);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [downloadedCount, downloadedBytes]);

  return freeBytes;
}

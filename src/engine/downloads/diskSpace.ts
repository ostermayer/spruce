/**
 * Free device space, as the phone's Settings shows it.
 *
 * iOS counts space it can free on demand (purgeable caches, offloadable iCloud files) as
 * available. `Paths.availableDiskSpace` (`systemFreeSize`) leaves that space out, so it can
 * read 11 GB on a phone whose Settings reads 59 GB. The legacy `getFreeDiskStorageAsync()`
 * reads the Settings figure (iOS `volumeAvailableCapacityForImportantUsage`; Android `StatFs`
 * on the data partition). The strict figure stays as the fallback.
 * Zero React Native / Expo imports so the choice stays unit-testable in Node.
 */

export interface FreeSpaceSources {
  /** The figure the phone's Settings shows. May reject. */
  readSettingsFreeBytes: () => Promise<number>;
  /** The strict free figure, without space the system can free on demand. May throw. */
  readStrictFreeBytes: () => number;
}

/** A byte count a screen can show: finite and above zero. */
export function isKnownByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** The Settings figure when known, else the strict figure, else 0 (unknown). */
export function chooseFreeDiskBytes(settingsBytes: unknown, strictBytes: unknown): number {
  if (isKnownByteCount(settingsBytes)) return settingsBytes;
  return isKnownByteCount(strictBytes) ? strictBytes : 0;
}

/** Reads the strict figure only when the Settings figure is missing or invalid. */
export async function readFreeDiskBytes(sources: FreeSpaceSources): Promise<number> {
  let settingsBytes: unknown;
  try {
    settingsBytes = await sources.readSettingsFreeBytes();
  } catch {
    settingsBytes = undefined;
  }
  if (isKnownByteCount(settingsBytes)) return settingsBytes;
  let strictBytes: unknown;
  try {
    strictBytes = sources.readStrictFreeBytes();
  } catch {
    strictBytes = undefined;
  }
  return chooseFreeDiskBytes(settingsBytes, strictBytes);
}

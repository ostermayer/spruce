/**
 * Native OS Cloud Backup Persistence (iOS iCloud Device Backup & Android Google Auto Backup)
 * plus 1-tap iCloud Drive / Google Drive JSON snapshot export & restore.
 *
 * Uses Expo SDK 58 `expo-file-system` (`File`, `Paths`):
 *  - Writes compact `pine_cloud_backup.json` in `Paths.document` (backed up by iOS iCloud
 *    Device Backup and Android Google Auto Backup via `plugins/withCloudBackup.js`)
 *  - Large downloaded media (`pine_media/`) and Pear RocksDB store (`pine_pear_store/`) are
 *    excluded from OS cloud backups so backups remain fast and well under Android's 25 MB limit.
 */

import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import {
  buildCloudBackupSnapshot,
  CLOUD_BACKUP_FILENAME,
  CLOUD_BACKUP_READ_ORDER,
  CloudBackupEpisodeState,
  CloudBackupSnapshot,
  extractNotesCreditKeyFromBackupText,
  isAnyCloudBackupEnabled,
  parseCloudBackupSnapshot,
  pickFirstValidSnapshot,
  serializeCloudBackupSnapshot,
  shouldAutoRestoreCloudBackup,
  shouldScheduleCloudBackupForSettingsChange,
} from './cloudBackupModel';
import { Episode, GlobalSettings, Playlist, Podcast } from '../../models/types';
import { loadPersistedCreditKey } from '../notes/notesStorage';

export {
  buildCloudBackupSnapshot,
  CLOUD_BACKUP_FILENAME,
  isAnyCloudBackupEnabled,
  parseCloudBackupSnapshot,
  serializeCloudBackupSnapshot,
  shouldAutoRestoreCloudBackup,
  shouldScheduleCloudBackupForSettingsChange,
};
export type { CloudBackupSnapshot };

export function getCloudBackupProviderLabel(): string {
  return Platform.OS === 'ios' ? 'iCloud Backup' : 'Google Backup';
}

export function getCloudDriveLabel(): string {
  return Platform.OS === 'ios' ? 'iCloud Drive' : 'Google Drive';
}

function getCloudBackupFile(): File {
  return new File(Paths.document, CLOUD_BACKUP_FILENAME);
}

const [, PREVIOUS_SNAPSHOT_NAME, TEMP_SNAPSHOT_NAME] = CLOUD_BACKUP_READ_ORDER;

function deleteQuietly(file: File): void {
  try {
    if (file.exists) file.delete();
  } catch {
    // A leftover file is harmless; the next write replaces it.
  }
}

/**
 * The temp name is about to be reused. With no main file and no readable previous one, a
 * leftover temp file (a write cut short) may be the only readable copy, so it is kept.
 */
async function keepOrphanedTempSnapshot(): Promise<void> {
  const temp = new File(Paths.document, TEMP_SNAPSHOT_NAME);
  if (getCloudBackupFile().exists || !temp.exists) return;
  const previousText = await readTextIfPresent(PREVIOUS_SNAPSHOT_NAME);
  if (pickFirstValidSnapshot([previousText])) return;
  await temp.move(new File(Paths.document, PREVIOUS_SNAPSHOT_NAME), { overwrite: true });
}

/**
 * Replaces the snapshot so that a kill at any step leaves a readable copy: the old file is
 * kept as `.bak` until the new one is in place (see `CLOUD_BACKUP_READ_ORDER`).
 */
async function replaceSnapshotFile(payload: string): Promise<void> {
  await keepOrphanedTempSnapshot();
  const tmpFile = new File(Paths.document, TEMP_SNAPSHOT_NAME);
  deleteQuietly(tmpFile);
  tmpFile.create({ overwrite: true });
  await tmpFile.write(payload);
  const current = getCloudBackupFile();
  if (current.exists) {
    await current.move(new File(Paths.document, PREVIOUS_SNAPSHOT_NAME), { overwrite: true });
  }
  await tmpFile.move(getCloudBackupFile());
  deleteQuietly(new File(Paths.document, PREVIOUS_SNAPSHOT_NAME));
}

export async function writeCloudBackupSnapshot(params: {
  deviceId: string;
  settings: GlobalSettings;
  podcasts: Podcast[];
  episodes: Episode[];
  playlists: Playlist[];
  pendingEpisodeStates?: CloudBackupEpisodeState[];
  notesCreditKey?: string | null;
  nowMs?: number;
}): Promise<{ backedUpAt: number; sizeBytes: number; written: boolean }> {
  const now = params.nowMs ?? Date.now();

  if (!isAnyCloudBackupEnabled(params.settings.cloudBackup)) {
    // Fallback copies go too, so a later restore cannot read a snapshot the user turned off.
    for (const name of CLOUD_BACKUP_READ_ORDER) deleteQuietly(new File(Paths.document, name));
    return { backedUpAt: now, sizeBytes: 0, written: false };
  }

  const resolvedCreditKey =
    params.notesCreditKey !== undefined
      ? params.notesCreditKey
      : await loadPersistedCreditKey().catch(() => null);

  const snapshot = buildCloudBackupSnapshot({
    ...params,
    notesCreditKey: resolvedCreditKey,
    nowMs: now,
  });
  const payload = serializeCloudBackupSnapshot(snapshot);

  await replaceSnapshotFile(payload);

  const sizeBytes = getCloudBackupFile().size || payload.length;
  return { backedUpAt: now, sizeBytes, written: true };
}

async function readTextIfPresent(name: string): Promise<string | null> {
  try {
    const file = new File(Paths.document, name);
    return file.exists ? await file.text() : null;
  } catch {
    return null;
  }
}

export async function readCloudBackupSnapshot(): Promise<CloudBackupSnapshot | null> {
  // Stop after the first valid snapshot in CLOUD_BACKUP_READ_ORDER instead of eagerly reading
  // `.bak` and `.tmp` when the primary snapshot already parses cleanly.
  for (const name of CLOUD_BACKUP_READ_ORDER) {
    const raw = await readTextIfPresent(name);
    if (!raw) continue;
    try {
      return parseCloudBackupSnapshot(raw);
    } catch {
      // Fall through to .bak / .tmp if this file was truncated or damaged.
    }
  }
  return null;
}

/**
 * Checks whether any valid cloud backup file holds a `notesCreditKey` without `JSON.parse`-ing
 * large episode arrays on populated libraries that have no backed-up Notes key.
 */
export async function readCloudBackupNotesCreditKey(): Promise<string | null> {
  for (const name of CLOUD_BACKUP_READ_ORDER) {
    const raw = await readTextIfPresent(name);
    if (!raw) continue;
    const inspected = extractNotesCreditKeyFromBackupText(raw);
    if (inspected.valid) return inspected.creditKey;
  }
  return null;
}

export function getCloudBackupSnapshotInfo(): {
  exists: boolean;
  sizeBytes: number;
} {
  try {
    const file = getCloudBackupFile();
    if (!file.exists) return { exists: false, sizeBytes: 0 };
    return { exists: true, sizeBytes: file.size || 0 };
  } catch {
    return { exists: false, sizeBytes: 0 };
  }
}

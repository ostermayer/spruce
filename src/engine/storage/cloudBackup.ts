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
  CloudBackupSnapshot,
  isAnyCloudBackupEnabled,
  parseCloudBackupSnapshot,
  serializeCloudBackupSnapshot,
  shouldAutoRestoreCloudBackup,
} from './cloudBackupModel';
import { Episode, GlobalSettings, Playlist, Podcast } from '../../models/types';
import {
  getPersistedUnlockReceipt,
  UnlockReceipt,
} from '../unlock/zapstoreUnlock';
import { loadPersistedCreditKey } from '../notes/notesStorage';

export {
  buildCloudBackupSnapshot,
  CLOUD_BACKUP_FILENAME,
  isAnyCloudBackupEnabled,
  parseCloudBackupSnapshot,
  serializeCloudBackupSnapshot,
  shouldAutoRestoreCloudBackup,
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

export async function writeCloudBackupSnapshot(params: {
  deviceId: string;
  settings: GlobalSettings;
  podcasts: Podcast[];
  episodes: Episode[];
  playlists: Playlist[];
  unlockReceipt?: UnlockReceipt | null;
  notesCreditKey?: string | null;
  nowMs?: number;
}): Promise<{ backedUpAt: number; sizeBytes: number; written: boolean }> {
  const now = params.nowMs ?? Date.now();
  const file = getCloudBackupFile();

  if (!isAnyCloudBackupEnabled(params.settings.cloudBackup)) {
    try {
      if (file.exists) file.delete();
    } catch {
      // ignore cleanup error
    }
    return { backedUpAt: now, sizeBytes: 0, written: false };
  }

  const resolvedReceipt =
    params.unlockReceipt !== undefined
      ? params.unlockReceipt
      : await getPersistedUnlockReceipt().catch(() => null);
  const resolvedCreditKey =
    params.notesCreditKey !== undefined
      ? params.notesCreditKey
      : await loadPersistedCreditKey().catch(() => null);

  const snapshot = buildCloudBackupSnapshot({
    ...params,
    unlockReceipt: resolvedReceipt,
    notesCreditKey: resolvedCreditKey,
    nowMs: now,
  });
  const payload = serializeCloudBackupSnapshot(snapshot);

  // Atomic write via temp file to avoid truncated snapshots during OS backup sweeps
  const tmpFile = new File(Paths.document, `${CLOUD_BACKUP_FILENAME}.tmp`);
  try {
    if (tmpFile.exists) tmpFile.delete();
  } catch {
    // ignore
  }
  tmpFile.create({ overwrite: true });
  await tmpFile.write(payload);
  try {
    if (file.exists) file.delete();
  } catch {
    // ignore
  }
  await tmpFile.move(file);

  const sizeBytes = file.size || payload.length;
  return { backedUpAt: now, sizeBytes, written: true };
}

export async function readCloudBackupSnapshot(): Promise<CloudBackupSnapshot | null> {
  try {
    const file = getCloudBackupFile();
    if (!file.exists) return null;
    const text = await file.text();
    if (!text.trim()) return null;
    return parseCloudBackupSnapshot(text);
  } catch {
    return null;
  }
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

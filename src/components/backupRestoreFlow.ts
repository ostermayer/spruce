/**
 * Shared JSON backup restore flow for Settings screens: pick a file, show what it holds,
 * confirm, save a copy of the current library, then restore. Restore replaces settings
 * and episode progress, so it never starts without a confirmation.
 */

import { Alert } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import {
  parsePineBackup,
  PineBackupSummary,
  summarizePineBackup,
} from '../engine/sync/gpodderSync';
import { readTextFileFromUri, shareTextAsFile } from '../engine/downloads/downloadManager';
import { skippedRestoreShowsNote } from '../engine/library/libraryEdits';
import { usePineStore } from '../store/usePineStore';

const PRE_RESTORE_FILENAME = 'spruce-before-restore.json';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function pickBackupText(): Promise<string | null> {
  const picked = await DocumentPicker.getDocumentAsync({
    type: ['application/json', '*/*'],
    copyToCacheDirectory: true,
  });
  if (picked.canceled || !picked.assets?.[0]) return null;
  return readTextFileFromUri(picked.assets[0].uri);
}

function describeBackup(summary: PineBackupSummary): string {
  const date = summary.exportedAtMs
    ? new Date(summary.exportedAtMs).toLocaleDateString()
    : 'an unknown date';
  return (
    `Backup from ${date}: ${summary.podcastCount} shows, ${summary.playlistCount} playlists, ` +
    `progress for ${summary.episodeStateCount} episodes.\n\n` +
    'This replaces your settings and the progress of those episodes. ' +
    'Spruce saves a copy of your current library first.'
  );
}

function confirmRestore(summary: PineBackupSummary): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      'Restore this backup?',
      describeBackup(summary),
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: 'Restore', style: 'destructive', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) }
    );
  });
}

/** Written before the restore starts, so the copy exists even if the restore fails. */
async function savePreRestoreCopy(json: string): Promise<void> {
  const file = new File(Paths.cache, PRE_RESTORE_FILENAME);
  file.create({ overwrite: true });
  await file.write(json);
}

function showRestoreDone(
  res: { podcastsRestored: number; podcastsSkipped: number; podcastsDeferred: number; playlistsRestored: number },
  previousJson: string
): void {
  Alert.alert(
    'Backup restored',
    `Restored ${res.podcastsRestored} shows and ${res.playlistsRestored} playlists.` +
      `${skippedRestoreShowsNote(res.podcastsSkipped, res.podcastsDeferred)} ` +
      'To undo, save your previous library and restore it later.',
    [
      {
        text: 'Save previous library',
        onPress: () => {
          shareTextAsFile(
            PRE_RESTORE_FILENAME,
            previousJson,
            'application/json',
            'Save your library from before the restore'
          ).catch(() => {});
        },
      },
      { text: 'Done', style: 'cancel' },
    ]
  );
}

/** Reads and validates the file; tells the user when it cannot be restored. */
async function loadBackupForRestore(): Promise<{ text: string; summary: PineBackupSummary } | null> {
  try {
    const text = await pickBackupText();
    if (!text) return null;
    return { text, summary: summarizePineBackup(parsePineBackup(text)) };
  } catch (err) {
    Alert.alert('Can’t restore this file', `${errorMessage(err)} Choose a Spruce backup file.`);
    return null;
  }
}

/**
 * Picks a JSON backup and restores it after confirmation. `setBusy` turns on only after
 * the user confirms, so screens can show progress for the restore itself.
 */
export async function runBackupRestoreFlow(setBusy: (busy: boolean) => void): Promise<void> {
  const loaded = await loadBackupForRestore();
  if (!loaded || !(await confirmRestore(loaded.summary))) return;
  setBusy(true);
  try {
    const store = usePineStore.getState();
    const previousJson = store.exportFullBackupJson();
    await savePreRestoreCopy(previousJson);
    const res = await store.importFullBackupJson(loaded.text);
    showRestoreDone(res, previousJson);
  } catch (err) {
    Alert.alert('Restore stopped', `${errorMessage(err)} Check the file and try again.`);
  } finally {
    setBusy(false);
  }
}

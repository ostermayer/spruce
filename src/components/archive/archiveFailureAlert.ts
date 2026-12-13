import { Alert } from 'react-native';
import { router } from 'expo-router';
import { ArchiveKeyChangedError, ArchivePaymentDueError } from '../../engine/notes/archiveLink';
import { ARCHIVE_LINK_UNAVAILABLE_MESSAGE } from '../../engine/notes/archivePlayback';

const ADD_CREDITS_LABEL = 'Add Credits';
const CREDITS_ROUTE = '/credits';

/**
 * An archived episode that failed to play or download. Unpaid storage offers Credits right
 * away. A recovery-key change meanwhile is no failure: the old Archive's answer is dropped.
 */
export function alertArchiveFailure(title: string, err: unknown): void {
  if (err instanceof ArchiveKeyChangedError) return;
  if (err instanceof ArchivePaymentDueError) {
    Alert.alert(title, err.message, [
      { text: 'Cancel', style: 'cancel' },
      { text: ADD_CREDITS_LABEL, onPress: () => router.push(CREDITS_ROUTE) },
    ]);
    return;
  }
  Alert.alert(title, err instanceof Error && err.message ? err.message : ARCHIVE_LINK_UNAVAILABLE_MESSAGE);
}

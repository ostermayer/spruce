/**
 * Removes the receipt left on the device by the retired one-time Zapstore unlock.
 * The app is free, so the receipt means nothing (decisions.md, ADR-021).
 *
 * Runs at every launch: both deletes are cheap no-ops once the receipt is gone, and an
 * OS restore of an old backup can bring the receipt back. Best effort: a leftover
 * receipt is harmless, so this never throws.
 */

import * as SecureStore from 'expo-secure-store';
import { File, Paths } from 'expo-file-system';

const LEGACY_UNLOCK_RECEIPT_KEY = 'pine_zapstore_unlock_receipt_v1';
const LEGACY_UNLOCK_RECEIPT_FILENAME = `${LEGACY_UNLOCK_RECEIPT_KEY}.json`;

export async function removeLegacyUnlockReceipt(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(LEGACY_UNLOCK_RECEIPT_KEY);
  } catch {
    // Keychain or Keystore unavailable: the receipt stays, unused.
  }
  try {
    const file = new File(Paths.document, LEGACY_UNLOCK_RECEIPT_FILENAME);
    if (file.exists) file.delete();
  } catch {
    // The file stays, unused.
  }
}

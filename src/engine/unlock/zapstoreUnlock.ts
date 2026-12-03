/**
 * Pine Podcast Player — Zapstore $2.99-in-sats Lightning Unlock Runtime
 *
 * Re-exports all pure channel, invoice, receipt, and API functions from
 * `zapstoreUnlockModel.ts` and provides resilient native persistence backed by
 * `expo-secure-store` with an `expo-file-system` Documents fallback (so Android
 * FOSS ROMs without Keystore support never lose a paid unlock receipt).
 */

import * as SecureStore from 'expo-secure-store';
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import {
  clearUnlockReceiptFromStorage,
  DistributionChannel,
  getDistributionChannel as getChannelPure,
  isAppUnlocked,
  isZapstoreUnlockRequired,
  loadUnlockReceiptFromStorage,
  saveUnlockReceiptToStorage,
  UNLOCK_RECEIPT_STORAGE_KEY,
  UnlockReceipt,
  UnlockStorageAdapter,
} from './zapstoreUnlockModel';

export * from './zapstoreUnlockModel';

const FALLBACK_RECEIPT_FILENAME = `${UNLOCK_RECEIPT_STORAGE_KEY}.json`;

function getFallbackReceiptFile(): File | null {
  try {
    return new File(Paths.document, FALLBACK_RECEIPT_FILENAME);
  } catch {
    return null;
  }
}

/**
 * Primary SecureStore + Documents file fallback adapter.
 * Uses `AFTER_FIRST_UNLOCK` so OS backups can carry the unlock receipt across restores,
 * and mirrors to a tiny JSON file in Documents if Keystore is unavailable on custom ROMs.
 */
export const nativeUnlockStorage: UnlockStorageAdapter = {
  async getItem(key: string): Promise<string | null> {
    try {
      const fromSecureStore = await SecureStore.getItemAsync(key);
      if (fromSecureStore) return fromSecureStore;
    } catch {
      // Fall through to file fallback
    }

    try {
      const file = getFallbackReceiptFile();
      if (file && file.exists) {
        const text = await file.text();
        if (text.trim()) return text.trim();
      }
    } catch {
      // Ignore fallback read errors
    }
    return null;
  },

  async setItem(key: string, value: string): Promise<void> {
    let savedToSecureStore = false;
    try {
      await SecureStore.setItemAsync(key, value, {
        keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
      });
      savedToSecureStore = true;
    } catch {
      // Fall through to file fallback
    }

    try {
      const file = getFallbackReceiptFile();
      if (file) {
        file.create({ overwrite: true });
        await file.write(value);
        return;
      }
    } catch (fileErr) {
      if (!savedToSecureStore) {
        throw fileErr;
      }
    }
  },

  async deleteItem(key: string): Promise<void> {
    try {
      await SecureStore.deleteItemAsync(key);
    } catch {
      // Ignore missing SecureStore key
    }

    try {
      const file = getFallbackReceiptFile();
      if (file && file.exists) {
        file.delete();
      }
    } catch {
      // Ignore missing fallback file
    }
  },
};

/**
 * Resolves the active distribution channel using `Platform.OS` as the fallback
 * when `EXPO_PUBLIC_DISTRIBUTION_CHANNEL` is unset (iOS -> `'appstore'`, others -> `'direct'`).
 */
export function getDistributionChannel(
  envOverride?: string
): DistributionChannel {
  return getChannelPure(envOverride, Platform.OS);
}

export async function getPersistedUnlockReceipt(): Promise<UnlockReceipt | null> {
  return loadUnlockReceiptFromStorage(nativeUnlockStorage);
}

export async function savePersistedUnlockReceipt(
  receipt: UnlockReceipt
): Promise<void> {
  await saveUnlockReceiptToStorage(nativeUnlockStorage, receipt);
}

export async function clearPersistedUnlockReceipt(): Promise<void> {
  await clearUnlockReceiptFromStorage(nativeUnlockStorage);
}

export interface UnlockStateSnapshot {
  channel: DistributionChannel;
  isUnlocked: boolean;
  requiresUnlock: boolean;
  receipt: UnlockReceipt | null;
}

/**
 * Convenience loader for app startup (`src/app/_layout.tsx`) and Settings/More.
 */
export async function loadUnlockState(
  channelOverride?: DistributionChannel
): Promise<UnlockStateSnapshot> {
  const channel = channelOverride ?? getDistributionChannel();
  const receipt = await getPersistedUnlockReceipt();
  return {
    channel,
    receipt,
    isUnlocked: isAppUnlocked(receipt, channel),
    requiresUnlock: isZapstoreUnlockRequired(receipt, channel),
  };
}

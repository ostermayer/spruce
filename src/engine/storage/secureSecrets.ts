/**
 * Native OS Keychain / Android Keystore credential storage built on `expo-secure-store`.
 * Keeps private RSS passwords, Pear P2P sync keys, and gPodder passwords completely
 * out of SQLite and out of exported backup files.
 */

import * as SecureStore from 'expo-secure-store';

const KEY_PREFIX = 'pine_sec_';

function sanitizeKey(raw: string): string {
  // SecureStore keys allow only alphanumeric, '.', '-', and '_'
  return `${KEY_PREFIX}${raw.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
}

export const SecureSecrets = {
  async setPodcastPassword(podcastId: string, password: string | undefined): Promise<void> {
    const key = sanitizeKey(`pod_pwd_${podcastId}`);
    if (!password) {
      await this.deleteKey(key);
      return;
    }
    await SecureStore.setItemAsync(key, password, {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
  },

  async getPodcastPassword(podcastId: string): Promise<string | undefined> {
    try {
      const val = await SecureStore.getItemAsync(sanitizeKey(`pod_pwd_${podcastId}`));
      return val ?? undefined;
    } catch {
      return undefined;
    }
  },

  async deletePodcastPassword(podcastId: string): Promise<void> {
    await this.deleteKey(sanitizeKey(`pod_pwd_${podcastId}`));
  },

  async setPearSyncKey(syncKey: string | undefined): Promise<void> {
    const key = sanitizeKey('pear_sync_key');
    if (!syncKey) {
      await this.deleteKey(key);
      return;
    }
    await SecureStore.setItemAsync(key, syncKey, {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
  },

  async getPearSyncKey(): Promise<string | undefined> {
    try {
      const val = await SecureStore.getItemAsync(sanitizeKey('pear_sync_key'));
      return val ?? undefined;
    } catch {
      return undefined;
    }
  },

  async setGPodderPassword(password: string | undefined): Promise<void> {
    const key = sanitizeKey('gpodder_password');
    if (!password) {
      await this.deleteKey(key);
      return;
    }
    await SecureStore.setItemAsync(key, password, {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
  },

  async getGPodderPassword(): Promise<string | undefined> {
    try {
      const val = await SecureStore.getItemAsync(sanitizeKey('gpodder_password'));
      return val ?? undefined;
    } catch {
      return undefined;
    }
  },

  async setPodcastIndexCredentials(
    apiKey: string | undefined,
    apiSecret: string | undefined
  ): Promise<void> {
    const keyName = sanitizeKey('podcast_index_key');
    const secName = sanitizeKey('podcast_index_secret');
    if (!apiKey?.trim() || !apiSecret?.trim()) {
      await this.deleteKey(keyName);
      await this.deleteKey(secName);
      return;
    }
    await SecureStore.setItemAsync(keyName, apiKey.trim(), {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
    await SecureStore.setItemAsync(secName, apiSecret.trim(), {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
  },

  async getPodcastIndexCredentials(): Promise<
    { apiKey: string; apiSecret: string } | undefined
  > {
    try {
      const [apiKey, apiSecret] = await Promise.all([
        SecureStore.getItemAsync(sanitizeKey('podcast_index_key')),
        SecureStore.getItemAsync(sanitizeKey('podcast_index_secret')),
      ]);
      if (apiKey && apiSecret) {
        return { apiKey, apiSecret };
      }
      return undefined;
    } catch {
      return undefined;
    }
  },

  async deleteKey(sanitizedKey: string): Promise<void> {
    try {
      await SecureStore.deleteItemAsync(sanitizedKey);
    } catch {
      // Ignore missing keys
    }
  },
};

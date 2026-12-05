/**
 * Hermes ships no Web Crypto, so `globalThis.crypto.getRandomValues` is missing and Device
 * Sync could not create a pairing key. Expose expo-crypto's native CSPRNG there once, before
 * any caller needs it. Code that asks for secure random bytes never falls back to Math.random.
 */
import { getRandomValues } from 'expo-crypto';

type SecureRandomSource = { getRandomValues?: (array: Uint8Array) => Uint8Array };

const scope = globalThis as { crypto?: SecureRandomSource };

if (typeof scope.crypto?.getRandomValues !== 'function') {
  scope.crypto = {
    ...(scope.crypto ?? {}),
    getRandomValues: (array: Uint8Array) => getRandomValues(array),
  };
}

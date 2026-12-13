/**
 * A short one-way tag of a recovery key. Data that belongs to one wallet and stays on this
 * device (archive progress, the cached Archive list) is stored with it, so another wallet's
 * data is recognized even when the old key was never read. The key cannot be read back from
 * the tag, so the key itself is never stored with the data.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { sha256Hex } from './notesModel';

const WALLET_TAG_PREFIX = 'spruce-archive-progress-wallet-v1|';
const WALLET_TAG_LENGTH = 16;
const WALLET_TAG_PATTERN = /^[0-9a-f]{16}$/;

/** The first 16 hex characters of SHA-256 over a fixed prefix and the key. */
export function archiveWalletTag(creditKey: string): string {
  return sha256Hex(WALLET_TAG_PREFIX + creditKey).slice(0, WALLET_TAG_LENGTH);
}

/** A stored tag, or null when there is none (an earlier build) or it is malformed. */
export function parseWalletTag(value: unknown): string | null {
  return typeof value === 'string' && WALLET_TAG_PATTERN.test(value) ? value : null;
}

/** A list stored with its wallet's tag; null for one an earlier build stored untagged. */
export interface WalletTagged<T> {
  wallet: string | null;
  items: T[];
}

/**
 * What a stored list shows for the key loaded now: its items when they are this wallet's,
 * none when they are another wallet's or no key is loaded. An untagged list (an earlier
 * build) is taken for the loaded key once; saving it again tags it.
 */
export function itemsForWallet<T>(stored: WalletTagged<T>, creditKey: string | null): T[] {
  if (!creditKey) return [];
  if (stored.wallet === null) return stored.items;
  return stored.wallet === archiveWalletTag(creditKey) ? stored.items : [];
}

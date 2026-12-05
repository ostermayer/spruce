/**
 * Plain words for the Device Sync screen. The sync engine reports in its own terms
 * (swarms, worklets, hex keys); people need to hear what happened and what to do.
 * Zero React Native / Expo imports so the wording stays unit-testable in Node.
 */

/** Mirrors `PearSwarmStatus`; that module loads native code, so it cannot be imported here. */
export type DeviceSyncRuntimeStatus =
  | 'disconnected'
  | 'connecting'
  | 'searching'
  | 'connected'
  | 'unavailable';

export interface DeviceSyncStatusInput {
  enabled: boolean;
  status: DeviceSyncRuntimeStatus;
  peerCount: number;
  lastError: string | null;
}

const SYNC_UNAVAILABLE = "Device Sync isn't available in this version of Spruce.";

// Ordered: the first pattern that matches an engine message picks the plain wording.
const PLAIN_SYNC_MESSAGES: readonly { pattern: RegExp; plain: string }[] = [
  {
    pattern: /random number generator/i,
    plain: "Couldn't create a secure pairing key on this device.",
  },
  {
    pattern: /sync key format|enter a pear sync key/i,
    plain: "That isn't a pairing link. Copy the link again from your other device.",
  },
  { pattern: /dev build|not available in this build/i, plain: SYNC_UNAVAILABLE },
  { pattern: /could not start/i, plain: "Sync couldn't start. Try again." },
  {
    pattern: /no pear sync key/i,
    plain: 'This device has no pairing link saved. Set up Device Sync again.',
  },
  {
    pattern: /oversized/i,
    plain: 'Skipped an update from your other device because it was too large.',
  },
];

/** An engine message in plain words; a message with no known meaning passes through as is. */
export function plainDeviceSyncMessage(message: string): string {
  const match = PLAIN_SYNC_MESSAGES.find(({ pattern }) => pattern.test(message));
  return match ? match.plain : message;
}

/** Alert text for a failed Device Sync action. */
export function plainDeviceSyncError(err: unknown): string {
  return plainDeviceSyncMessage(err instanceof Error ? err.message : String(err));
}

function connectedLabel(peerCount: number): string {
  if (peerCount <= 0) return 'Online. Waiting for your other devices.';
  return `Connected to ${peerCount} other ${peerCount === 1 ? 'device' : 'devices'}`;
}

const STATUS_WORDS: Record<Exclude<DeviceSyncRuntimeStatus, 'connected'>, string> = {
  searching: 'Looking for your other devices…',
  connecting: 'Starting…',
  unavailable: SYNC_UNAVAILABLE,
  disconnected: 'Not connected right now',
};

/** The status line under "Device Sync". */
export function deviceSyncStatusLabel(input: DeviceSyncStatusInput): string {
  if (!input.enabled) return 'Not set up';
  if (input.lastError) return plainDeviceSyncMessage(input.lastError);
  if (input.status === 'connected') return connectedLabel(input.peerCount);
  return STATUS_WORDS[input.status];
}

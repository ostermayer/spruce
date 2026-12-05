/**
 * gPodder credential rules: a stored password is bound to the server and user it was
 * saved for, so changing either never sends the old password to a different server.
 */

import { GPodderSyncConfig } from '../../models/types';
import { canonicalizeGPodderServerUrl } from './gpodderSync';

export interface GPodderIdentity {
  serverUrl: string;
  username: string;
}

const BOUND_SECRET_VERSION = 1;

export function isSameGPodderIdentity(a: GPodderIdentity, b: GPodderIdentity): boolean {
  return (
    canonicalizeGPodderServerUrl(a.serverUrl) === canonicalizeGPodderServerUrl(b.serverUrl) &&
    (a.username ?? '').trim() === (b.username ?? '').trim()
  );
}

/** Serializes the password together with the identity it belongs to. */
export function bindGPodderSecret(identity: GPodderIdentity, password: string): string {
  return JSON.stringify({
    v: BOUND_SECRET_VERSION,
    serverUrl: canonicalizeGPodderServerUrl(identity.serverUrl),
    username: identity.username.trim(),
    password,
  });
}

function readBoundSecret(raw: string): (GPodderIdentity & { password: string }) | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed?.v === BOUND_SECRET_VERSION &&
      typeof parsed.serverUrl === 'string' &&
      typeof parsed.username === 'string' &&
      typeof parsed.password === 'string'
    ) {
      return { serverUrl: parsed.serverUrl, username: parsed.username, password: parsed.password };
    }
  } catch {
    // Legacy secrets are the bare password string.
  }
  return null;
}

/**
 * Returns the stored password only when the config says one is saved and, for bound
 * secrets, only for the exact server and user it was saved for.
 */
export function unlockGPodderSecret(
  raw: string | undefined,
  config: Pick<GPodderSyncConfig, 'serverUrl' | 'username' | 'hasPassword'>
): string | undefined {
  if (!raw || !config.hasPassword) return undefined;
  const bound = readBoundSecret(raw);
  if (!bound) return raw;
  return isSameGPodderIdentity(bound, config) ? bound.password : undefined;
}

export interface GPodderCredentialDecision {
  source: 'typed' | 'stored' | 'none';
  /** The stored secret belongs to another identity and must be deleted. */
  clearStored: boolean;
  hasPassword: boolean;
}

/** Decides which password a save, test or sync may use for the identity in the form. */
export function resolveGPodderCredential(params: {
  saved: Pick<GPodderSyncConfig, 'serverUrl' | 'username' | 'hasPassword'>;
  next: GPodderIdentity;
  typedPassword: string;
}): GPodderCredentialDecision {
  const sameIdentity = isSameGPodderIdentity(params.saved, params.next);
  if (params.typedPassword.length > 0) {
    return { source: 'typed', clearStored: false, hasPassword: true };
  }
  if (sameIdentity && params.saved.hasPassword) {
    return { source: 'stored', clearStored: false, hasPassword: true };
  }
  return { source: 'none', clearStored: !sameIdentity, hasPassword: false };
}

/**
 * The directory identities this device saves for shows added from the Add tab: what an
 * identity may hold (`directoryIdentityOf`), how a saved map is read back
 * (`parseStoredDirectoryIdentities`), and how it joins this session's
 * (`mergeDirectoryIdentities`). A saved value is read as untrusted.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { itunesIdOf, podcastGuidOf } from './podcastIndexClient';
import {
  appleIdsConflict,
  DirectoryShowIdentity,
  IdentifiedDirectoryPodcast,
  ownIdsOf,
  podcastGuidForFeedUrl,
  sameSubscriptionFeed,
} from './showIdentity';

// A directory row lists its own feed and the few a merge found; more is damage, not data.
export const MAX_STORED_FEED_URLS = 16;
// One entry per show added from a directory; a saved map past this is damage, not a library.
export const MAX_STORED_IDENTITIES = 5_000;
// A saved list is read only this far, so a damaged one can never stall launch.
const MAX_STORED_FEED_CANDIDATES = 64;
const WEB_PROTOCOLS = ['http:', 'https:'];
const USERINFO_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function storedText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function feedHost(feedUrl: string): string | undefined {
  try {
    return new URL(feedUrl.trim()).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * A web feed URL fit to save: http(s) with a host, and never a login. A directory can list a
 * feed with `user:password@`; the show's own password lives in the Keychain, never here.
 */
function storableFeedUrl(value: unknown): string | undefined {
  const text = storedText(value);
  if (!text) return undefined;
  try {
    const url = new URL(text);
    if (!WEB_PROTOCOLS.includes(url.protocol) || !url.hostname) return undefined;
    url.username = '';
    url.password = '';
    const clean = url.toString();
    // Dropped, not kept, if a URL implementation did not clear the login.
    return USERINFO_RE.test(clean) ? undefined : clean;
  } catch {
    return undefined;
  }
}

function storedFeedUrls(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  // Filtered before the cap, so junk never pushes a valid feed out.
  const urls = value
    .slice(0, MAX_STORED_FEED_CANDIDATES)
    .map(storableFeedUrl)
    .filter((url): url is string => url !== undefined);
  return urls.length > 0 ? urls.slice(0, MAX_STORED_FEED_URLS) : undefined;
}

/** One identity as it may be saved, keeping only well-formed fields; none when nothing is left. */
function storedIdentity(value: unknown): DirectoryShowIdentity | undefined {
  if (!isPlainObject(value)) return undefined;
  const identity: DirectoryShowIdentity = {};
  // Saved as a string; anything else was written by something other than this code.
  const itunesId = typeof value.itunesId === 'string' ? itunesIdOf(value.itunesId) : undefined;
  const podcastGuid = podcastGuidOf(value.podcastGuid);
  const alternateFeedUrls = storedFeedUrls(value.alternateFeedUrls);
  if (itunesId) identity.itunesId = itunesId;
  if (podcastGuid) identity.podcastGuid = podcastGuid;
  if (alternateFeedUrls) identity.alternateFeedUrls = alternateFeedUrls;
  return Object.keys(identity).length > 0 ? identity : undefined;
}

/**
 * The identity to remember for a show just added from a directory row. A merge across feed
 * hosts may have joined two shows under one wrong id, so then only the subscribed feed and
 * the ids its own row carried (`ownIdsOf`) are kept: a bad merge is never saved.
 */
export function directoryIdentityOf(row: IdentifiedDirectoryPodcast): DirectoryShowIdentity {
  const others = row.alternateFeedUrls ?? [];
  const host = feedHost(row.feedUrl);
  const oneHost = others.every((url) => feedHost(url) === host);
  const ids = oneHost ? row : ownIdsOf(row);
  const alternateFeedUrls = [row.feedUrl, ...(oneHost ? others : [])];
  return storedIdentity({ itunesId: ids.itunesId, podcastGuid: ids.podcastGuid, alternateFeedUrls }) ?? {};
}

/**
 * The saved map's JSON, read strictly: none when nothing was saved, and a throw when the
 * text is damaged. A damaged map is then a failed read, so it is read again later and never
 * overwritten by a fresh map.
 */
export function readSavedIdentitiesJson(text: string | null | undefined): unknown {
  return text == null ? undefined : JSON.parse(text);
}

/** Whether a saved map holds more entries than `parseStoredDirectoryIdentities` reads. */
export function exceedsStoredIdentityLimit(raw: unknown): boolean {
  return isPlainObject(raw) && Object.keys(raw).length > MAX_STORED_IDENTITIES;
}

/**
 * The directory identities saved on this device. A malformed field is dropped, a feed loses
 * any login, and each list is capped. With `podcastIds` (the library once it is installed),
 * identities of shows not in it are dropped; without, all are kept, as a library not yet
 * loaded would otherwise erase them all. At most `MAX_STORED_IDENTITIES` entries are read:
 * the last ones, as newer entries come later.
 */
export function parseStoredDirectoryIdentities(
  raw: unknown,
  podcastIds?: ReadonlySet<string>
): Record<string, DirectoryShowIdentity> {
  if (!isPlainObject(raw)) return {};
  const candidates = Object.entries(raw)
    .filter(([podcastId]) => !podcastIds || podcastIds.has(podcastId))
    .slice(-MAX_STORED_IDENTITIES);
  const entries = candidates.flatMap(([podcastId, value]) => {
    const identity = storedIdentity(value);
    return identity ? [[podcastId, identity] as const] : [];
  });
  // `fromEntries` defines each key as data, so no saved key can reach the object's prototype.
  return Object.fromEntries(entries);
}

/**
 * The saved identities with this session's over them. Shows forgotten while the saved map
 * could not be read (`forgotten`) leave it first, so an unsubscribed show never comes back.
 */
export function mergeDirectoryIdentities(
  saved: unknown,
  session: Readonly<Record<string, DirectoryShowIdentity>>,
  options: { podcastIds?: ReadonlySet<string>; forgotten?: ReadonlySet<string> } = {}
): Record<string, DirectoryShowIdentity> {
  const kept = Object.entries(isPlainObject(saved) ? saved : {}).filter(
    ([podcastId]) => !options.forgotten?.has(podcastId)
  );
  const combined = parseStoredDirectoryIdentities(Object.fromEntries(kept), options.podcastIds);
  const edits = Object.entries(session).map(([id, identity]) => {
    const before = combined[id];
    // A conflicting session id names a replacement. Never attach old aliases to it.
    return [id, before && !appleIdsConflict(before, identity) ? retainShowIdentity(before, identity) : identity];
  });
  return parseStoredDirectoryIdentities({ ...combined, ...Object.fromEntries(edits) }, options.podcastIds);
}

/**
 * The identities after a show's feed moved: the old address stops naming it, so a new show
 * there is not read as this one. It leaves the aliases, and a saved GUID goes too when it is
 * the one derived from that address (a real GUID differs from it and stays). Unchanged (the
 * same object) when there was nothing to drop.
 */
export function identitiesAfterFeedMove(
  identities: Record<string, DirectoryShowIdentity>,
  podcastId: string,
  oldFeedUrl: string
): Record<string, DirectoryShowIdentity> {
  const identity = identities[podcastId];
  if (!identity) return identities;
  const aliases = identity.alternateFeedUrls ?? [];
  const kept = aliases.filter((url) => !sameSubscriptionFeed(url, oldFeedUrl));
  const derivedGuid = identity.podcastGuid === podcastGuidForFeedUrl(oldFeedUrl);
  if (kept.length === aliases.length && !derivedGuid) return identities;
  const next: DirectoryShowIdentity = { ...identity, alternateFeedUrls: kept };
  if (kept.length === 0) delete next.alternateFeedUrls;
  if (derivedGuid) delete next.podcastGuid;
  return { ...identities, [podcastId]: next };
}

/** Later directory results can be sparse. Never join identities across conflicting Apple ids. */
export function retainShowIdentity(previous: DirectoryShowIdentity | undefined, incoming: DirectoryShowIdentity) {
  const next = storedIdentity(incoming);
  if (!previous) return next ?? {};
  if (!next || appleIdsConflict(previous, next)) return previous;
  return storedIdentity({
    ...previous, ...next,
    alternateFeedUrls: [...new Set([...(previous.alternateFeedUrls ?? []), ...(next.alternateFeedUrls ?? [])])],
  }) ?? previous;
}

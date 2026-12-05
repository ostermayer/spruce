/**
 * Show identity across directories and the library. One show can be listed under several
 * feed URLs, so a directory row also names its show by iTunes id and Podcasting 2.0 GUID.
 *
 * The library stores only feed URLs. A subscription's GUID is therefore derived from its
 * feed URL by the Podcasting 2.0 rule, and its iTunes id is known only when the show was
 * added from a directory row (the caller passes those identities in).
 */

import { DirectoryPodcast } from '../../models/types';
import { normalizeFeedUrl } from '../utils/formatters';
import { sha1HexOfBytes, utf8ToBytes } from './podcastIndexClient';

/** The identity a directory source gives beyond the row's own feed URL. */
export interface DirectoryShowIdentity {
  itunesId?: string;
  podcastGuid?: string;
  /** Other feed URLs a merged duplicate listed for the same show. */
  alternateFeedUrls?: string[];
}

export type IdentifiedDirectoryPodcast = DirectoryPodcast & DirectoryShowIdentity;

/** A library show: its id and the feed URL it was subscribed with. */
export interface SubscribedShow {
  id: string;
  feedUrl: string;
}

// Podcasting 2.0 `podcast:guid` namespace (UUIDv5 of the scheme-less feed URL).
const PODCAST_GUID_NAMESPACE_HEX = 'ead4c236bf5858c6a2c6a6b28d128cb6';
const UUID_VERSION_5 = 0x50;
const UUID_VARIANT_RFC4122 = 0x80;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function formatUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)]
    .join('-');
}

/** RFC 4122 name-based UUID (version 5, SHA-1). */
function uuidV5(namespaceHex: string, name: string): string {
  const namespace = hexToBytes(namespaceHex);
  const nameBytes = utf8ToBytes(name);
  const input = new Uint8Array(namespace.length + nameBytes.length);
  input.set(namespace);
  input.set(nameBytes, namespace.length);
  const bytes = hexToBytes(sha1HexOfBytes(input)).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | UUID_VERSION_5;
  bytes[8] = (bytes[8] & 0x3f) | UUID_VARIANT_RFC4122;
  return formatUuid(bytes);
}

/** The Podcasting 2.0 GUID a feed gets when its publisher did not set one by hand. */
export function podcastGuidForFeedUrl(feedUrl: string): string {
  const name = feedUrl.trim().replace(URL_SCHEME_RE, '').replace(/\/+$/, '');
  return uuidV5(PODCAST_GUID_NAMESPACE_HEX, name);
}

/**
 * Display-only identity for a directory row: `normalizeFeedUrl` without the fragment or a
 * trailing path slash, so `/feed`, `/feed/` and `/feed#latest` list once. Subscriptions
 * keep `normalizeFeedUrl` as their identity.
 */
export function directoryDedupKey(feedUrl: string): string {
  // `[^?]*?` keeps the slash trim in the path; a query value ending in `/` stays as it is.
  return normalizeFeedUrl(feedUrl)
    .replace(/#.*$/, '')
    .replace(/^([^?]*?)\/+(?=\?|$)/, '$1');
}

/** One feed reached over http or https is the same subscription. */
function subscriptionFeedKey(feedUrl: string): string {
  return `feed:${directoryDedupKey(feedUrl).replace(URL_SCHEME_RE, '')}`;
}

function identityKeys(identity: DirectoryShowIdentity): string[] {
  const keys: string[] = [];
  if (identity.podcastGuid) keys.push(`guid:${identity.podcastGuid.trim().toLowerCase()}`);
  if (identity.itunesId) keys.push(`itunes:${identity.itunesId.trim()}`);
  for (const url of identity.alternateFeedUrls ?? []) keys.push(subscriptionFeedKey(url));
  return keys;
}

/** Every key that names a directory row's show: its feeds, GUID and iTunes id. */
export function directoryRowShowKeys(row: IdentifiedDirectoryPodcast): string[] {
  return [subscriptionFeedKey(row.feedUrl), ...identityKeys(row)];
}

/**
 * Maps every known show key to its library podcast id: the feed URL, the GUID derived from
 * it, and any directory identity recorded when the show was added from a directory row.
 */
export function buildSubscribedShowIndex(
  shows: readonly SubscribedShow[],
  directoryIdentities: Readonly<Record<string, DirectoryShowIdentity>> = {}
): Map<string, string> {
  const index = new Map<string, string>();
  for (const show of shows) {
    const keys = [
      subscriptionFeedKey(show.feedUrl),
      `guid:${podcastGuidForFeedUrl(show.feedUrl)}`,
      ...identityKeys(directoryIdentities[show.id] ?? {}),
    ];
    for (const key of keys) if (!index.has(key)) index.set(key, show.id);
  }
  return index;
}

/** The library podcast a directory row names, by feed URL, GUID or iTunes id. */
export function findSubscribedPodcastId(
  row: IdentifiedDirectoryPodcast,
  index: ReadonlyMap<string, string>
): string | undefined {
  for (const key of directoryRowShowKeys(row)) {
    const podcastId = index.get(key);
    if (podcastId) return podcastId;
  }
  return undefined;
}

/** The identity to remember for a show just added from a directory row. */
export function directoryIdentityOf(row: IdentifiedDirectoryPodcast): DirectoryShowIdentity {
  return {
    itunesId: row.itunesId,
    podcastGuid: row.podcastGuid,
    alternateFeedUrls: [row.feedUrl, ...(row.alternateFeedUrls ?? [])],
  };
}

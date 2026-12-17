/**
 * Show identity across directories and the library. One show can be listed under several
 * feed URLs, so a directory row also names its show by iTunes id and Podcasting 2.0 GUID.
 *
 * The library stores only feed URLs. A subscription's GUID is therefore derived from its
 * feed URL by the Podcasting 2.0 rule, and its iTunes id is known only when the show was
 * added from a directory row (the caller passes those identities in; what is saved of them,
 * and how, lives in `savedShowIdentities.ts`).
 */

import { DirectoryPodcast } from '../../models/types';
import { normalizeFeedUrl } from '../utils/formatters';
import { itunesIdOf, podcastGuidOf, sha1HexOfBytes, utf8ToBytes } from './podcastIndexClient';

/** The identity a directory source gives beyond the row's own feed URL. */
export interface DirectoryShowIdentity {
  itunesId?: string;
  podcastGuid?: string;
  /** Other feed URLs a merged duplicate listed for the same show. */
  alternateFeedUrls?: string[];
}

/** The ids a directory row carried itself, before a merge filled any gap from a duplicate. */
export type OwnShowIds = Pick<DirectoryShowIdentity, 'itunesId' | 'podcastGuid'>;

export type IdentifiedDirectoryPodcast = DirectoryPodcast &
  DirectoryShowIdentity & {
    /** Set by a merge (`mergeDirectoryResults`): the ids the kept row carried itself. */
    ownIds?: OwnShowIds;
  };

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
export function subscriptionFeedKey(feedUrl: string): string {
  return `feed:${directoryDedupKey(feedUrl).replace(URL_SCHEME_RE, '')}`;
}

/** The ids a row carried itself: those from before any merge, else its own. */
export function ownIdsOf(row: IdentifiedDirectoryPodcast): OwnShowIds {
  return row.ownIds ?? { itunesId: row.itunesId, podcastGuid: row.podcastGuid };
}

/**
 * Whether two identities name two shows: both have Apple ids, and they differ. Only an
 * Apple id can say so. Directories fill GUIDs in inconsistent ways (derived from one
 * spelling of the feed, generated, or reused), so a GUID names a show and joins rows,
 * but never keeps them apart. Row merging and library matching both decide by this.
 */
export function appleIdsConflict(a: DirectoryShowIdentity, b: DirectoryShowIdentity): boolean {
  const itunesA = itunesIdOf(a.itunesId);
  const itunesB = itunesIdOf(b.itunesId);
  return Boolean(itunesA && itunesB && itunesA !== itunesB);
}

/** The keys of the ids that name one show: a real Podcasting 2.0 GUID and an iTunes id. */
function strongIdKeys(identity: DirectoryShowIdentity): string[] {
  const keys: string[] = [];
  const guid = podcastGuidOf(identity.podcastGuid);
  const itunesId = itunesIdOf(identity.itunesId);
  if (guid) keys.push(`guid:${guid}`);
  if (itunesId) keys.push(`itunes:${itunesId}`);
  return keys;
}

/** A row's feed keys: its own feed, then the other feeds a merge listed for it. */
function rowFeedKeys(row: IdentifiedDirectoryPodcast): string[] {
  return [row.feedUrl, ...(row.alternateFeedUrls ?? [])].map(subscriptionFeedKey);
}

/** Whether two feed URLs are one subscription (http and https alike, as matching reads them). */
export function sameSubscriptionFeed(a: string, b: string): boolean {
  return subscriptionFeedKey(a) === subscriptionFeedKey(b);
}

/**
 * Whether two directory rows refer to the same show (same scheme-less feed, alternate feed, or
 * shared strong iTunes/Podcasting 2.0 id without conflicting Apple ids). Used for synchronous
 * in-flight subscribe deduplication on the Add screen.
 */
export function directoryRowsMatchShow(
  a: IdentifiedDirectoryPodcast,
  b: IdentifiedDirectoryPodcast
): boolean {
  if (subscriptionFeedKey(a.feedUrl) === subscriptionFeedKey(b.feedUrl)) return true;
  if (appleIdsConflict(a, b)) return false;
  const feedsA = new Set(rowFeedKeys(a));
  if (rowFeedKeys(b).some((key) => feedsA.has(key))) return true;
  const idsA = new Set(strongIdKeys(a));
  return strongIdKeys(b).some((key) => idsA.has(key));
}

/** The shows a key names; a key listing two or more is ambiguous and names none. */
type ShowsByKey = ReadonlyMap<string, readonly string[]>;

/** Every key the library shows are known by, kept apart by how surely each names a show. */
export interface SubscribedShowIndex {
  /** Each show's own feed (http or https, trailing slash and fragment alike): the subscription itself. */
  feeds: ReadonlyMap<string, string>;
  /** GUIDs (derived from the feed and each saved alias, and saved) and saved iTunes ids. */
  strongIds: ShowsByKey;
  /** The other feeds a show's saved identity lists. */
  aliases: ShowsByKey;
  /** Each show's saved identity, which every match but its own feed must agree with. */
  saved: Readonly<Record<string, DirectoryShowIdentity>>;
}

function addShow(map: Map<string, string[]>, key: string, podcastId: string): void {
  const shows = map.get(key);
  if (!shows) map.set(key, [podcastId]);
  else if (!shows.includes(podcastId)) shows.push(podcastId);
}

/** The one show a key names, or none when no show or several do: library order never decides. */
function soleShow(map: ShowsByKey, key: string): string | undefined {
  const shows = map.get(key);
  return shows?.length === 1 ? shows[0] : undefined;
}

/**
 * Indexes every known key of the library shows: the feed URL, the GUIDs derived from it and
 * from each saved alias, and any directory identity recorded when the show was added from a
 * directory row. A strong id
 * or alias two shows share is kept with both, so matching can see it names neither.
 */
export function buildSubscribedShowIndex(
  shows: readonly SubscribedShow[],
  directoryIdentities: Readonly<Record<string, DirectoryShowIdentity>> = {}
): SubscribedShowIndex {
  const feeds = new Map<string, string>();
  const strongIds = new Map<string, string[]>();
  const aliases = new Map<string, string[]>();
  for (const show of shows) {
    const saved = directoryIdentities[show.id] ?? {};
    const feedKey = subscriptionFeedKey(show.feedUrl);
    if (!feeds.has(feedKey)) feeds.set(feedKey, show.id);
    addShow(strongIds, `guid:${podcastGuidForFeedUrl(show.feedUrl)}`, show.id);
    for (const key of strongIdKeys(saved)) addShow(strongIds, key, show.id);
    for (const url of saved.alternateFeedUrls ?? []) {
      addShow(aliases, subscriptionFeedKey(url), show.id);
      // A row at an alias may carry only the GUID derived from that address.
      addShow(strongIds, `guid:${podcastGuidForFeedUrl(url)}`, show.id);
    }
  }
  return { feeds, strongIds, aliases, saved: directoryIdentities };
}

/** Whether a row's Apple id does not conflict with the one saved for a show. */
function agreesWithShow(row: IdentifiedDirectoryPodcast, podcastId: string, index: SubscribedShowIndex): boolean {
  return !appleIdsConflict(row, index.saved[podcastId] ?? {});
}

/**
 * Whether a row may match a show by one of its saved aliases: a feed is weak evidence, so a
 * row with ids must share one with the show's saved identity. A row with no ids may match.
 */
function aliasHasEvidence(row: IdentifiedDirectoryPodcast, saved: DirectoryShowIdentity | undefined): boolean {
  const rowKeys = strongIdKeys(row);
  return rowKeys.length === 0 || strongIdKeys(saved ?? {}).some((key) => rowKeys.includes(key));
}

/** The show one of a row's feeds names, as its own feed or a saved alias, with the ids agreeing. */
function findByFeed(row: IdentifiedDirectoryPodcast, index: SubscribedShowIndex): string | undefined {
  for (const key of rowFeedKeys(row)) {
    const own = index.feeds.get(key);
    if (own && agreesWithShow(row, own, index)) return own;
    const alias = soleShow(index.aliases, key);
    if (alias && agreesWithShow(row, alias, index) && aliasHasEvidence(row, index.saved[alias])) return alias;
  }
  return undefined;
}

/** The shows a row's GUID and iTunes id name, each id counted only when it names one show. */
function showsNamedByIds(row: IdentifiedDirectoryPodcast, index: SubscribedShowIndex): string[] {
  return Array.from(new Set(strongIdKeys(row).flatMap((key) => soleShow(index.strongIds, key) ?? [])));
}

/**
 * The library podcast a directory row names. The row's own feed (another scheme, trailing
 * slash or fragment alike) is the subscription itself, whatever ids a directory lists:
 * an address serves one feed, and Add would subscribe that very feed again. Every other
 * match needs an Apple id that agrees with the show's saved one: first the row's GUID and
 * iTunes id, then another feed (a merged duplicate's, or one saved for a show), as a
 * directory can list the wrong show at a feed, and a feed must not outvote an id.
 */
export function findSubscribedPodcastId(
  row: IdentifiedDirectoryPodcast,
  index: SubscribedShowIndex
): string | undefined {
  const own = index.feeds.get(subscriptionFeedKey(row.feedUrl));
  if (own) return own;
  const named = showsNamedByIds(row, index);
  // Ids that point to two shows, before any agreement check, are conflicting evidence.
  if (named.length > 1) return undefined;
  if (named.length === 1 && agreesWithShow(row, named[0], index)) return named[0];
  return findByFeed(row, index);
}

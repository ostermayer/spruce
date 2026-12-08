/**
 * Archived copies indexed for matching to library episodes (`archiveIdentity.ts`): by key, by
 * feed and guid, by show title and guid, and the addresses of copies listed without a guid.
 * Built once per Archive list.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { feedIdentity, showTitleIdentity } from './archiveLibrary';
import { ArchivedEpisodeItem, canonicalizeUrlWithoutQuery, computeEpisodeKey } from './notesModel';

const PAIR_SEPARATOR = '\n';

/** Archived items indexed for matching, built once per archive list. */
export interface ArchiveCopyIndex {
  byKey: Map<string, ArchivedEpisodeItem>;
  /** Feed identity + guid: the copy survives a move between http and https. */
  byFeedGuid: Map<string, ArchivedEpisodeItem>;
  /** Show title + guid: the copy survives a move to a new feed. Null when two copies claim it. */
  byShowGuid: Map<string, ArchivedEpisodeItem | null>;
  /** Feed addresses of copies listed without a guid, by feed identity; these are re-hashed. */
  guidlessFeeds: Map<string, Set<string>>;
  /** Guids of copies listed with one, by feed identity. */
  guidsByFeed: Map<string, Set<string>>;
  /** The guid a copy listed without one was archived with, by key, once worked out ('' if none). */
  recoveredGuids: Map<string, string>;
  /** Some copy is listed without a feed, as a private feed's is (keyed by its audio address). */
  hasFeedlessCopies: boolean;
}

export const pairKey = (first: string, second: string): string => `${first}${PAIR_SEPARATOR}${second}`;

/** A copy's listed guid as lookups read it: trimmed, as episode guids are; '' is none. */
function listedGuid(item: Pick<ArchivedEpisodeItem, 'guid'>): string {
  return item.guid?.trim() ?? '';
}

/**
 * Feed identity + guid, or '' without both. Copies that share it are one episode, archived
 * once under http and once under https.
 */
export function sameEpisodeIdentity(item: Pick<ArchivedEpisodeItem, 'feedUrl' | 'guid'>): string {
  const feed = feedIdentity(item.feedUrl);
  const guid = listedGuid(item);
  return feed && guid ? pairKey(feed, guid) : '';
}

function indexCopy(index: ArchiveCopyIndex, item: ArchivedEpisodeItem): void {
  index.byKey.set(item.episodeKey, item);
  if (!item.feedUrl) index.hasFeedlessCopies = true;
  const feed = feedIdentity(item.feedUrl);
  const guid = listedGuid(item);
  if (!guid) {
    if (!feed || !item.feedUrl) return;
    const feeds = index.guidlessFeeds.get(feed) ?? new Set<string>();
    index.guidlessFeeds.set(feed, feeds.add(canonicalizeUrlWithoutQuery(item.feedUrl)));
    return;
  }
  if (feed) {
    index.byFeedGuid.set(pairKey(feed, guid), item);
    index.guidsByFeed.set(feed, (index.guidsByFeed.get(feed) ?? new Set<string>()).add(guid));
  }
  const show = showTitleIdentity(item.podcastTitle);
  if (!show) return;
  const showKey = pairKey(show, guid);
  const prior = index.byShowGuid.get(showKey);
  const identity = sameEpisodeIdentity(item);
  const sameEpisode = prior && identity !== '' && sameEpisodeIdentity(prior) === identity;
  index.byShowGuid.set(showKey, prior === undefined ? item : sameEpisode ? prior : null);
}

const indexCache = new WeakMap<readonly ArchivedEpisodeItem[], ArchiveCopyIndex>();

export function archiveCopyIndex(items: readonly ArchivedEpisodeItem[]): ArchiveCopyIndex {
  let index = indexCache.get(items);
  if (!index) {
    index = {
      byKey: new Map(),
      byFeedGuid: new Map(),
      byShowGuid: new Map(),
      guidlessFeeds: new Map(),
      guidsByFeed: new Map(),
      recoveredGuids: new Map(),
      hasFeedlessCopies: false,
    };
    for (const item of items) indexCopy(index, item);
    indexCache.set(items, index);
  }
  return index;
}

/**
 * Copies listed with an address of the episode's feed (`feed`, its identity) and no guid, as
 * older builds archived them: each such address re-hashed with the episode's guid (`keyAt`).
 * `covered` is the address the caller's exact key already tried. Library matching and capture
 * both take this rule, so a copy the library shows as archived is never archived again.
 */
export function* guidlessFeedCopies(
  index: ArchiveCopyIndex,
  feed: string,
  covered: string | undefined,
  keyAt: (archivedFeed: string) => string
): Generator<ArchivedEpisodeItem> {
  for (const archivedFeed of index.guidlessFeeds.get(feed) ?? []) {
    if (archivedFeed === covered) continue;
    const copy = index.byKey.get(keyAt(archivedFeed));
    if (copy) yield copy;
  }
}

/**
 * A copy's guid. One listed without a guid gets the guid of a copy from the same feed that,
 * hashed with its address, gives its key; worked out once per Archive list.
 */
export function copyGuid(copy: ArchivedEpisodeItem, index: ArchiveCopyIndex): string {
  const listed = listedGuid(copy);
  if (listed) return listed;
  let guid = index.recoveredGuids.get(copy.episodeKey);
  if (guid === undefined) {
    const guids = [...(index.guidsByFeed.get(feedIdentity(copy.feedUrl)) ?? [])];
    guid = guids.find((it) => computeEpisodeKey({ feedUrl: copy.feedUrl, guid: it }) === copy.episodeKey) ?? '';
    index.recoveredGuids.set(copy.episodeKey, guid);
  }
  return guid;
}

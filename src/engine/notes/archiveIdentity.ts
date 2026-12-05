/**
 * Which library episode an archived copy belongs to. An archive key hashes the feed address
 * and guid the episode was archived with, so it stops matching once the feed moves: from
 * http to https, or to a new address. The feed and guid the Archive lists still tie the two
 * together, so every place that looks for a copy (row badge, Archive screen, playback
 * recovery, download back) shares these rules.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { Episode, Podcast } from '../../models/types';
import { ArchiveCopyIndex, archiveCopyIndex, copyGuid, pairKey } from './archiveCopyIndex';
import {
  ArchiveLibrary,
  ShowIdentity,
  ShowKeys,
  archiveLibrary,
  feedIdentity,
  libraryShowsForCopies,
  showKeysOf,
} from './archiveLibrary';
import { ArchivedEpisodeItem, computeEpisodeKey } from './notesModel';

type EpisodeIdentity = Pick<Episode, 'id' | 'guid' | 'mediaUrl'>;

/**
 * An episode downloaded back from the Archive whose feed no longer lists it has no original
 * guid on this device, so its guid carries the archive key and it still matches its copy.
 */
const RESTORED_GUID_PREFIX = 'archived-copy:';

export function restoredEpisodeGuid(episodeKey: string): string {
  return `${RESTORED_GUID_PREFIX}${episodeKey}`;
}

export function isRestoredCopy(episode: Pick<Episode, 'guid'>): boolean {
  return episode.guid.startsWith(RESTORED_GUID_PREFIX);
}

function restoredGuidKey(guid: string | undefined): string | null {
  return guid?.startsWith(RESTORED_GUID_PREFIX) ? guid.slice(RESTORED_GUID_PREFIX.length) : null;
}

/**
 * The archive key a restored copy downloads and streams from, or null for any other episode.
 * Its feed no longer lists it, and its saved media address is the file it was restored to,
 * which Delete Download removes; the key in its guid always reaches its Archive copy.
 */
export function restoredCopyArchiveKey(episode: Pick<Episode, 'guid'>): string | null {
  return restoredGuidKey(episode.guid);
}

/**
 * The key Notes and the Archive use for an episode given as a capture gives it: feed, guid
 * (the episode ID when the feed has none) and media. Same rule as `libraryEpisodeKey`.
 */
export function captureEpisodeKey(input: { feedUrl?: string; episodeGuid?: string; mediaUrl?: string }): string {
  return (
    restoredGuidKey(input.episodeGuid) ??
    computeEpisodeKey({ feedUrl: input.feedUrl, guid: input.episodeGuid, mediaUrl: input.mediaUrl })
  );
}

/** The guid an episode's archive key hashes; the store uses the episode ID when a feed has none. */
function episodeGuid(episode: EpisodeIdentity): string {
  return (episode.guid || episode.id).trim();
}

interface CachedEpisodeKey {
  guid: string;
  mediaUrl: string;
  key: string;
}

/**
 * Keys are SHA-256 in JS, slow on a phone, so each episode is hashed once per feed address.
 * A cached key is used only while the episode's guid and media are unchanged.
 */
const episodeKeyCache = new Map<string, CachedEpisodeKey>();

function cachedEpisodeKey(episode: EpisodeIdentity, feedUrl: string | undefined): string {
  const cacheKey = pairKey(episode.id, feedUrl ?? '');
  const cached = episodeKeyCache.get(cacheKey);
  if (cached?.guid === episode.guid && cached.mediaUrl === episode.mediaUrl) return cached.key;
  const key = computeEpisodeKey({ feedUrl, guid: episodeGuid(episode), mediaUrl: episode.mediaUrl });
  episodeKeyCache.set(cacheKey, { guid: episode.guid, mediaUrl: episode.mediaUrl, key });
  return key;
}

/** The key the Archive and Notes use for a library episode. */
export function libraryEpisodeKey(episode: EpisodeIdentity, podcast?: Pick<Podcast, 'feedUrl'>): string {
  return restoredCopyArchiveKey(episode) ?? cachedEpisodeKey(episode, podcast?.feedUrl);
}

interface CopyMatch {
  item: ArchivedEpisodeItem;
  /** Matched only by show title and guid: the weakest rule, used when nothing else matches. */
  byShowTitle: boolean;
}

/**
 * Copies tied to the episode by key or feed, best first: the exact key, then the same feed
 * identity and guid (http or https), then a re-hash with each other address of a copy listed
 * without a guid. Lazy, so a caller that needs one stops hashing at the first.
 */
function* keyOrFeedCopies(
  episode: EpisodeIdentity,
  podcast: ShowIdentity | undefined,
  index: ArchiveCopyIndex
): Generator<ArchivedEpisodeItem> {
  const exact = index.byKey.get(libraryEpisodeKey(episode, podcast));
  if (exact) yield exact;
  // An episode downloaded back carries its copy's key, not a guid: its twins share the copy's.
  const restored = isRestoredCopy(episode);
  const guid = restored ? exact && copyGuid(exact, index) : episodeGuid(episode);
  if (!podcast || !guid) return;
  const show = showKeysOf(podcast);
  const sameFeed = show.feed ? index.byFeedGuid.get(pairKey(show.feed, guid)) : undefined;
  if (sameFeed) yield sameFeed;
  for (const archivedFeed of index.guidlessFeeds.get(show.feed) ?? []) {
    // The exact key already covers the current address, except for an episode downloaded back.
    if (archivedFeed === show.canonicalFeed && !restored) continue;
    const copy = index.byKey.get(cachedEpisodeKey({ ...episode, guid }, archivedFeed));
    if (copy) yield copy;
  }
}

/**
 * The one copy with the show's title and the episode's guid: the feed moved to a new address.
 * Only when no other library show has the title, and the copy's feed is no library show's
 * feed (else it is that show's copy, perhaps under its old title).
 */
function titleCopy(
  episode: EpisodeIdentity,
  show: ShowKeys,
  index: ArchiveCopyIndex,
  library: ArchiveLibrary
): ArchivedEpisodeItem | undefined {
  if (!show.title || !library.uniqueTitles.has(show.title)) return undefined;
  const copy = index.byShowGuid.get(pairKey(show.title, episodeGuid(episode)));
  return copy && !library.feeds.has(feedIdentity(copy.feedUrl)) ? copy : undefined;
}

/** The exact key, else a feed match, else (given the `library`) a title match. */
function matchArchivedCopy(
  episode: EpisodeIdentity,
  podcast: ShowIdentity | undefined,
  index: ArchiveCopyIndex,
  library: ArchiveLibrary | null
): CopyMatch | undefined {
  const first = keyOrFeedCopies(episode, podcast, index).next();
  if (!first.done) return { item: first.value, byShowTitle: false };
  const byTitle = podcast && library ? titleCopy(episode, showKeysOf(podcast), index, library) : undefined;
  return byTitle ? { item: byTitle, byShowTitle: true } : undefined;
}

/**
 * The archived copy of a library episode, found even after its show's feed moved. `library`
 * is `archiveLibrary` of every library show, `podcast` among them.
 */
export function findArchivedCopy(
  episode: EpisodeIdentity,
  podcast: ShowIdentity | undefined,
  archived: readonly ArchivedEpisodeItem[],
  library: ArchiveLibrary
): ArchivedEpisodeItem | undefined {
  if (archived.length === 0) return undefined;
  return matchArchivedCopy(episode, podcast, archiveCopyIndex(archived), library)?.item;
}

/**
 * Every copy of a library episode, one per address it was archived under (key or feed
 * matches), else its `findArchivedCopy` title match. The Archive screen marks each Downloaded.
 */
export function findArchivedCopies(
  episode: EpisodeIdentity,
  podcast: ShowIdentity | undefined,
  archived: readonly ArchivedEpisodeItem[],
  library: ArchiveLibrary
): ArchivedEpisodeItem[] {
  if (archived.length === 0) return [];
  const copies = [...new Set(keyOrFeedCopies(episode, podcast, archiveCopyIndex(archived)))];
  if (copies.length > 0) return copies;
  const byTitle = findArchivedCopy(episode, podcast, archived, library);
  return byTitle ? [byTitle] : [];
}

/** Two copies of one episode archived under addresses of the same feed (http and https). */
function areTwins(a: ArchivedEpisodeItem, b: ArchivedEpisodeItem, index: ArchiveCopyIndex): boolean {
  const feed = feedIdentity(a.feedUrl);
  if (!feed || feed !== feedIdentity(b.feedUrl)) return false;
  const guid = copyGuid(a, index);
  return guid !== '' && guid === copyGuid(b, index);
}

/** An episode downloaded back from this copy, else from a twin of it. */
function restoredEpisodeFor(
  item: ArchivedEpisodeItem,
  episodes: readonly Episode[],
  archived: readonly ArchivedEpisodeItem[]
): Episode | undefined {
  const restored = episodes.filter(isRestoredCopy);
  const own = restored.find((episode) => libraryEpisodeKey(episode) === item.episodeKey);
  if (own || restored.length === 0) return own;
  const index = archiveCopyIndex(archived);
  return restored.find((episode) => {
    const copy = index.byKey.get(libraryEpisodeKey(episode));
    return copy !== undefined && areTwins(item, copy, index);
  });
}

/** Shows that may hold the item. Any show may hold a copy without a feed, by its exact key. */
function candidateShows(item: ArchivedEpisodeItem, podcasts: readonly Podcast[]): Map<string, Podcast> {
  const shows = feedIdentity(item.feedUrl) ? libraryShowsForCopies([item], podcasts) : podcasts;
  return new Map(shows.map((podcast) => [podcast.id, podcast]));
}

/**
 * The library episode holding an archived copy, by the rules of `findArchivedCopy`: a restored
 * one anywhere, else one whose show's feed ties it to this copy, else the only one tied to it
 * by the show-title rule (`titleCopy`) while no other copy claims that title and guid.
 */
export function findLibraryEpisodeForArchive(
  item: ArchivedEpisodeItem,
  podcasts: readonly Podcast[],
  episodes: readonly Episode[],
  archived: readonly ArchivedEpisodeItem[]
): Episode | undefined {
  const restored = restoredEpisodeFor(item, episodes, archived);
  if (restored) return restored;
  const candidates = candidateShows(item, podcasts);
  const library = archiveLibrary(podcasts);
  const own = archiveCopyIndex([item]);
  // The item as given (a caller may know its feed better) stands in for its listed copy.
  const whole = archiveCopyIndex([item, ...archived.filter((it) => it.episodeKey !== item.episodeKey)]);
  const byTitle: Episode[] = [];
  for (const episode of episodes) {
    const podcast = candidates.get(episode.podcastId);
    if (!podcast) continue;
    // A key or feed match stands on its own: another copy of the same episode cannot hide it.
    if (matchArchivedCopy(episode, podcast, own, null)) return episode;
    const match = matchArchivedCopy(episode, podcast, whole, library);
    if (match?.item === item) byTitle.push(episode);
  }
  return byTitle.length === 1 ? byTitle[0] : undefined;
}

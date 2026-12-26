/**
 * Which library episode an archived copy belongs to. An archive key hashes the feed address
 * and guid the episode was archived with, so it stops matching once the feed moves: from
 * http to https, or to a new address. The feed and guid the Archive lists still tie the two
 * together, so every place that looks for a copy (row badge, Archive screen, playback
 * recovery, download back) shares these rules.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { Episode, Podcast, PodcastOverrideSettings } from '../../models/types';
import { ArchiveCopyIndex, archiveCopyIndex, copyGuid, guidlessFeedCopies, pairKey } from './archiveCopyIndex';
import {
  ArchiveLibrary,
  ShowIdentity,
  ShowKeys,
  archiveLibrary,
  feedIdentity,
  libraryShowsForCopies,
  showKeysOf,
} from './archiveLibrary';
import { ArchivedEpisodeItem, computeEpisodeKey, computePrivateEpisodeKey, privateSourceUrl } from './notesModel';

type EpisodeIdentity = Pick<Episode, 'id' | 'guid' | 'mediaUrl'>;
/** An episode as copy matching sees it: what its keys are made from. */
export type MatchedEpisode = EpisodeIdentity;
/** A show as copy matching sees it: its feed and title, and the saved username its private key holds. */
export type MatchedShow = ShowIdentity & { settings: Pick<PodcastOverrideSettings, 'username'> };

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

/** A publisher may use the same prefix. Only a complete Archive GUID is local for sharing and sync. */
export function isRestoredCopyGuid(guid: string | undefined): boolean {
  const key = typeof guid === 'string' ? restoredGuidKey(guid.trim()) : null;
  return key !== null && /^[0-9a-f]{64}$/i.test(key);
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

/** Whether an episode's key is its feed key, which names it alone: it has a feed and a guid. */
function hasFeedKey(feedUrl: string | undefined, guid: string | undefined): boolean {
  return Boolean(feedUrl?.trim() && guid?.trim());
}

/**
 * The capture's key when it names this episode alone: a restored copy's own key, or its feed
 * key. Without a feed and a guid `captureEpisodeKey` is the v1 audio key, which episodes of a
 * private feed share, so a copy under it is the capture's only by `ownsAudioKeyCopy`.
 */
export function exactCaptureKey(input: { feedUrl?: string; episodeGuid?: string; mediaUrl?: string }): string | undefined {
  const namesEpisode = restoredGuidKey(input.episodeGuid) !== null || hasFeedKey(input.feedUrl, input.episodeGuid);
  return namesEpisode ? captureEpisodeKey(input) : undefined;
}

/** Whether an audio link has a query, however empty: the v1 audio key drops it. */
function hasQuery(mediaUrl: string): boolean {
  return mediaUrl.split('#')[0].includes('?');
}

/** What ties a copy found under one of an episode's audio keys to the episode. */
export interface AudioKeyClaim {
  guid: string | undefined;
  mediaUrl: string;
}

/** The keys a private feed's copy may be listed under without its feed, best first. */
export type AudioKeyKind = 'private' | 'audio';
const AUDIO_KEY_KINDS: readonly AudioKeyKind[] = ['private', 'audio'];

/**
 * Whether a copy found by its v1 audio key (`pine-ep-v1|media`, older builds) is the episode's.
 * That key drops the link's query, so a private feed's episodes (`audio.mp3?ep=1&tok=…`, `?ep=2`)
 * can share it. A copy that lists a guid is the episode with that guid. One without a guid is
 * the episode's only when the key names exactly this file: its link has no query. Titles do not
 * tell episodes apart ("Bonus", "Trailer" repeat in member feeds), so they are never used.
 */
export function ownsAudioOnlyCopy(copy: Pick<ArchivedEpisodeItem, 'guid'>, claim: AudioKeyClaim): boolean {
  const listedGuid = copy.guid?.trim();
  if (listedGuid) return listedGuid === claim.guid?.trim();
  return !hasQuery(claim.mediaUrl);
}

/**
 * Whether a copy found under one of the episode's audio keys is the episode's: its private key
 * (`computePrivateEpisodeKey`), or the v1 audio key of a copy archived before private keys.
 * Neither key names a feed and another show may list the same audio, so a copy that lists a
 * feed is that feed's: it is matched by feed and guid (`byFeedGuid`), never here. A copy that
 * lists a guid must list this episode's. A private key hashes the episode's guid when it has
 * one, so it names the episode alone; without one (no `|gid:`) it is the source and the audio
 * address without its query, which the feed's episodes can share, so the v1 rule decides.
 */
export function ownsAudioKeyCopy(copy: ArchivedEpisodeItem, claim: AudioKeyClaim, kind: AudioKeyKind): boolean {
  if (copy.feedUrl) return false;
  const keyNamesEpisode = kind === 'private' && Boolean(claim.guid?.trim());
  if (keyNamesEpisode && !copy.guid?.trim()) return true;
  return ownsAudioOnlyCopy(copy, claim);
}

/**
 * A private feed's copies under the episode's audio keys that are its own (`ownsAudioKeyCopy`),
 * private key first; `keyOf` hashes a key only when asked. Library matching and capture both
 * take such copies from here, so they agree on each one.
 */
export function* audioKeyCopies(
  index: ArchiveCopyIndex,
  claim: AudioKeyClaim,
  keyOf: (kind: AudioKeyKind) => string
): Generator<ArchivedEpisodeItem> {
  for (const kind of AUDIO_KEY_KINDS) {
    const copy = index.byKey.get(keyOf(kind));
    if (copy && ownsAudioKeyCopy(copy, claim, kind)) yield copy;
  }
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
/** A private feed's key for each episode (`computePrivateEpisodeKey`), by episode ID and source. */
const privateKeyCache = new Map<string, CachedEpisodeKey>();

function memoizedKey(
  cache: Map<string, CachedEpisodeKey>,
  cacheKey: string,
  episode: EpisodeIdentity,
  compute: () => string
): string {
  const cached = cache.get(cacheKey);
  if (cached?.guid === episode.guid && cached.mediaUrl === episode.mediaUrl) return cached.key;
  const key = compute();
  cache.set(cacheKey, { guid: episode.guid, mediaUrl: episode.mediaUrl, key });
  return key;
}

function cachedEpisodeKey(episode: EpisodeIdentity, feedUrl: string | undefined): string {
  return memoizedKey(episodeKeyCache, pairKey(episode.id, feedUrl ?? ''), episode, () =>
    computeEpisodeKey({ feedUrl, guid: episodeGuid(episode), mediaUrl: episode.mediaUrl })
  );
}

/** Its source is the one a capture of the episode uses (`privateSourceUrl`): its show's feed and username. */
function cachedPrivateKey(episode: EpisodeIdentity, podcast: MatchedShow | undefined): string {
  const sourceUrl = privateSourceUrl(podcast?.feedUrl, episode.mediaUrl, podcast?.settings.username);
  return memoizedKey(privateKeyCache, pairKey(episode.id, sourceUrl), episode, () =>
    computePrivateEpisodeKey({ mediaUrl: episode.mediaUrl, guid: episodeGuid(episode), sourceUrl }).episodeKey
  );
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
 * The library episode's key when it names the episode alone: a restored copy's own key, or its
 * feed key. Without a feed its key is the v1 audio key, which episodes of a private feed share,
 * so a copy under it is the episode's only by `ownsAudioKeyCopy` (`feedlessCopies`).
 */
function exactLibraryKey(episode: EpisodeIdentity, podcast: ShowIdentity | undefined): string | undefined {
  if (!isRestoredCopy(episode) && !hasFeedKey(podcast?.feedUrl, episodeGuid(episode))) return undefined;
  return libraryEpisodeKey(episode, podcast);
}

/**
 * A private feed's copies, which the Archive lists without a feed or guid (`audioKeyCopies`):
 * by its private key (`archiveStoreIdentity`, the source being the show's feed and username, or
 * the audio link without a show), else by the v1 audio key of a copy archived before private keys.
 */
function feedlessCopies(
  episode: MatchedEpisode,
  podcast: MatchedShow | undefined,
  index: ArchiveCopyIndex
): Generator<ArchivedEpisodeItem> {
  const claim = { guid: episodeGuid(episode), mediaUrl: episode.mediaUrl };
  return audioKeyCopies(index, claim, (kind) =>
    kind === 'private' ? cachedPrivateKey(episode, podcast) : cachedEpisodeKey(episode, undefined)
  );
}

/**
 * Copies tied to the episode by key or feed, best first: the exact key (`exactLibraryKey`),
 * then a private feed's copy (`feedlessCopies`), then the same feed identity and guid (http or
 * https), then a re-hash with each other address of a copy listed without a guid. Lazy, so a
 * caller that needs one stops hashing at the first.
 */
function* keyOrFeedCopies(
  episode: MatchedEpisode,
  podcast: MatchedShow | undefined,
  index: ArchiveCopyIndex
): Generator<ArchivedEpisodeItem> {
  const exactKey = exactLibraryKey(episode, podcast);
  const exact = exactKey === undefined ? undefined : index.byKey.get(exactKey);
  if (exact) yield exact;
  // An episode downloaded back carries its copy's key, not a guid: its twins share the copy's.
  const restored = isRestoredCopy(episode);
  // Hashed only when some copy has no feed.
  if (!restored && index.hasFeedlessCopies) yield* feedlessCopies(episode, podcast, index);
  const guid = restored ? exact && copyGuid(exact, index) : episodeGuid(episode);
  if (!podcast || !guid) return;
  const show = showKeysOf(podcast);
  const sameFeed = show.feed ? index.byFeedGuid.get(pairKey(show.feed, guid)) : undefined;
  if (sameFeed) yield sameFeed;
  // The exact key already covers the current address, except for an episode downloaded back.
  const covered = restored ? undefined : show.canonicalFeed;
  yield* guidlessFeedCopies(index, show.feed, covered, (archivedFeed) =>
    cachedEpisodeKey({ ...episode, guid }, archivedFeed)
  );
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
  episode: MatchedEpisode,
  podcast: MatchedShow | undefined,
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
  episode: MatchedEpisode,
  podcast: MatchedShow | undefined,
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
  episode: MatchedEpisode,
  podcast: MatchedShow | undefined,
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

/** Shows that may hold the item. Any show may hold a copy without a feed, by its private or audio key. */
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

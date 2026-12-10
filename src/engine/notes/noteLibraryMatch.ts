/**
 * A stored note's episode and show in the library. `match`: by the note's episode ID, else the
 * first library episode (in library order) that is its restored copy, has its feed and guid, or
 * has its audio address; else only the show at its feed. `ownSubscription`: the show that is
 * the note's own subscription, and that show's episode of the note. A resolver indexes the
 * library once, so a run over many notes (a backfill quote, Retry of every pending note) reads
 * each address once instead of once per note.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { Episode, Podcast } from '../../models/types';
import { pairKey } from './archiveCopyIndex';
import { restoredCopyArchiveKey } from './archiveIdentity';
import { canonicalizeUrlWithoutQuery, EpisodeNote, feedSubscriptionIdentity } from './notesModel';

type LibraryEpisode = Pick<Episode, 'id' | 'podcastId' | 'guid' | 'mediaUrl'>;
type LibraryShow = Pick<Podcast, 'id' | 'feedUrl'>;

/** What a note is matched to the library by. */
export type NoteLibraryRef = Pick<EpisodeNote, 'episodeId' | 'episodeKey' | 'feedUrl' | 'episodeGuid' | 'mediaUrl'>;

export interface NoteLibraryMatch<E, P> {
  episode?: E;
  podcast?: P;
}

export interface NoteLibraryResolver<E, P> {
  /** The note's episode and show by any address it has: to play it, its bookmarks, its shares. */
  match(note: NoteLibraryRef): NoteLibraryMatch<E, P>;
  /**
   * The show that is the note's own subscription (`isSameFeedSubscription`), and that show's
   * episode with the note's episode ID, else its guid: what Retry, backfill and quotes take a
   * login and a fresh link from. `match` keeps one show per address without the query and
   * ranks matches by library order, so the same show's other subscription (its public feed
   * and a member feed) can shadow the note's own there.
   */
  ownSubscription(note: NoteLibraryRef): NoteLibraryMatch<E, P>;
}

/** An episode and its place in the library, so the earliest of several matches wins. */
interface Ranked<E> {
  episode: E;
  rank: number;
}

/** The library by address: each map keeps the first episode (or show) with that address. */
interface AddressIndex<E, P> {
  byRestoredKey: Map<string, Ranked<E>>;
  byFeedGuid: Map<string, Ranked<E>>;
  byMedia: Map<string, Ranked<E>>;
  showsByFeed: Map<string, P>;
}

/** The library by subscription: each show by its feed's identity, each episode by show and guid. */
interface SubscriptionIndex<E, P> {
  showsBySubscription: Map<string, P>;
  byShowGuid: Map<string, E>;
}

const canonicalFeed = (feedUrl: string): string => canonicalizeUrlWithoutQuery(feedUrl, true);
/** An episode's guid as a capture sends it (`buildCaptureInputFromStoreEpisode`), trimmed. */
const sentGuid = (episode: LibraryEpisode): string => (episode.guid || episode.id).trim();
const canonicalMedia = (mediaUrl: string): string => canonicalizeUrlWithoutQuery(mediaUrl, false);

function keepFirst<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key)) map.set(key, value);
}

/** Episodes by ID, the first of any repeated ID, as a search from the start finds it. */
function firstById<E extends LibraryEpisode>(episodes: readonly E[]): Map<string, E> {
  const byId = new Map<string, E>();
  for (const episode of episodes) keepFirst(byId, episode.id, episode);
  return byId;
}

function indexEpisode<E extends LibraryEpisode, P>(
  index: AddressIndex<E, P>,
  ranked: Ranked<E>,
  showFeed: string | undefined
): void {
  const { episode } = ranked;
  const restoredKey = restoredCopyArchiveKey(episode);
  if (restoredKey !== null) keepFirst(index.byRestoredKey, restoredKey, ranked);
  if (showFeed && episode.guid) keepFirst(index.byFeedGuid, pairKey(showFeed, episode.guid), ranked);
  const media = episode.mediaUrl ? canonicalMedia(episode.mediaUrl) : '';
  if (media) keepFirst(index.byMedia, media, ranked);
}

function buildAddressIndex<E extends LibraryEpisode, P extends LibraryShow>(
  episodes: readonly E[],
  podcasts: readonly P[],
  showsById: ReadonlyMap<string, P>
): AddressIndex<E, P> {
  const index: AddressIndex<E, P> = {
    byRestoredKey: new Map(),
    byFeedGuid: new Map(),
    byMedia: new Map(),
    showsByFeed: new Map(),
  };
  const feedOf = new Map<P, string>();
  for (const podcast of podcasts) {
    const feed = canonicalFeed(podcast.feedUrl);
    feedOf.set(podcast, feed);
    if (feed) keepFirst(index.showsByFeed, feed, podcast);
  }
  episodes.forEach((episode, rank) => {
    const show = showsById.get(episode.podcastId);
    indexEpisode(index, { episode, rank }, show && feedOf.get(show));
  });
  return index;
}

function earliest<E>(matches: readonly (Ranked<E> | undefined)[]): Ranked<E> | undefined {
  let best: Ranked<E> | undefined;
  for (const match of matches) if (match && (!best || match.rank < best.rank)) best = match;
  return best;
}

/** The note's episode by address (`AddressIndex`), the earliest in the library of its matches. */
function episodeByAddress<E, P>(index: AddressIndex<E, P>, note: NoteLibraryRef): Ranked<E> | undefined {
  const feed = canonicalFeed(note.feedUrl);
  const media = canonicalMedia(note.mediaUrl);
  return earliest([
    index.byRestoredKey.get(note.episodeKey),
    feed && note.episodeGuid ? index.byFeedGuid.get(pairKey(feed, note.episodeGuid)) : undefined,
    media ? index.byMedia.get(media) : undefined,
  ]);
}

function buildSubscriptionIndex<E extends LibraryEpisode, P extends LibraryShow>(
  episodes: readonly E[],
  podcasts: readonly P[]
): SubscriptionIndex<E, P> {
  const index: SubscriptionIndex<E, P> = { showsBySubscription: new Map(), byShowGuid: new Map() };
  for (const podcast of podcasts) {
    const identity = feedSubscriptionIdentity(podcast.feedUrl);
    if (identity) keepFirst(index.showsBySubscription, identity, podcast);
  }
  for (const episode of episodes) {
    const guid = sentGuid(episode);
    if (guid) keepFirst(index.byShowGuid, pairKey(episode.podcastId, guid), episode);
  }
  return index;
}

/** One library snapshot's indexes, each built on its first use. */
interface LazyLibrary<E, P> {
  podcasts: readonly P[];
  episodesById(): Map<string, E>;
  showsById(): Map<string, P>;
  addresses(): AddressIndex<E, P>;
  subscriptions(): SubscriptionIndex<E, P>;
}

function lazyLibrary<E extends LibraryEpisode, P extends LibraryShow>(
  episodes: readonly E[],
  podcasts: readonly P[]
): LazyLibrary<E, P> {
  let episodesById: Map<string, E> | undefined;
  let showsById: Map<string, P> | undefined;
  let addresses: AddressIndex<E, P> | undefined;
  let subscriptions: SubscriptionIndex<E, P> | undefined;
  const library: LazyLibrary<E, P> = {
    podcasts,
    episodesById: () => (episodesById ??= firstById(episodes)),
    showsById: () => (showsById ??= new Map(podcasts.map((it) => [it.id, it]))),
    addresses: () => (addresses ??= buildAddressIndex(episodes, podcasts, library.showsById())),
    subscriptions: () => (subscriptions ??= buildSubscriptionIndex(episodes, podcasts)),
  };
  return library;
}

function matchNote<E extends LibraryEpisode, P extends LibraryShow>(
  library: LazyLibrary<E, P>,
  note: NoteLibraryRef
): NoteLibraryMatch<E, P> {
  const direct = note.episodeId ? library.episodesById().get(note.episodeId) : undefined;
  if (direct) return { episode: direct, podcast: library.podcasts.find((it) => it.id === direct.podcastId) };
  const found = episodeByAddress(library.addresses(), note)?.episode;
  if (found) return { episode: found, podcast: library.showsById().get(found.podcastId) };
  const feed = canonicalFeed(note.feedUrl);
  return { episode: undefined, podcast: feed ? library.addresses().showsByFeed.get(feed) : undefined };
}

function ownSubscriptionOf<E extends LibraryEpisode, P extends LibraryShow>(
  library: LazyLibrary<E, P>,
  note: NoteLibraryRef
): NoteLibraryMatch<E, P> {
  const { showsBySubscription, byShowGuid } = library.subscriptions();
  const podcast = showsBySubscription.get(feedSubscriptionIdentity(note.feedUrl));
  if (!podcast) return {};
  const direct = note.episodeId ? library.episodesById().get(note.episodeId) : undefined;
  if (direct?.podcastId === podcast.id) return { episode: direct, podcast };
  const guid = note.episodeGuid?.trim();
  return { episode: guid ? byShowGuid.get(pairKey(podcast.id, guid)) : undefined, podcast };
}

/**
 * A resolver over one library snapshot. The episode ID needs no address, so the indexes are
 * built only when a note's ID no longer resolves (or a note's own subscription is asked for),
 * and then once for every later note.
 */
export function libraryNoteResolver<E extends LibraryEpisode, P extends LibraryShow>(
  episodes: readonly E[],
  podcasts: readonly P[]
): NoteLibraryResolver<E, P> {
  const library = lazyLibrary(episodes, podcasts);
  return {
    match: (note) => matchNote(library, note),
    ownSubscription: (note) => ownSubscriptionOf(library, note),
  };
}

/** The library's episodes and shows as the app's store holds them now. */
interface LibrarySnapshot<E, P> {
  episodes: readonly E[];
  podcasts: readonly P[];
}

/**
 * The resolver for the library as it is now (`readLibrary`), built again only when its
 * episodes or shows are new arrays: the store replaces them on every change (a feed refresh, a
 * login edit), so a resolver is never stale, and an unchanged library is indexed once.
 */
export function libraryResolverCache<E extends LibraryEpisode, P extends LibraryShow>(
  readLibrary: () => LibrarySnapshot<E, P>
): () => NoteLibraryResolver<E, P> {
  let built: (LibrarySnapshot<E, P> & { resolve: NoteLibraryResolver<E, P> }) | undefined;
  return () => {
    const { episodes, podcasts } = readLibrary();
    if (built?.episodes !== episodes || built.podcasts !== podcasts) {
      built = { episodes, podcasts, resolve: libraryNoteResolver(episodes, podcasts) };
    }
    return built.resolve;
  };
}

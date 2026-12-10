/**
 * The library as archived copies see it: a show's feed and title identities, which titles one
 * show alone has, and which shows a copy may belong to. `archiveIdentity.ts` matches copies to
 * episodes with these.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { Podcast } from '../../models/types';
import { foldCharacters } from '../search/localSearch';
import { ArchivedEpisodeItem, canonicalizeUrlWithoutQuery } from './notesModel';

const WEB_SCHEME = /^https?:\/\//i;
const WHITESPACE = /\s+/g;

export type ShowIdentity = Pick<Podcast, 'feedUrl' | 'title'>;

/** http and https copies of one feed are the same show. */
export function feedIdentity(feedUrl: string | undefined): string {
  const canonical = feedUrl ? canonicalizeUrlWithoutQuery(feedUrl) : '';
  return canonical.replace(WEB_SCHEME, '');
}

/** A show title as an identity: case, accents and spacing folded, punctuation kept ("C++" is not "C#"). */
export function showTitleIdentity(title: string | undefined): string {
  return title ? foldCharacters(title).replace(WHITESPACE, ' ').trim() : '';
}

export interface ShowKeys {
  canonicalFeed: string;
  feed: string;
  title: string;
}

/** A show's keys, worked out once per show object: a show's episodes all need the same ones. */
const showKeysCache = new WeakMap<ShowIdentity, ShowKeys>();

export function showKeysOf(podcast: ShowIdentity): ShowKeys {
  let keys = showKeysCache.get(podcast);
  if (!keys) {
    const canonicalFeed = podcast.feedUrl ? canonicalizeUrlWithoutQuery(podcast.feedUrl) : '';
    const feed = canonicalFeed.replace(WEB_SCHEME, '');
    keys = { canonicalFeed, feed, title: showTitleIdentity(podcast.title) };
    showKeysCache.set(podcast, keys);
  }
  return keys;
}

/** What the show-title rule needs from the library. */
export interface ArchiveLibrary {
  /** Titles exactly one library show has. */
  uniqueTitles: ReadonlySet<string>;
  /** Every library show's feed identity. */
  feeds: ReadonlySet<string>;
}

const libraryCache = new WeakMap<readonly ShowIdentity[], ArchiveLibrary>();
/** The last library built: reused while titles and feeds stay the same. */
let lastLibrary: { signature: string; library: ArchiveLibrary } | undefined;

function buildArchiveLibrary(podcasts: readonly ShowIdentity[]): ArchiveLibrary {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  const feeds = new Set<string>();
  for (const podcast of podcasts) {
    const { title, feed } = showKeysOf(podcast);
    if (feed) feeds.add(feed);
    if (title) (seen.has(title) ? repeated : seen).add(title);
  }
  return { uniqueTitles: new Set([...seen].filter((title) => !repeated.has(title))), feeds };
}

/**
 * The library as the show-title rule sees it, worked out once per show list. The same object
 * comes back while no title or feed changes, so a row that subscribes to it re-renders only then.
 */
export function archiveLibrary(podcasts: readonly ShowIdentity[]): ArchiveLibrary {
  const cached = libraryCache.get(podcasts);
  if (cached) return cached;
  let library = buildArchiveLibrary(podcasts);
  const signature = JSON.stringify([[...library.uniqueTitles].sort(), [...library.feeds].sort()]);
  if (lastLibrary?.signature === signature) library = lastLibrary.library;
  else lastLibrary = { signature, library };
  libraryCache.set(podcasts, library);
  return library;
}

/** What ties copies to library shows: their feeds, and the titles of those with a guid. */
function copyTies(items: readonly ArchivedEpisodeItem[]): { feeds: Set<string>; titles: Set<string> } {
  const feeds = new Set<string>();
  const titles = new Set<string>();
  for (const item of items) {
    const feed = feedIdentity(item.feedUrl);
    if (feed) feeds.add(feed);
    const title = item.guid?.trim() ? showTitleIdentity(item.podcastTitle) : '';
    if (title) titles.add(title);
  }
  return { feeds, titles };
}

/**
 * Library shows that may hold one of these copies, by feed or by show title. Only their
 * episodes need hashing, so a large library stays fast. A copy without a feed ties to none.
 */
export function libraryShowsForCopies(
  items: readonly ArchivedEpisodeItem[],
  podcasts: readonly Podcast[]
): Podcast[] {
  const { feeds, titles } = copyTies(items);
  return podcasts.filter((podcast) => {
    const show = showKeysOf(podcast);
    return feeds.has(show.feed) || titles.has(show.title);
  });
}

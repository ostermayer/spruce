/**
 * Browsing the listener's Archive by show. Archived items carry show and episode titles,
 * size and dates, and, for a public feed or one archived on this device, the feed and
 * artwork. A show is its library show when there is one (by feed; a copy without a feed by
 * a unique title), else its feed, else its title. Search is local and pure: query in, matching shows and
 * episodes out.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { isSubscribedShow } from '../library/hiddenShows';
import { Podcast } from '../../models/types';
import { resolvePodcastArtwork } from '../utils/artwork';
import { normalizeSearchText } from '../search/localSearch';
import { feedIdentity, showTitleIdentity } from './archiveLibrary';
import { ArchivedEpisodeItem } from './notesModel';

export const UNKNOWN_SHOW_TITLE = 'Unknown show';
export const UNKNOWN_SHOW_KEY = 'unknown';
const FEED_KEY_PREFIX = 'feed:';
const TITLE_KEY_PREFIX = 'title:';

export interface ShowSource {
  feedUrl?: string;
  podcastTitle?: string;
}

export interface ArchiveShow {
  /** Library show ID, else feed, else title. Changes only if the show joins or leaves the library. */
  key: string;
  title: string;
  artworkUrl?: string;
  /** The subscribed show these episodes belong to, if any. */
  podcastId?: string;
  feedUrl?: string;
  /** Newest archived first. */
  episodes: readonly ArchivedEpisodeItem[];
  totalBytes: number;
  newestArchivedAtMs: number;
}

/** Case-, accent-, punctuation- and spacing-insensitive form of a title: the app's shared search fold. */
export function foldForSearch(text: string | undefined): string {
  return text ? normalizeSearchText(text) : '';
}

export interface LibraryShows {
  byFeed: Map<string, Podcast>;
  /** Null when two library shows share the title, so neither is guessed. */
  byTitle: Map<string, Podcast | null>;
}

export function indexLibraryShows(podcasts: readonly Podcast[]): LibraryShows {
  const byFeed = new Map<string, Podcast>();
  const byTitle = new Map<string, Podcast | null>();
  for (const podcast of podcasts) {
    if (podcast.isImportedMedia) continue;
    const feed = feedIdentity(podcast.feedUrl);
    if (feed) byFeed.set(feed, podcast);
    const title = showTitleIdentity(podcast.title);
    if (title) byTitle.set(title, byTitle.has(title) ? null : podcast);
  }
  return { byFeed, byTitle };
}

/**
 * By feed, else by a unique title. A copy whose feed is not in the library stays apart even
 * when a library show has its title: two feeds may share a name.
 */
function libraryShowFor(source: ShowSource, library: LibraryShows): Podcast | undefined {
  const feed = feedIdentity(source.feedUrl);
  if (feed) return library.byFeed.get(feed);
  return library.byTitle.get(showTitleIdentity(source.podcastTitle)) ?? undefined;
}

function showKeyFor(source: ShowSource, podcast: Podcast | undefined): string {
  if (podcast) return `show:${podcast.id}`;
  const feed = feedIdentity(source.feedUrl);
  if (feed) return `${FEED_KEY_PREFIX}${feed}`;
  const title = showTitleIdentity(source.podcastTitle);
  return title ? `${TITLE_KEY_PREFIX}${title}` : UNKNOWN_SHOW_KEY;
}

/** Shared show matcher used by both Archive browsing and Notes Library folders/tree. */
export function libraryShowKey(
  source: ShowSource,
  library: LibraryShows
): { key: string; podcast?: Podcast } {
  const podcast = libraryShowFor(source, library);
  return { key: showKeyFor(source, podcast), podcast };
}

interface ShowGroup {
  podcast?: Podcast;
  items: ArchivedEpisodeItem[];
}

/**
 * Copies listed without a feed (archived before feeds were kept, or from a private feed)
 * join the one show outside the library that has their title and a feed. When library shows
 * share the title, the copy may be theirs, so it stays apart.
 */
function mergeTitleOnlyGroups(groups: Map<string, ShowGroup>, library: LibraryShows): void {
  const feedKeyByTitle = new Map<string, string | null>();
  for (const [key, group] of groups) {
    if (!key.startsWith(FEED_KEY_PREFIX)) continue;
    const title = showTitleIdentity(group.items.find((it) => it.podcastTitle)?.podcastTitle);
    if (title) feedKeyByTitle.set(title, feedKeyByTitle.has(title) ? null : key);
  }
  for (const [key, group] of groups) {
    const title = key.startsWith(TITLE_KEY_PREFIX) ? key.slice(TITLE_KEY_PREFIX.length) : '';
    const feedKey = title && !library.byTitle.has(title) ? feedKeyByTitle.get(title) : undefined;
    if (!feedKey) continue;
    groups.get(feedKey)?.items.push(...group.items);
    groups.delete(key);
  }
}

export function newestArchivedFirst(a: ArchivedEpisodeItem, b: ArchivedEpisodeItem): number {
  return b.archivedAtMs - a.archivedAtMs || a.episodeKey.localeCompare(b.episodeKey);
}

function buildShow(key: string, items: ArchivedEpisodeItem[], podcast?: Podcast): ArchiveShow {
  const episodes = items.slice().sort(newestArchivedFirst);
  const titled = episodes.find((it) => it.podcastTitle);
  const pictured = episodes.find((it) => it.artworkUrl);
  return {
    key,
    title: podcast?.title.trim() || titled?.podcastTitle || UNKNOWN_SHOW_TITLE,
    artworkUrl: resolvePodcastArtwork(podcast) ?? pictured?.artworkUrl,
    podcastId: podcast && isSubscribedShow(podcast) ? podcast.id : undefined,
    feedUrl: podcast?.feedUrl || episodes.find((it) => it.feedUrl)?.feedUrl,
    episodes,
    totalBytes: episodes.reduce((sum, it) => sum + it.bytes, 0),
    newestArchivedAtMs: episodes[0]?.archivedAtMs ?? 0,
  };
}

/**
 * A–Z by title, the order a listener scans for a name; Recently Archived already covers
 * "what is new". Unknown shows go last.
 */
function byShowTitle(a: ArchiveShow, b: ArchiveShow): number {
  const unknownOrder = Number(a.key === UNKNOWN_SHOW_KEY) - Number(b.key === UNKNOWN_SHOW_KEY);
  if (unknownOrder !== 0) return unknownOrder;
  const byTitle = a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true });
  return byTitle || a.key.localeCompare(b.key);
}

/** Archived episodes grouped into shows, A–Z, each show's episodes newest first. */
export function groupArchiveShows(
  items: readonly ArchivedEpisodeItem[],
  podcasts: readonly Podcast[]
): ArchiveShow[] {
  const library = indexLibraryShows(podcasts);
  const groups = new Map<string, ShowGroup>();
  for (const item of items) {
    const { key, podcast } = libraryShowKey(item, library);
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { podcast, items: [item] });
  }
  mergeTitleOnlyGroups(groups, library);
  return [...groups].map(([key, g]) => buildShow(key, g.items, g.podcast)).sort(byShowTitle);
}

export interface ArchiveSearchMatch {
  show: ArchiveShow;
  /** The show's episodes that match; all of them when the show's title matches. */
  episodes: readonly ArchivedEpisodeItem[];
}

const foldedTitleCache = new WeakMap<ArchivedEpisodeItem, string>();

function foldedEpisodeTitle(item: ArchivedEpisodeItem): string {
  let folded = foldedTitleCache.get(item);
  if (folded === undefined) {
    folded = foldForSearch(item.episodeTitle);
    foldedTitleCache.set(item, folded);
  }
  return folded;
}

export function searchTerms(query: string): string[] {
  const folded = foldForSearch(query);
  return folded ? folded.split(' ') : [];
}

function matchShow(show: ArchiveShow, terms: readonly string[]): ArchiveSearchMatch | null {
  const showTitle = foldForSearch(show.title);
  if (terms.every((term) => showTitle.includes(term))) return { show, episodes: show.episodes };
  // Every word must appear in the episode title or the show title ("hardcore 72").
  const episodes = show.episodes.filter((item) => {
    const episodeTitle = foldedEpisodeTitle(item);
    return terms.every((term) => episodeTitle.includes(term) || showTitle.includes(term));
  });
  return episodes.length > 0 ? { show, episodes } : null;
}

/**
 * Offline Archive search over show and episode titles. An empty query matches everything.
 * Pure on purpose: an online search can add results later without any change to the screen.
 */
export function searchArchive(
  shows: readonly ArchiveShow[],
  query: string
): ArchiveSearchMatch[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return shows.map((show) => ({ show, episodes: show.episodes }));
  const matches: ArchiveSearchMatch[] = [];
  for (const show of shows) {
    const match = matchShow(show, terms);
    if (match) matches.push(match);
  }
  return matches;
}

/** The newest archived episodes across every show. */
export function recentlyArchived(
  items: readonly ArchivedEpisodeItem[],
  limit: number
): ArchivedEpisodeItem[] {
  return items.slice().sort(newestArchivedFirst).slice(0, limit);
}

/**
 * The server lists a copy's feed, guid, artwork, publish date and duration only when it has
 * them (never for a private feed, nor for copies archived by older app versions). Those this
 * device recorded fill the gaps, so a refresh does not lose them.
 */
export function keepLocalArchiveDetails(
  fresh: readonly ArchivedEpisodeItem[],
  previous: readonly ArchivedEpisodeItem[]
): ArchivedEpisodeItem[] {
  if (previous.length === 0) return fresh.slice();
  const byKey = new Map(previous.map((item) => [item.episodeKey, item]));
  return fresh.map((item) => {
    const old = byKey.get(item.episodeKey);
    if (!old) return item;
    return {
      ...item,
      feedUrl: item.feedUrl ?? old.feedUrl,
      guid: item.guid ?? old.guid,
      artworkUrl: item.artworkUrl ?? old.artworkUrl,
      publishedAtMs: item.publishedAtMs ?? old.publishedAtMs,
      durationSec: item.durationSec ?? old.durationSec,
    };
  });
}

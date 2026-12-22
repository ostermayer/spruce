/**
 * Add tab search helpers: offline results from the library and recently seen directory
 * rows, and the merge of Super Search directory results below the direct ones.
 *
 * Pure (no React Native or Expo imports).
 */

import { syncsAsSubscription } from '../library/hiddenShows';
import { Episode, Podcast } from '../../models/types';
import { mergeDirectoryResults } from '../discovery/directoryService';
import { IdentifiedDirectoryPodcast } from '../discovery/showIdentity';
import { createSearcher } from './localSearch';

export type DirectoryMediaFilter = 'all' | 'audio' | 'video';

/** Directory rows kept in memory (this app session) for offline search. */
export const MAX_REMEMBERED_DIRECTORY_ROWS = 300;
export const MAX_OFFLINE_DIRECTORY_RESULTS = 60;
/** The second directory search, for the top Super Search term, stays small. */
export const SUPER_SEARCH_DIRECTORY_LIMIT = 15;

/** Charts and search results seen this session, newest first and de-duplicated. */
export class RecentDirectoryRows {
  private rows: IdentifiedDirectoryPodcast[] = [];

  remember(rows: readonly IdentifiedDirectoryPodcast[]): void {
    if (rows.length === 0) return;
    this.rows = mergeDirectoryResults([...rows], this.rows, MAX_REMEMBERED_DIRECTORY_ROWS);
  }

  list(): readonly IdentifiedDirectoryPodcast[] {
    return this.rows;
  }
}

export const recentDirectoryRows = new RecentDirectoryRows();

const searchLibraryShows = createSearcher((p: Podcast) => ({
  title: p.title,
  author: p.author,
  body: p.description,
}));

const searchDirectoryRows = createSearcher((row: IdentifiedDirectoryPodcast) => ({
  title: row.title,
  author: row.author,
  body: row.description,
}));

/** Library shows with at least one video episode, for the offline media filter. */
export function showIdsWithVideo(
  episodes: readonly Pick<Episode, 'podcastId' | 'mediaType'>[]
): Set<string> {
  const ids = new Set<string>();
  for (const episode of episodes) if (episode.mediaType === 'video') ids.add(episode.podcastId);
  return ids;
}

export function libraryShowAsDirectoryRow(p: Podcast, hasVideo = false): IdentifiedDirectoryPodcast {
  return {
    ...(hasVideo ? { hasVideo: true } : {}),
    id: p.id,
    title: p.title,
    author: p.author,
    artworkUrl: p.artworkUrl,
    feedUrl: p.feedUrl,
    genres: p.categories ?? [],
    description: p.description,
    explicit: p.explicit,
  };
}

function passesMediaFilter(row: IdentifiedDirectoryPodcast, filter: DirectoryMediaFilter): boolean {
  if (filter === 'video') return row.hasVideo === true;
  if (filter === 'audio') return row.hasVideo !== true;
  return true;
}

/**
 * Offline Add tab results: shows already in the library first (they need no network),
 * then matching directory rows seen earlier this session.
 */
export function offlineDirectoryResults(
  query: string,
  library: readonly Podcast[],
  remembered: readonly IdentifiedDirectoryPodcast[],
  filter: DirectoryMediaFilter,
  videoShowIds: ReadonlySet<string> = new Set()
): IdentifiedDirectoryPodcast[] {
  const subscribed = library.filter((p) => syncsAsSubscription(p) && Boolean(p.feedUrl));
  const fromLibrary = searchLibraryShows(subscribed, query)
    .map((hit) => libraryShowAsDirectoryRow(hit.item, videoShowIds.has(hit.item.id)))
    .filter((row) => passesMediaFilter(row, filter));
  const seen = searchDirectoryRows(
    remembered.filter((row) => passesMediaFilter(row, filter)),
    query
  ).map((hit) => hit.item);
  return mergeDirectoryResults(fromLibrary, seen, MAX_OFFLINE_DIRECTORY_RESULTS);
}

/**
 * Direct results, then Super Search rows that are not the same show. `relatedFrom` is the
 * index of the first Super Search row, or null when it added none.
 */
export function mergeSuperSearchRows(
  direct: readonly IdentifiedDirectoryPodcast[],
  related: readonly IdentifiedDirectoryPodcast[]
): { rows: IdentifiedDirectoryPodcast[]; relatedFrom: number | null } {
  const limit = direct.length + related.length;
  const base = mergeDirectoryResults([...direct], [], limit);
  const rows = mergeDirectoryResults(base, [...related], limit);
  return { rows, relatedFrom: rows.length > base.length ? base.length : null };
}

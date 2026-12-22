import { canLoadPreviewFeed } from '../utils/publicHost';
import { fetchAndParseFeed, type FetchFeedOptions } from '../parser/feedParser';
import { normalizeFeedUrl } from '../utils/formatters';
import type { DirectoryPodcast, Episode, Podcast } from '../../models/types';
import { episodeListDate } from '../library/backlog';
import { isSubscribedShow, mergePreviewEpisode, subscribedShows } from '../library/hiddenShows';
import {
  buildSubscribedShowIndex, findSubscribedPodcastId,
  type IdentifiedDirectoryPodcast, type SubscribedShowIndex,
} from './showIdentity';

export { canLoadPreviewFeed };

// Router decodes query values a second time. Keep percent escapes opaque until then.
export function previewRoute(feedUrl: string) {
  return { pathname: '/show/preview' as const, params: { feedUrl: feedUrl.replace(/~/g, '~~').replace(/%/g, '~p') } };
}

export function previewFeedUrl(value: unknown) {
  return typeof value === 'string' ? value.replace(/~[p~]/g, part => part === '~p' ? '%' : '~') : '';
}

// Keep the saved id and GUID mapping when a directory match has moved. The caller
// decides whether to display this in memory or commit the new address during Add.
export async function fetchPreviewFeed(
  feedUrl: string, directoryUrl: string | undefined, options: FetchFeedOptions
) {
  const request = { ...options, publicPreview: true };
  try {
    return await fetchAndParseFeed(feedUrl, request);
  } catch (error) {
    if (!options.existingPodcastId || options.signal?.aborted || !directoryUrl ||
        normalizeFeedUrl(directoryUrl) === normalizeFeedUrl(feedUrl) ||
        !canLoadPreviewFeed(directoryUrl, true)) throw error;
    return fetchAndParseFeed(directoryUrl, request);
  }
}

export function showRoute(podcast: Podcast) {
  return isSubscribedShow(podcast)
    ? `/podcast/${encodeURIComponent(podcast.id)}` as const
    : previewRoute(podcast.feedUrl);
}

export function hiddenFeedLookup(podcasts: readonly Podcast[], identities: SubscribedShowIndex['saved']) {
  const hidden = podcasts.filter(p => !isSubscribedShow(p));
  const index = buildSubscribedShowIndex(hidden, identities);
  const urls = new Map(hidden.map(p => [p.id, p.feedUrl]));
  return (row: IdentifiedDirectoryPodcast) => {
    const id = findSubscribedPodcastId(row, index);
    return id ? urls.get(id) : undefined;
  };
}

export function previewTarget(
  row: IdentifiedDirectoryPodcast,
  index: SubscribedShowIndex,
  hiddenFeedByIdentity: (row: IdentifiedDirectoryPodcast) => string | undefined
): { kind: 'podcast'; id: string } | { kind: 'preview'; feedUrl: string } {
  const id = findSubscribedPodcastId(row, index);
  if (id) return { kind: 'podcast', id };
  return { kind: 'preview', feedUrl: hiddenFeedByIdentity(row) ?? row.feedUrl };
}

export async function resolvePreviewTarget(row: IdentifiedDirectoryPodcast, read: () => {
  ensureDirectoryIdentitiesLoaded(): Promise<boolean>;
  podcasts: Podcast[];
  directoryIdentities: SubscribedShowIndex['saved'];
}) {
  await read().ensureDirectoryIdentitiesLoaded();
  const { podcasts, directoryIdentities } = read();
  return previewTarget(row, buildSubscribedShowIndex(subscribedShows(podcasts), directoryIdentities),
    hiddenFeedLookup(podcasts, directoryIdentities));
}

export function savedPreviewEpisode(
  state: { podcasts: Podcast[]; episodes: Episode[] }, podcast: Podcast, episode: Episode
) {
  const owner = state.podcasts.find(p => p.id === episode.podcastId);
  if (!owner || normalizeFeedUrl(owner.feedUrl) !== normalizeFeedUrl(podcast.feedUrl)) return undefined;
  return state.episodes.find(e => e.id === episode.id && e.podcastId === owner.id && e.guid === episode.guid);
}

export function previewEpisodes(parsed: Episode[], saved: ReadonlyMap<string, Episode>): Episode[] {
  return parsed.map(e => {
    const local = saved.get(e.id);
    return local ? mergePreviewEpisode(local, e) : e;
  }).sort((a, b) => episodeListDate(b) - episodeListDate(a));
}

export interface PreviewContent {
  podcast: Podcast;
  episodes: Episode[];
}

/** Offline and failed loads show the saved copy. A successful feed owns the list again. */
export function previewContent(
  live: PreviewContent | undefined, stored: Podcast | undefined, episodes: readonly Episode[],
  row?: DirectoryPodcast
): PreviewContent | undefined {
  const source = live?.podcast ?? stored;
  if (!source) return undefined;
  const podcast = !source.artworkUrl && row?.artworkUrl
    ? { ...source, artworkUrl: row.artworkUrl } : source;
  const local = stored ? episodes.filter(e => e.podcastId === stored.id) : [];
  const saved = new Map(local.map(e => [e.id, e]));
  return { podcast, episodes: previewEpisodes(live?.episodes ?? local, saved) };
}

export function previewHeader(
  row: DirectoryPodcast | undefined, content: PreviewContent | undefined, loaded: boolean
): DirectoryPodcast | undefined {
  if (!content) return row;
  const { podcast, episodes } = content;
  return {
    ...podcast,
    genres: podcast.categories.length ? podcast.categories : row?.genres ?? [],
    artworkUrl: podcast.artworkUrl || row?.artworkUrl || '',
    description: podcast.description || row?.description,
    author: podcast.author || row?.author || '',
    hasVideo: row?.hasVideo || episodes.some(e => e.mediaType === 'video'),
    episodeCount: loaded ? episodes.length : row?.episodeCount,
  };
}

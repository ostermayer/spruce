import type { DirectoryPodcast, Episode, Podcast } from '../../models/types';
import { episodeListDate } from '../library/backlog';
import { isSubscribedShow } from '../library/hiddenShows';
import {
  buildSubscribedShowIndex, findSubscribedPodcastId,
  type IdentifiedDirectoryPodcast, type SubscribedShowIndex,
} from './showIdentity';

export function showRoute(podcast: Podcast) {
  return isSubscribedShow(podcast)
    ? `/podcast/${encodeURIComponent(podcast.id)}` as const
    : { pathname: '/show/preview' as const, params: { feedUrl: podcast.feedUrl } };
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

export function previewEpisodes(parsed: Episode[], saved: ReadonlyMap<string, Episode>): Episode[] {
  return parsed.map(e => saved.get(e.id) ?? e).sort((a, b) => episodeListDate(b) - episodeListDate(a));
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

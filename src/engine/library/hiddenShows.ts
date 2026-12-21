import type { Episode, Playlist, Podcast } from '../../models/types';

/** Imported Media stays visible in the local library. */
export function isSubscribedShow(p: Pick<Podcast, 'notSubscribed'>): boolean {
  return !p.notSubscribed;
}

export function syncsAsSubscription(p: Pick<Podcast, 'notSubscribed' | 'isImportedMedia'>): boolean {
  return isSubscribedShow(p) && !p.isImportedMedia;
}

export function subscribedShows<T extends Pick<Podcast, 'notSubscribed'>>(list: readonly T[]): T[] {
  return list.filter(isSubscribedShow);
}

export interface HiddenShowKeepers {
  upNextIds: ReadonlySet<string>;
  playingId: string | null;
  playlistEpisodeIds: ReadonlySet<string>;
  queuedDownloadIds: ReadonlySet<string>;
}

function keepEpisode(ep: Episode, keep: HiddenShowKeepers): boolean {
  return ep.downloadStatus === 'downloaded' || ep.downloadStatus === 'downloading' ||
    ep.downloadStatus === 'queued' || keep.queuedDownloadIds.has(ep.id) ||
    keep.upNextIds.has(ep.id) || keep.playingId === ep.id || keep.playlistEpisodeIds.has(ep.id) ||
    (ep.positionMs > 0 && !ep.isPlayed) || ep.isStarred || ep.bookmarks.length > 0;
}

export function hiddenShowIdsToRemove(
  podcasts: readonly Podcast[], episodes: readonly Episode[], keepers: HiddenShowKeepers
): string[] {
  const candidates = new Set(podcasts.filter(p => !isSubscribedShow(p) && !p.isImportedMedia).map(p => p.id));
  if (!candidates.size) return [];
  for (const ep of episodes) {
    if (candidates.has(ep.podcastId) && keepEpisode(ep, keepers)) candidates.delete(ep.podcastId);
  }
  return [...candidates];
}

export function hiddenShowRows(
  parsed: { podcast: Podcast; episodes: Episode[] }, episodeId: string, nowMs: number
): { podcast: Podcast; episode: Episode } | null {
  const episode = parsed.episodes.find(ep => ep.id === episodeId);
  if (!episode || parsed.podcast.isImportedMedia) return null;
  return {
    podcast: { ...parsed.podcast, notSubscribed: true, subscribedAt: nowMs, awaitingFirstEpisodes: undefined },
    episode,
  };
}

/** A playlist can travel to another device. Its local preview episodes cannot. */
export function shareablePlaylists(
  playlists: Playlist[], podcasts: readonly Podcast[], episodes: readonly Episode[]
): Playlist[] {
  const hidden = new Set(podcasts.filter(p => !isSubscribedShow(p)).map(p => p.id));
  if (!hidden.size) return playlists;
  const local = new Set(episodes.filter(ep => hidden.has(ep.podcastId)).map(ep => ep.id));
  return playlists.map(pl => ({
    ...pl,
    manualEpisodeIds: pl.manualEpisodeIds.filter(id => !local.has(id)),
    ...(pl.rules && { rules: { ...pl.rules, podcastIds: pl.rules.podcastIds.filter(id => !hidden.has(id)) } }),
  }));
}

/** Preserve all live state and any saved episodes that have since rolled off the feed. */
export function includeNewEpisodes(current: Episode[], incoming: Episode[]): Episode[] {
  const known = new Set(current.map(ep => ep.id));
  return [...incoming.filter(ep => !known.has(ep.id)), ...current];
}

import { refreshedFeedFields } from '../parser/refreshedEpisode';
import { refreshedDownloadFields } from '../downloads/transferPolicy';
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
    ep.downloadStatus === 'queued' || ep.downloadStatus === 'failed' || keep.queuedDownloadIds.has(ep.id) ||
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
  const fresh = new Map(incoming.map(ep => [ep.id, ep]));
  const merged = current.map(saved => {
    const next = fresh.get(saved.id);
    if (!next) return saved;
    fresh.delete(saved.id);
    return mergePreviewEpisode(saved, next);
  });
  return [...fresh.values(), ...merged];
}

/** A new enclosure URL must not reset progress or discard a local file. */
export function mergePreviewEpisode(saved: Episode, incoming: Episode): Episode {
  if (saved === incoming) return saved;
  return {
    ...incoming,
    ...refreshedFeedFields(saved, incoming),
    ...refreshedDownloadFields(saved, { action: 'keep', deleteFile: false }),
    chaptersSource: incoming.chapters.length ? incoming.chaptersSource : saved.chaptersSource,
    positionMs: saved.positionMs, isPlayed: saved.isPlayed, playedAt: saved.playedAt,
    isStarred: saved.isStarred, bookmarks: saved.bookmarks, isArchived: saved.isArchived,
    listenerTouchedAt: saved.listenerTouchedAt, updatedAt: saved.updatedAt, addedAt: saved.addedAt,
  };
}

export function savedFeedParseOptions(show: Podcast | undefined, episodes: readonly Episode[]) {
  if (!show) return {};
  return {
    existingPodcastId: show.id,
    guidByMediaUrl: new Map(episodes.filter(ep => ep.podcastId === show.id).map(ep => [ep.mediaUrl, ep.guid])),
  };
}

/** Promotion changes the contents peers see even if the local list itself did not change. */
export function promotionPlaylistRevisions(playlists: Playlist[], saved: Episode[], now: number) {
  const ids = new Set(saved.map(e => e.id));
  const revisions = new Map<string, number>();
  for (const pl of playlists) {
    if (!pl.isSmart && pl.manualEpisodeIds.some(id => ids.has(id))) {
      revisions.set(pl.id, Math.max(now, (pl.updatedAt ?? 0) + 1));
    }
  }
  return revisions;
}

import { normalizeFeedUrl } from '../utils/formatters';
import { refreshedFeedFields } from '../parser/refreshedEpisode';
import { refreshedDownloadFields } from '../downloads/transferPolicy';
import type { Episode, ListeningStatEntry, Playlist, Podcast } from '../../models/types';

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

type RestoredRef = { id: string; episodeIds: string[]; scope: boolean };
export type DeferredSubscription = Podcast & { restoredPlaylistRefs?: RestoredRef[] };

/** Only the references in the backup may pass through a local preview's privacy filter.
 * Keep that provenance with the deferred row, including across a cold start. */
export function deferSubscription(
  show: Podcast, hiddenId: string, episodes: Episode[], lists: Playlist[]
): DeferredSubscription {
  const local = new Set(episodes.filter(ep => ep.podcastId === hiddenId).map(ep => ep.id));
  const refs: RestoredRef[] = [];
  for (const pl of lists) {
    const episodeIds = pl.manualEpisodeIds.filter(id => local.has(id));
    const scope = !!pl.rules?.podcastIds.includes(hiddenId);
    if (episodeIds.length || scope) refs.push({ id: pl.id, episodeIds, scope });
  }
  return refs.length ? { ...show, restoredPlaylistRefs: refs } : show;
}

export function backupSubscriptions(podcasts: Podcast[], deferred: DeferredSubscription[]) {
  const byFeed = new Map<string, Podcast>();
  for (const { restoredPlaylistRefs, ...pod } of deferred) {
    if (syncsAsSubscription(pod)) byFeed.set(normalizeFeedUrl(pod.feedUrl), pod);
  }
  for (const pod of podcasts) {
    if (syncsAsSubscription(pod)) byFeed.set(normalizeFeedUrl(pod.feedUrl), pod);
  }
  return [...byFeed.values()];
}

export function shareablePendingStates<T extends { podcastFeedUrl: string }>(
  pending: T[], podcasts: readonly Podcast[], deferred: DeferredSubscription[]
): T[] {
  const hidden = new Set(podcasts.filter(p => p.notSubscribed).map(p => normalizeFeedUrl(p.feedUrl)));
  for (const show of deferred) hidden.delete(normalizeFeedUrl(show.feedUrl));
  return pending.filter(row => !hidden.has(normalizeFeedUrl(row.podcastFeedUrl)));
}

/** A playlist can travel to another device. Its local preview episodes cannot. */
export function shareablePlaylists(
  playlists: Playlist[], podcasts: readonly Podcast[], episodes: readonly Episode[], target: 'backup' | 'pear' = 'backup',
  deferred: DeferredSubscription[] = []
): Playlist[] {
  const hidden = new Set(podcasts.filter(p => !isSubscribedShow(p)).map(p => p.id));
  if (!hidden.size) return playlists;
  const local = new Set(episodes.filter(ep => hidden.has(ep.podcastId)).map(ep => ep.id));
  // Pear replaces a whole record by revision. Sending a partial record would
  // delete valid entries on a peer that subscribes to this show.
  if (target === 'pear') return playlists.filter(pl =>
    !pl.manualEpisodeIds.some(id => local.has(id)) && !pl.rules?.podcastIds.some(id => hidden.has(id))
  );
  const allowed = new Map<string, Set<string>>();
  const hiddenByFeed = new Map(podcasts.filter(p => p.notSubscribed).map(p => [normalizeFeedUrl(p.feedUrl), p.id]));
  for (const show of deferred) {
    const id = hiddenByFeed.get(normalizeFeedUrl(show.feedUrl));
    if (!id) continue;
    for (const ref of show.restoredPlaylistRefs ?? []) {
      const ids = allowed.get(ref.id) ?? new Set<string>();
      if (ref.scope) ids.add(id);
      for (const episodeId of ref.episodeIds) ids.add(episodeId);
      allowed.set(ref.id, ids);
    }
  }
  return playlists.map(pl => {
    const keep = allowed.get(pl.id);
    return {
      ...pl,
      manualEpisodeIds: pl.manualEpisodeIds.filter(id => !local.has(id) || keep?.has(id)),
      ...(pl.rules && { rules: { ...pl.rules, podcastIds: pl.rules.podcastIds.filter(id => !hidden.has(id) || keep?.has(id)) } }),
    };
  });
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
    fileSizeBytes: saved.downloadStatus === 'downloaded' ? saved.fileSizeBytes : incoming.fileSizeBytes,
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
  const shows = new Set(saved.map(e => e.podcastId));
  const revisions = new Map<string, number>();
  for (const pl of playlists) {
    if (pl.manualEpisodeIds.some(id => ids.has(id)) || pl.rules?.podcastIds.some(id => shows.has(id))) {
      revisions.set(pl.id, Math.max(now, (pl.updatedAt ?? 0) + 1));
    }
  }
  return revisions;
}

/** Keep device-only entries at their old slots when a peer wins a playlist edit. */
export function keepLocalPlaylistEntries(
  incoming: Playlist, live: Playlist | undefined, hiddenShows: Set<string>, hiddenEpisodes: Set<string>
): Playlist {
  if (!live || !hiddenShows.size) return incoming;
  const retain = (current: string[], next: string[], local: Set<string>) => {
    const ids = next.filter(id => !local.has(id) || !current.includes(id));
    current.forEach((id, i) => { if (local.has(id)) ids.splice(i, 0, id); });
    return ids;
  };
  return {
    ...incoming,
    manualEpisodeIds: retain(live.manualEpisodeIds, incoming.manualEpisodeIds, hiddenEpisodes),
    ...(incoming.rules && live.rules && { rules: { ...incoming.rules,
      podcastIds: retain(live.rules.podcastIds, incoming.rules.podcastIds, hiddenShows) } }),
  };
}

function hiddenShowIds(podcasts: Podcast[]) {
  return new Set(podcasts.filter(p => p.notSubscribed).map(p => p.id));
}

export function visibleEpisodeIds(podcasts: Podcast[], episodes: Episode[]) {
  const hidden = hiddenShowIds(podcasts);
  return new Set(episodes.filter(e => !hidden.has(e.podcastId)).map(e => e.id));
}

export function hasVisibleLibraryContent(podcasts: Podcast[], episodes: Episode[]) {
  if (podcasts.some(isSubscribedShow)) return true;
  const hidden = hiddenShowIds(podcasts);
  return episodes.some(e => !hidden.has(e.podcastId));
}

export function visibleListeningStats(
  stats: Record<string, ListeningStatEntry>, episodes: Episode[], podcasts: Podcast[]
) {
  // A missing show can still have listening history from before an unsubscribe.
  const hidden = hiddenShowIds(podcasts);
  const sorted = Object.values(stats)
    .filter(e => !hidden.has(e.podcastId) && (e.totalListenedSeconds > 0 || e.episodesCompleted > 0))
    .sort((a, b) => b.totalListenedSeconds - a.totalListenedSeconds);
  const played = episodes.filter(e => e.isPlayed && !hidden.has(e.podcastId)).length;
  return {
    totalSeconds: sorted.reduce((sum, e) => sum + e.totalListenedSeconds, 0),
    totalCompleted: Math.max(played, sorted.reduce((sum, e) => sum + e.episodesCompleted, 0)),
    sorted,
    maxSec: sorted[0]?.totalListenedSeconds || 1,
  };
}

/**
 * "Newest only" for new subscriptions. When the listener subscribes to a show, only its
 * newest episode counts as unplayed. Older episodes stay in the show's All list, playable
 * and with isPlayed = false, but they are left out of unplayed counts, the Unplayed
 * playlist, the icon badge and auto-download until the listener touches them.
 * The rule is computed, never written, so it sends no gPodder or Pear action.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { Episode, Podcast } from '../../models/types';

/** The one episode per show that stays unplayed when the listener subscribes. */
interface NewestAtSubscribe {
  readonly listDate: number;
  readonly episodeId: string;
}

export interface BacklogIndex {
  /** Per show: its newest episode at subscribe time. Others dated at or before it are backlog. */
  readonly newestAtSubscribeByPodcastId: ReadonlyMap<string, NewestAtSubscribe>;
}

type PodcastsInput = readonly Podcast[] | Readonly<Record<string, Podcast>>;

/** The date lists sort by: the feed date, or when Spruce first saw an undated episode. */
export function episodeListDate(episode: Pick<Episode, 'pubDate' | 'addedAt'>): number {
  return episode.pubDate || episode.addedAt;
}

function subscribedAtByPodcastId(podcasts: PodcastsInput): Map<string, number> {
  const list: readonly Podcast[] = Array.isArray(podcasts)
    ? podcasts
    : Object.values(podcasts);
  const out = new Map<string, number>();
  for (const podcast of list) {
    // A show without a subscribe time keeps its old behaviour: every episode counts.
    if (podcast.isImportedMedia || !(podcast.subscribedAt > 0)) continue;
    out.set(podcast.id, podcast.subscribedAt);
  }
  return out;
}

/**
 * Undated episodes all share the time Spruce first saw them, and a season can share one
 * feed date, so ties fall back to season, episode number and id. Exactly one episode wins.
 */
function isNewerForSubscribe(episode: Episode, current: Episode): boolean {
  const byDate = episodeListDate(episode) - episodeListDate(current);
  if (byDate !== 0) return byDate > 0;
  const bySeason = (episode.season ?? 0) - (current.season ?? 0);
  if (bySeason !== 0) return bySeason > 0;
  const byNumber = (episode.episodeNumber ?? 0) - (current.episodeNumber ?? 0);
  if (byNumber !== 0) return byNumber > 0;
  return episode.id > current.id;
}

export function buildBacklogIndex(
  podcasts: PodcastsInput,
  episodes: readonly Episode[]
): BacklogIndex {
  const subscribedAt = subscribedAtByPodcastId(podcasts);
  const newest = new Map<string, Episode>();
  for (const episode of episodes) {
    const since = subscribedAt.get(episode.podcastId);
    if (since === undefined || episodeListDate(episode) > since) continue;
    const current = newest.get(episode.podcastId);
    if (!current || isNewerForSubscribe(episode, current)) {
      newest.set(episode.podcastId, episode);
    }
  }
  const out = new Map<string, NewestAtSubscribe>();
  for (const [podcastId, episode] of newest) {
    out.set(podcastId, { listDate: episodeListDate(episode), episodeId: episode.id });
  }
  return { newestAtSubscribeByPodcastId: out };
}

const indexCache = new WeakMap<readonly Episode[], WeakMap<object, BacklogIndex>>();

/** One index per library snapshot, shared by every list, row and store decision. */
export function getBacklogIndex(
  podcasts: PodcastsInput,
  episodes: readonly Episode[]
): BacklogIndex {
  let byPodcasts = indexCache.get(episodes);
  if (!byPodcasts) {
    byPodcasts = new WeakMap();
    indexCache.set(episodes, byPodcasts);
  }
  const cached = byPodcasts.get(podcasts);
  if (cached) return cached;
  const index = buildBacklogIndex(podcasts, episodes);
  byPodcasts.set(podcasts, index);
  return index;
}

/** Playing, starring, downloading, bookmarking or marking an episode makes it count again. */
function hasListenerTouch(episode: Episode): boolean {
  return (
    episode.positionMs > 0 ||
    episode.isStarred ||
    episode.downloadStatus !== 'not_downloaded' ||
    episode.bookmarks.length > 0 ||
    (episode.updatedAt ?? 0) > 0
  );
}

/** Older than the show's newest episode at subscribe time, whether touched or not. */
export function isBackCatalogueEpisode(episode: Episode, index: BacklogIndex): boolean {
  const newest = index.newestAtSubscribeByPodcastId.get(episode.podcastId);
  if (!newest || episode.id === newest.episodeId) return false;
  return episodeListDate(episode) <= newest.listDate;
}

export function isBacklogEpisode(episode: Episode, index: BacklogIndex): boolean {
  if (episode.isPlayed || hasListenerTouch(episode)) return false;
  return isBackCatalogueEpisode(episode, index);
}

/** Unplayed for counts, the Unplayed playlist, the icon badge and auto-download. */
export function countsAsUnplayed(episode: Episode, index: BacklogIndex): boolean {
  return !episode.isPlayed && !isBacklogEpisode(episode, index);
}

/** The Mark toggle adds a backlog episode to Unplayed; any other episode flips. */
export function nextPlayedForToggle(
  episode: Pick<Episode, 'isPlayed'>,
  isBacklog: boolean
): boolean {
  return isBacklog ? false : !episode.isPlayed;
}

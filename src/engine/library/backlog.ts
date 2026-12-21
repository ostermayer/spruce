/**
 * "Newest only" for new subscriptions. When the listener subscribes to a show, only its
 * newest episode counts as unplayed. Older episodes stay in the show's All list, playable
 * and with isPlayed = false, but they are left out of unplayed counts, the Unplayed
 * playlist, the icon badge and auto-download until the listener touches them.
 * The rule is computed, never written, so it sends no gPodder or Pear action.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { isSubscribedShow } from './hiddenShows';
import { Episode, Podcast } from '../../models/types';

/** The one episode per show that stays unplayed when the listener subscribes. */
interface NewestAtSubscribe {
  readonly listDate: number;
  readonly episodeId: string;
}

export interface BacklogIndex {
  readonly hiddenIds: ReadonlySet<string>;
  /** Per show: its newest episode at subscribe time. Others dated at or before it are backlog. */
  readonly newestAtSubscribeByPodcastId: ReadonlyMap<string, NewestAtSubscribe>;
}

type PodcastsInput = readonly Podcast[] | Readonly<Record<string, Podcast>>;

/** The date lists sort by: the feed date, or when Spruce first saw an undated episode. */
export function episodeListDate(episode: Pick<Episode, 'pubDate' | 'addedAt'>): number {
  return episode.pubDate || episode.addedAt;
}

function subscribedAtByPodcastId(podcasts: PodcastsInput, hiddenIds: Set<string>): Map<string, number> {
  const list: readonly Podcast[] = Array.isArray(podcasts)
    ? podcasts
    : Object.values(podcasts);
  const out = new Map<string, number>();
  for (const podcast of list) {
    if (!isSubscribedShow(podcast)) {
      hiddenIds.add(podcast.id);
      continue;
    }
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
  const hiddenIds = new Set<string>();
  const subscribedAt = subscribedAtByPodcastId(podcasts, hiddenIds);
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
  return { newestAtSubscribeByPodcastId: out, hiddenIds };
}

/**
 * Subscribe times for a show whose backlog starts at an earlier `anchor` (a gPodder add
 * found after the previous sync). The line moves back only when every episode has a real
 * date and one is at or before the anchor. An undated episode lists at its fetch time, after
 * any anchor, so it would count as new; with no episode at or before the anchor, none marks
 * the line and every one would count. Membership keeps the subscribe time, so an older Pear
 * tombstone cannot remove the show.
 */
export function anchoredSubscribeTimes(
  subscribedAt: number,
  anchor: number | undefined,
  episodes: readonly Pick<Episode, 'pubDate'>[]
): Pick<Podcast, 'subscribedAt' | 'peerSubscribedAt'> {
  if (anchor === undefined || !(anchor > 0) || anchor >= subscribedAt) return { subscribedAt };
  const allDated = episodes.every((episode) => episode.pubDate > 0);
  const marksLine = allDated && episodes.some((episode) => episode.pubDate <= anchor);
  return marksLine ? { subscribedAt: anchor, peerSubscribedAt: subscribedAt } : { subscribedAt };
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

/**
 * Playing, starring, downloading, bookmarking, marking or queuing an episode makes it count
 * again.
 */
function hasListenerTouch(episode: Episode): boolean {
  return (
    episode.positionMs > 0 ||
    episode.isStarred ||
    episode.downloadStatus !== 'not_downloaded' ||
    episode.bookmarks.length > 0 ||
    (episode.updatedAt ?? 0) > 0 ||
    (episode.listenerTouchedAt ?? 0) > 0
  );
}

function withLocalTouch(episode: Episode, nowMs: number): Episode {
  if (episode.isPlayed || (episode.listenerTouchedAt ?? 0) > 0) return episode;
  return { ...episode, listenerTouchedAt: nowMs };
}

/**
 * Queuing an episode keeps it in Unplayed after it leaves Up Next, like a star. The mark is
 * local; the sync revision stays as it is, so the queue never beats a peer's played state.
 * Only a played or already marked episode comes back as is: a download can be deleted and
 * Undo can restore an old revision, so those touches do not last.
 */
export function withQueueTouch(episode: Episode, nowMs: number): Episode {
  return withLocalTouch(episode, nowMs);
}

/**
 * Starting playback counts as a touch right away, while the episode plays and before pause or
 * seek commits a live position to the episode list. Uses the same local-only mark as
 * `withQueueTouch` (`listenerTouchedAt`, never `updatedAt`), so sync revisions stay untouched.
 */
export function withPlayTouch(episode: Episode, nowMs: number): Episode {
  return withLocalTouch(episode, nowMs);
}

/**
 * Whether a player status confirms real playback for the active generation: either the feed
 * video controller has proven sustained playback (`videoConfirmed`, covering the iOS
 * metadata-start path where `readyToPlay` stays absent), or a loaded, playing, non-buffering
 * status has advanced past the generation's observed loaded baseline position (`baselinePositionMs`).
 * Always enforces active generation, once-per-generation, playing, no error/finish, and no pause/clip echo.
 */
export function isConfirmedPlaybackStart(
  status: {
    generation: number;
    isLoaded: boolean;
    isPlaying: boolean;
    isBuffering: boolean;
    didJustFinish?: boolean;
    error?: string | null;
    positionMs: number;
  },
  context: {
    activeGeneration: number;
    touchedGeneration: number;
    baselinePositionMs: number | null;
    startPending: boolean;
    selfPauseEcho: boolean;
    clipStopEcho?: boolean;
    videoConfirmed?: boolean;
  }
): boolean {
  if (
    context.activeGeneration <= 0 ||
    status.generation !== context.activeGeneration ||
    status.generation === context.touchedGeneration ||
    !status.isPlaying ||
    status.didJustFinish ||
    Boolean(status.error) ||
    context.selfPauseEcho ||
    context.clipStopEcho
  ) {
    return false;
  }
  if (context.videoConfirmed) return true;
  return (
    status.isLoaded &&
    !status.isBuffering &&
    !context.startPending &&
    context.baselinePositionMs !== null &&
    status.positionMs > context.baselinePositionMs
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
  return index.hiddenIds.has(episode.podcastId) || isBackCatalogueEpisode(episode, index);
}

/** Unplayed for counts, the Unplayed playlist, the icon badge and auto-download. */
export function countsAsUnplayed(episode: Episode, index: BacklogIndex): boolean {
  // A local download can be marked played normally, but only subscriptions count.
  return !index.hiddenIds.has(episode.podcastId) && !episode.isPlayed && !isBacklogEpisode(episode, index);
}

/** The Mark toggle adds a backlog episode to Unplayed; any other episode flips. */
export function nextPlayedForToggle(
  episode: Pick<Episode, 'isPlayed'>,
  isBacklog: boolean
): boolean {
  return isBacklog ? false : !episode.isPlayed;
}

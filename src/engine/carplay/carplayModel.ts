/**
 * Pure Apple CarPlay Audio Snapshot Builder & Controls Model.
 *
 * ZERO React Native / Expo imports so 100% unit-testable in Node.
 * Matches `modules/spruce-carplay/ios/SpruceCarPlayManager.swift` Codable structs 1:1.
 */

import { subscribedShows } from '../library/hiddenShows';
import {
  Episode,
  GlobalSettings,
  Playlist,
  Podcast,
} from '../../models/types';
import { countsAsUnplayed, getBacklogIndex } from '../library/backlog';
import { buildPodcastsMap, getEpisodesByIdMap } from '../library/lookupIndex';
import { evaluatePlaylist } from '../playlists/smartPlaylistEngine';
import { resolveEffectivePlaybackRules } from '../downloads/retentionRules';
import {
  formatDurationCompact,
  formatRelativeDate,
  formatRemainingCompact,
  formatTimeMs,
} from '../utils/formatters';
import { resolveEpisodeArtwork, resolvePodcastArtwork } from '../utils/artwork';

export interface CarPlayPlaybackInput {
  currentEpisodeId: string | null;
  queueEpisodeIds: string[];
  isPlaying: boolean;
  positionMs: number;
  durationMs: number;
  playbackSpeed: number;
}

export const CARPLAY_SPEED_STEPS = [1.0, 1.25, 1.5, 1.75, 2.0] as const;
export const MAX_CARPLAY_LIST_ITEMS = 60;
export const MAX_CARPLAY_PODCASTS = 80;
export const MAX_CARPLAY_PODCAST_EPISODES = 25;
export const MAX_CARPLAY_PLAYLISTS = 30;
export const MAX_CARPLAY_UP_NEXT = 30;
export const MAX_CARPLAY_CHAPTERS = 60;

export interface CarPlayChapterPayload {
  title: string;
  startMs: number;
  subtitle: string | null;
}

export interface CarPlayEpisodePayload {
  id: string;
  podcastId: string;
  title: string;
  subtitle: string;
  artworkUrl: string | null;
  progress: number;
  isPlayed: boolean;
  isDownloaded: boolean;
  isStarred: boolean;
  isExplicit: boolean;
}

export interface CarPlayPlaylistPayload {
  id: string;
  name: string;
  subtitle: string;
  icon: string | null;
  isSmart: boolean;
  episodeIds: string[];
}

export interface CarPlayPodcastPayload {
  id: string;
  title: string;
  subtitle: string;
  artworkUrl: string | null;
  episodeIds: string[];
}

export interface CarPlayNowPlayingPayload {
  episodeId: string | null;
  title: string | null;
  podcastTitle: string | null;
  isPlaying: boolean;
  playbackSpeed: number;
  isStarred: boolean;
  chapters: CarPlayChapterPayload[];
  upNextEpisodeIds: string[];
}

export interface CarPlayLibrarySnapshot {
  unplayedPlaylistId: string;
  unplayedEpisodeIds: string[];
  downloadedEpisodeIds: string[];
  playlists: CarPlayPlaylistPayload[];
  podcasts: CarPlayPodcastPayload[];
  episodes: Record<string, CarPlayEpisodePayload>;
  nowPlaying: CarPlayNowPlayingPayload;
}

/**
 * Cycles CarPlay playback speed cleanly through standard spoken-word steps:
 *   1.0x -> 1.25x -> 1.5x -> 1.75x -> 2.0x -> 1.0x
 */
export interface ChapterCommandFields {
  episodeId?: string;
  chapterStartMs?: number;
}

/**
 * A chapter row carries the episode it was built for. After an auto-advance the list can
 * still show the old episode's chapters, so a tap applies only to that same episode.
 */
export function shouldApplyChapterCommand<T extends ChapterCommandFields>(
  cmd: T,
  currentEpisodeId: string | null
): cmd is T & { episodeId: string; chapterStartMs: number } {
  return (
    typeof cmd.episodeId === 'string' &&
    cmd.episodeId === currentEpisodeId &&
    typeof cmd.chapterStartMs === 'number' &&
    Number.isFinite(cmd.chapterStartMs)
  );
}

/** JSON writes NaN and Infinity as null, which native decodes as a missing field. */
function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

export function getNextCarPlaySpeed(currentSpeed: number): number {
  const safe = Number.isFinite(currentSpeed) ? currentSpeed : 1.0;
  for (const step of CARPLAY_SPEED_STEPS) {
    if (step > safe + 0.04) return step;
  }
  return CARPLAY_SPEED_STEPS[0];
}

/**
 * Compact 1-line CarPlay subtitle for an episode row:
 *  - In-progress: "Podcast Name · 14m left"
 *  - Unplayed: "Podcast Name · 42m · Today"
 */
export function formatCarPlayEpisodeSubtitle(
  episode: Episode,
  podcast: Podcast | undefined,
  effectiveSpeed = 1.0,
  includePodcastName = true
): string {
  const parts: string[] = [];
  if (includePodcastName && podcast?.title) {
    parts.push(podcast.title);
  }
  if (episode.positionMs > 0 && !episode.isPlayed && episode.durationMs > 0) {
    const rem = formatRemainingCompact(
      episode.durationMs,
      episode.positionMs,
      effectiveSpeed
    );
    if (rem) parts.push(rem);
  } else if (episode.durationMs > 0) {
    const dur = formatDurationCompact(episode.durationMs);
    if (dur) parts.push(dur);
  }
  const relDate = formatRelativeDate(episode.pubDate || episode.addedAt);
  if (relDate) parts.push(relDate);
  return parts.join(' · ');
}

function clampProgress(positionMs: number, durationMs: number, isPlayed: boolean): number {
  if (isPlayed) return 1;
  if (!Number.isFinite(positionMs) || !Number.isFinite(durationMs) || durationMs <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(1, positionMs / durationMs));
}

function cleanArtworkUrl(uri: string | undefined): string | null {
  if (!uri || typeof uri !== 'string') return null;
  const trimmed = uri.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('https://') || trimmed.startsWith('file://')) {
    return trimmed;
  }
  return null;
}

type CarPlayQueueInput = Pick<CarPlayPlaybackInput, 'currentEpisodeId' | 'queueEpisodeIds'>;

/** The queue after the current episode: what CarPlay's Up Next lists, before its cap. */
function upcomingQueueIds(playback: CarPlayQueueInput): string[] {
  const queue = Array.isArray(playback.queueEpisodeIds) ? playback.queueEpisodeIds : [];
  const currentIdx = playback.currentEpisodeId ? queue.indexOf(playback.currentEpisodeId) : -1;
  const tail = currentIdx >= 0 ? queue.slice(currentIdx + 1) : queue;
  return tail.filter((id) => id !== playback.currentEpisodeId);
}

/** The `source` the native Up Next list puts on its `play_episode` rows. */
export const CARPLAY_UP_NEXT_SOURCE = 'up_next';

/**
 * A `play_episode` tap that should keep the current queue, like the player's Up Next row: a
 * row of the Up Next list (its `source`) for an episode still in the upcoming queue. A tap in
 * a show list, Unplayed or Downloads starts that list's own queue, as on base.
 */
export function isCarPlayUpNextTap(
  playback: CarPlayQueueInput,
  tap: { episodeId: string; source?: string }
): boolean {
  if (tap.source !== CARPLAY_UP_NEXT_SOURCE) return false;
  return upcomingQueueIds(playback).includes(tap.episodeId);
}

export function buildCarPlayNowPlayingPayload(params: {
  episodes: Episode[];
  podcastsById: Record<string, Podcast>;
  playback: CarPlayPlaybackInput;
}): CarPlayNowPlayingPayload {
  const { episodes, podcastsById, playback } = params;
  const rawEpisodesById = getEpisodesByIdMap(episodes);
  const isVisibleEpisode = (ep: Episode | undefined): ep is Episode =>
    Boolean(ep && !podcastsById[ep.podcastId]?.notSubscribed);

  const currentEpRaw = playback.currentEpisodeId
    ? rawEpisodesById.get(playback.currentEpisodeId)
    : undefined;
  const currentEp = isVisibleEpisode(currentEpRaw) ? currentEpRaw : undefined;
  const currentPod = currentEp ? podcastsById[currentEp.podcastId] : undefined;

  const chapters: CarPlayChapterPayload[] = currentEp
    ? [...currentEp.chapters]
        .sort((a, b) => a.startMs - b.startMs)
        .slice(0, MAX_CARPLAY_CHAPTERS)
        .map((ch) => {
          const startMs = Math.max(0, Math.round(finiteOrZero(ch.startMs)));
          return {
            title: ch.title || 'Chapter',
            startMs,
            subtitle: formatTimeMs(startMs),
          };
        })
    : [];

  const upNextEpisodeIds = upcomingQueueIds(playback)
    .filter((id) => isVisibleEpisode(rawEpisodesById.get(id)))
    .slice(0, MAX_CARPLAY_UP_NEXT);

  return {
    episodeId: currentEp?.id ?? null,
    title: currentEp?.title ?? null,
    podcastTitle: currentPod?.title ?? null,
    isPlaying: Boolean(playback.isPlaying && currentEp),
    playbackSpeed:
      Number.isFinite(playback.playbackSpeed) && playback.playbackSpeed > 0
        ? playback.playbackSpeed
        : 1.0,
    isStarred: Boolean(currentEp?.isStarred),
    chapters,
    upNextEpisodeIds,
  };
}

/**
 * Builds the complete, bounded JSON-serializable CarPlay library snapshot from Spruce's store.
 */
export function buildCarPlayLibrarySnapshot(params: {
  podcasts: Podcast[];
  episodes: Episode[];
  playlists: Playlist[];
  playback: CarPlayPlaybackInput;
  settings: GlobalSettings;
}): CarPlayLibrarySnapshot {
  const { podcasts, playlists, playback, settings } = params;
  const podcastsById = buildPodcastsMap(podcasts);
  const hasHiddenPodcast = podcasts.some((pod) => pod.notSubscribed);
  const episodes = hasHiddenPodcast
    ? params.episodes.filter((ep) => !podcastsById[ep.podcastId]?.notSubscribed)
    : params.episodes;
  const episodesById = getEpisodesByIdMap(episodes);
  // "Newest only": a new subscription's older episodes are not unplayed, as on the phone.
  const backlog = getBacklogIndex(podcastsById, episodes);
  const isUnplayed = (ep: Episode) => countsAsUnplayed(ep, backlog);

  const referencedIds = new Set<string>();
  const trackIds = (ids: string[]) => {
    for (const id of ids) referencedIds.add(id);
  };

  // 1. Playlists (ordered by displayOrder)
  const orderedPlaylists = [...playlists]
    .sort((a, b) => a.displayOrder - b.displayOrder)
    .slice(0, MAX_CARPLAY_PLAYLISTS);

  const carPlayPlaylists: CarPlayPlaylistPayload[] = [];
  let unplayedPlaylistId = 'pl_unplayed';
  let unplayedEpisodeIds: string[] = [];

  for (const pl of orderedPlaylists) {
    const matched = evaluatePlaylist(pl, episodes, podcastsById).slice(
      0,
      MAX_CARPLAY_LIST_ITEMS
    );
    const ids = matched.map((e) => e.id);
    trackIds(ids);

    if (pl.id === 'pl_unplayed') {
      unplayedPlaylistId = pl.id;
      unplayedEpisodeIds = ids;
    }

    carPlayPlaylists.push({
      id: pl.id,
      name: pl.name,
      subtitle: `${ids.length} episode${ids.length === 1 ? '' : 's'}`,
      icon: pl.icon ?? null,
      isSmart: Boolean(pl.isSmart),
      episodeIds: ids,
    });
  }

  // Fallback if custom playlists removed pl_unplayed
  if (unplayedEpisodeIds.length === 0 && !orderedPlaylists.some((p) => p.id === 'pl_unplayed')) {
    const fallbackUnplayed = episodes
      .filter((e) => isUnplayed(e) && !e.isArchived)
      .sort((a, b) => (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt))
      .slice(0, MAX_CARPLAY_LIST_ITEMS)
      .map((e) => e.id);
    unplayedEpisodeIds = fallbackUnplayed;
    trackIds(fallbackUnplayed);
  }

  // 2. Downloads tab (offline-ready episodes, unplayed first then most recent download)
  const downloadedEpisodeIds = episodes
    .filter((e) => e.downloadStatus === 'downloaded' && !e.isArchived)
    .sort((a, b) => {
      if (a.isPlayed !== b.isPlayed) return a.isPlayed ? 1 : -1;
      return (b.downloadedAt || b.pubDate || b.addedAt) - (a.downloadedAt || a.pubDate || a.addedAt);
    })
    .slice(0, MAX_CARPLAY_LIST_ITEMS)
    .map((e) => e.id);
  trackIds(downloadedEpisodeIds);

  // 3. Podcasts tab (grouped with unplayed-first episode list per show)
  const episodesByPodcast = new Map<string, Episode[]>();
  for (const ep of episodes) {
    if (ep.isArchived) continue;
    const arr = episodesByPodcast.get(ep.podcastId);
    if (arr) arr.push(ep);
    else episodesByPodcast.set(ep.podcastId, [ep]);
  }

  const orderedPodcasts = subscribedShows(podcasts)
    .sort((a, b) => a.title.localeCompare(b.title))
    .slice(0, MAX_CARPLAY_PODCASTS);

  const carPlayPodcasts: CarPlayPodcastPayload[] = orderedPodcasts.map((pod) => {
    const showEps = episodesByPodcast.get(pod.id) ?? [];
    const unplayedCount = showEps.filter(isUnplayed).length;
    const sortedShowEps = [...showEps]
      .sort((a, b) => {
        const aUnplayed = isUnplayed(a);
        if (aUnplayed !== isUnplayed(b)) return aUnplayed ? -1 : 1;
        return (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt);
      })
      .slice(0, MAX_CARPLAY_PODCAST_EPISODES);
    const ids = sortedShowEps.map((e) => e.id);
    trackIds(ids);

    const subtitle =
      unplayedCount > 0
        ? `${unplayedCount} unplayed`
        : showEps.length > 0
          ? `${showEps.length} episode${showEps.length === 1 ? '' : 's'}`
          : 'No episodes';

    return {
      id: pod.id,
      title: pod.title,
      subtitle,
      artworkUrl: cleanArtworkUrl(resolvePodcastArtwork(pod)),
      episodeIds: ids,
    };
  });

  // 4. Now Playing & Up Next
  const nowPlaying = buildCarPlayNowPlayingPayload({
    episodes,
    podcastsById,
    playback,
  });
  if (nowPlaying.episodeId) referencedIds.add(nowPlaying.episodeId);
  trackIds(nowPlaying.upNextEpisodeIds);

  // 5. Deduplicated episode dictionary containing ONLY referenced IDs (keeps snapshot compact!)
  const episodeMap: Record<string, CarPlayEpisodePayload> = {};
  for (const id of referencedIds) {
    const ep = episodesById.get(id);
    if (!ep) continue;
    const pod = podcastsById[ep.podcastId];
    const effectiveSpeed = resolveEffectivePlaybackRules(
      pod,
      settings,
      ep.mediaType
    ).playbackSpeed;
    const livePositionMs =
      playback.currentEpisodeId === ep.id ? playback.positionMs : ep.positionMs;
    const liveDurationMs =
      playback.currentEpisodeId === ep.id && playback.durationMs > 0
        ? playback.durationMs
        : ep.durationMs;

    episodeMap[id] = {
      id: ep.id,
      podcastId: ep.podcastId,
      title: ep.title,
      subtitle: formatCarPlayEpisodeSubtitle(
        { ...ep, positionMs: livePositionMs, durationMs: liveDurationMs },
        pod,
        effectiveSpeed,
        true
      ),
      artworkUrl: cleanArtworkUrl(resolveEpisodeArtwork(ep, pod)),
      progress: clampProgress(livePositionMs, liveDurationMs, ep.isPlayed),
      isPlayed: Boolean(ep.isPlayed),
      isDownloaded: ep.downloadStatus === 'downloaded',
      isStarred: Boolean(ep.isStarred),
      isExplicit: Boolean(ep.explicit ?? pod?.explicit),
    };
  }

  return {
    unplayedPlaylistId,
    unplayedEpisodeIds,
    downloadedEpisodeIds,
    playlists: carPlayPlaylists,
    podcasts: carPlayPodcasts,
    episodes: episodeMap,
    nowPlaying,
  };
}

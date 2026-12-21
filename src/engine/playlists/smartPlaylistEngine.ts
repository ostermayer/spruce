/**
 * Downcast Smart Playlist & Manual Playlist Evaluation Engine.
 * Supports full multi-criteria filtering (All/Any match mode, Include/Exclude podcasts,
 * Play status, Download status, Media type, Starred, Age, Duration), Podcast Priority
 * sorting, episode limits, and built-in default Downcast playlists.
 */

import {
  Episode,
  getEpisodePlayStatus,
  Playlist,
  PlaylistSortOrder,
  Podcast,
  SmartPlaylistRules,
} from '../../models/types';
import { BacklogIndex, getBacklogIndex, isBacklogEpisode } from '../library/backlog';
import { getEpisodesByIdMap } from '../library/lookupIndex';
import { priorityRank } from '../library/podcastPriority';

/** Built-in Unplayed playlist: the default open screen and the show → Unplayed fallback. */
export const UNPLAYED_PLAYLIST_ID = 'pl_unplayed';

export const DEFAULT_SMART_RULES: SmartPlaylistRules = {
  matchMode: 'all',
  podcastScope: 'all',
  podcastIds: [],
  playStatus: 'unplayed_or_in_progress',
  downloadStatus: 'any',
  mediaType: 'any',
  starred: 'any',
  age: 'any',
  duration: 'any',
  maxEpisodes: null,
  autoDownloadMatching: false,
};

export function createBuiltInPlaylists(): Playlist[] {
  const now = Date.now();
  return [
    {
      id: UNPLAYED_PLAYLIST_ID,
      name: 'Unplayed',
      icon: 'ellipse',
      isSmart: true,
      isBuiltIn: true,
      sortOrder: 'newest_first',
      continuousPlay: true,
      rules: {
        ...DEFAULT_SMART_RULES,
        playStatus: 'unplayed_or_in_progress',
      },
      manualEpisodeIds: [],
      displayOrder: 0,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'pl_downloaded',
      name: 'Downloaded',
      icon: 'arrow-down-circle',
      isSmart: true,
      isBuiltIn: true,
      sortOrder: 'priority_then_newest',
      continuousPlay: true,
      rules: {
        ...DEFAULT_SMART_RULES,
        playStatus: 'unplayed_or_in_progress',
        downloadStatus: 'downloaded',
      },
      manualEpisodeIds: [],
      displayOrder: 1,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'pl_in_progress',
      name: 'In Progress',
      icon: 'time',
      isSmart: true,
      isBuiltIn: true,
      sortOrder: 'newest_first',
      continuousPlay: true,
      rules: {
        ...DEFAULT_SMART_RULES,
        playStatus: 'in_progress',
      },
      manualEpisodeIds: [],
      displayOrder: 2,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'pl_recent',
      name: 'Recent (7 Days)',
      icon: 'calendar',
      isSmart: true,
      isBuiltIn: true,
      sortOrder: 'newest_first',
      continuousPlay: true,
      rules: {
        ...DEFAULT_SMART_RULES,
        playStatus: 'unplayed_or_in_progress',
        age: '7d',
      },
      manualEpisodeIds: [],
      displayOrder: 3,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'pl_starred',
      name: 'Starred',
      icon: 'star',
      isSmart: true,
      isBuiltIn: true,
      sortOrder: 'newest_first',
      continuousPlay: true,
      rules: {
        ...DEFAULT_SMART_RULES,
        playStatus: 'any',
        starred: 'starred',
      },
      manualEpisodeIds: [],
      displayOrder: 4,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'pl_video',
      name: 'Video Podcasts',
      icon: 'videocam',
      isSmart: true,
      isBuiltIn: true,
      sortOrder: 'newest_first',
      continuousPlay: true,
      rules: {
        ...DEFAULT_SMART_RULES,
        playStatus: 'unplayed_or_in_progress',
        mediaType: 'video',
      },
      manualEpisodeIds: [],
      displayOrder: 5,
      createdAt: now,
      updatedAt: now,
    },
  ];
}

function matchesPlayStatus(episode: Episode, filter: SmartPlaylistRules['playStatus']): boolean {
  if (filter === 'any') return true;
  const status = getEpisodePlayStatus(episode);
  if (filter === 'unplayed') return status === 'unplayed';
  if (filter === 'in_progress') return status === 'in_progress';
  if (filter === 'played') return status === 'played';
  if (filter === 'unplayed_or_in_progress') {
    return status === 'unplayed' || status === 'in_progress';
  }
  return true;
}

function matchesDownloadStatus(
  episode: Episode,
  filter: SmartPlaylistRules['downloadStatus']
): boolean {
  if (filter === 'any') return true;
  if (filter === 'downloaded') return episode.downloadStatus === 'downloaded';
  if (filter === 'not_downloaded') return episode.downloadStatus !== 'downloaded';
  return true;
}

function matchesAge(
  episode: Episode,
  filter: SmartPlaylistRules['age'],
  nowMs: number
): boolean {
  if (filter === 'any') return true;
  const dayMs = 86400000;
  const ageMs = nowMs - episode.pubDate;
  if (filter === '24h') return ageMs <= dayMs;
  if (filter === '7d') return ageMs <= 7 * dayMs;
  if (filter === '30d') return ageMs <= 30 * dayMs;
  if (filter === '90d') return ageMs <= 90 * dayMs;
  return true;
}

function matchesDuration(
  episode: Episode,
  filter: SmartPlaylistRules['duration']
): boolean {
  if (filter === 'any') return true;
  if (episode.durationMs <= 0) return false;
  const mins = episode.durationMs / 60000;
  if (filter === 'under_15m') return mins < 15;
  if (filter === 'under_30m') return mins < 30;
  if (filter === 'under_60m') return mins < 60;
  if (filter === 'over_60m') return mins >= 60;
  return true;
}

/** The podcast scope is a hard filter in every match mode (Downcast's Include/Exclude list). */
function inPodcastScope(episode: Episode, rules: SmartPlaylistRules): boolean {
  if (rules.podcastScope === 'include') return rules.podcastIds.includes(episode.podcastId);
  if (rules.podcastScope === 'exclude') return !rules.podcastIds.includes(episode.podcastId);
  return true;
}

/** The active checks of every rule but play status. */
function checksApartFromPlayStatus(
  episode: Episode,
  rules: SmartPlaylistRules,
  nowMs: number
): boolean[] {
  const checks: boolean[] = [];
  if (rules.downloadStatus !== 'any') {
    checks.push(matchesDownloadStatus(episode, rules.downloadStatus));
  }
  if (rules.mediaType !== 'any') checks.push(episode.mediaType === rules.mediaType);
  if (rules.starred !== 'any') {
    checks.push(rules.starred === 'starred' ? episode.isStarred : !episode.isStarred);
  }
  if (rules.age !== 'any') checks.push(matchesAge(episode, rules.age, nowMs));
  if (rules.duration !== 'any') checks.push(matchesDuration(episode, rules.duration));
  return checks;
}

function combineChecks(checks: boolean[], matchMode: SmartPlaylistRules['matchMode']): boolean {
  if (checks.length === 0) return true;
  return matchMode === 'all' ? checks.every(Boolean) : checks.some(Boolean);
}

/**
 * `backlog` leaves episodes older than their subscription out of every unplayed filter
 * ("Newest only"); they still match rules that ignore play status.
 */
export function episodeMatchesSmartRules(
  episode: Episode,
  rules: SmartPlaylistRules,
  nowMs = Date.now(),
  backlog?: BacklogIndex
): boolean {
  if (!inPodcastScope(episode, rules)) return false;
  const checks = checksApartFromPlayStatus(episode, rules, nowMs);
  if (rules.playStatus !== 'any') {
    const isBacklog = backlog !== undefined && isBacklogEpisode(episode, backlog);
    checks.push(!isBacklog && matchesPlayStatus(episode, rules.playStatus));
  }
  return combineChecks(checks, rules.matchMode);
}

/**
 * The same rules with the play status check counted as met: whether an episode could be in
 * the playlist whatever its play status. Loop Lists replays a smart playlist's entry only while
 * this holds, so one that left for another reason (a deleted download) stays out (round 16).
 */
export function matchesSmartRulesApartFromPlayStatus(
  episode: Episode,
  rules: SmartPlaylistRules,
  nowMs = Date.now()
): boolean {
  if (!inPodcastScope(episode, rules)) return false;
  const checks = checksApartFromPlayStatus(episode, rules, nowMs);
  if (rules.playStatus !== 'any') checks.push(true);
  return combineChecks(checks, rules.matchMode);
}

type EpisodeComparator = (a: Episode, b: Episode) => number;

const episodeDate = (episode: Episode) => episode.pubDate || episode.addedAt;

/**
 * Last tie-break of every sort. Without it, episodes with equal keys keep the library's
 * array order, which a refresh changes, so an episode limit could swap which one is in.
 */
const byEpisodeId: EpisodeComparator = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const newestFirst: EpisodeComparator = (a, b) =>
  episodeDate(b) - episodeDate(a) || byEpisodeId(a, b);
const oldestFirst: EpisodeComparator = (a, b) =>
  episodeDate(a) - episodeDate(b) || byEpisodeId(a, b);
const shortestFirst: EpisodeComparator = (a, b) =>
  (a.durationMs || Number.MAX_SAFE_INTEGER) - (b.durationMs || Number.MAX_SAFE_INTEGER) ||
  newestFirst(a, b);
const longestFirst: EpisodeComparator = (a, b) =>
  b.durationMs - a.durationMs || newestFirst(a, b);

/** Through `priorityRank`, so numbers stored by older versions sort as Normal. */
function byPriority(podcastsById: Record<string, Podcast>): EpisodeComparator {
  return (a, b) =>
    priorityRank(podcastsById[a.podcastId]) - priorityRank(podcastsById[b.podcastId]);
}

/** The comparator for a sort order; `null` keeps the list as it is (manual order). */
function playlistComparator(
  sortOrder: PlaylistSortOrder,
  podcastsById: Record<string, Podcast>
): EpisodeComparator | null {
  const rankDiff = byPriority(podcastsById);
  const title = (e: Episode) => podcastsById[e.podcastId]?.title ?? '';
  switch (sortOrder) {
    case 'newest_first':
      return newestFirst;
    case 'oldest_first':
      return oldestFirst;
    case 'priority_then_newest':
      return (a, b) => rankDiff(a, b) || newestFirst(a, b);
    case 'priority_then_oldest':
      return (a, b) => rankDiff(a, b) || oldestFirst(a, b);
    case 'shortest_first':
      return shortestFirst;
    case 'longest_first':
      return longestFirst;
    case 'podcast_title':
      return (a, b) => title(a).localeCompare(title(b)) || newestFirst(a, b);
    case 'manual':
    default:
      return null;
  }
}

export function sortEpisodesForPlaylist(
  episodes: Episode[],
  sortOrder: PlaylistSortOrder,
  podcastsById: Record<string, Podcast>
): Episode[] {
  const comparator = playlistComparator(sortOrder, podcastsById);
  return comparator ? [...episodes].sort(comparator) : [...episodes];
}

export function sortByPriorityThenNewest(
  episodes: Episode[],
  podcastsById: Record<string, Podcast>
): Episode[] {
  return sortEpisodesForPlaylist(episodes, 'priority_then_newest', podcastsById);
}

/**
 * Priority Play's queue order: higher-priority shows first. A stable sort by level only, so
 * within a level the list keeps its own order (the playlist's sort, such as Unplayed Order),
 * and with every show at the same level Priority Play follows the list.
 */
export function sortByPriorityKeepingOrder(
  episodes: readonly Episode[],
  podcastsById: Record<string, Podcast>
): Episode[] {
  // The index tie-break keeps the order stable on every JS engine, not only spec-compliant ones.
  return episodes
    .map((episode, index) => ({
      episode,
      index,
      rank: priorityRank(podcastsById[episode.podcastId]),
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ episode }) => episode);
}

/**
 * Counts how many episodes match a playlist's criteria without sorting the matched list.
 * Respects `rules.maxEpisodes` so live preview counts stay identical to `evaluatePlaylist(...).length`.
 */
export function countPlaylistMatches(params: {
  isSmart: boolean;
  rules?: SmartPlaylistRules;
  manualEpisodeIds?: readonly string[];
  episodes: readonly Episode[];
  podcastsById: Record<string, Podcast>;
  nowMs?: number;
}): number {
  const { isSmart, episodes, podcastsById } = params;
  if (!isSmart) {
    const manualIds = params.manualEpisodeIds;
    if (!manualIds || manualIds.length === 0) return 0;
    const byId = getEpisodesByIdMap(episodes);
    let count = 0;
    for (let i = 0; i < manualIds.length; i++) {
      if (byId.has(manualIds[i])) count++;
    }
    return count;
  }

  const rules = params.rules ?? DEFAULT_SMART_RULES;
  const nowMs = params.nowMs ?? Date.now();
  const maxEpisodes = rules.maxEpisodes && rules.maxEpisodes > 0 ? rules.maxEpisodes : 0;
  const backlog =
    rules.playStatus === 'any' ? undefined : getBacklogIndex(podcastsById, episodes);

  let count = 0;
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    if (!ep.isArchived && episodeMatchesSmartRules(ep, rules, nowMs, backlog)) {
      count++;
      if (maxEpisodes > 0 && count >= maxEpisodes) {
        return maxEpisodes;
      }
    }
  }
  return count;
}

/**
 * Evaluates either a Smart Playlist or a Manual Playlist against the library.
 */
export function evaluatePlaylist(
  playlist: Playlist,
  allEpisodes: Episode[],
  podcastsById: Record<string, Podcast>,
  nowMs = Date.now()
): Episode[] {
  if (!playlist.isSmart) {
    const byId = new Map<string, Episode>();
    for (const ep of allEpisodes) byId.set(ep.id, ep);
    const manualList: Episode[] = [];
    for (const id of playlist.manualEpisodeIds) {
      const ep = byId.get(id);
      if (ep) manualList.push(ep);
    }
    if (playlist.sortOrder === 'manual') return manualList;
    return sortEpisodesForPlaylist(manualList, playlist.sortOrder, podcastsById);
  }

  const rules = playlist.rules ?? DEFAULT_SMART_RULES;
  const backlog =
    rules.playStatus === 'any' ? undefined : getBacklogIndex(podcastsById, allEpisodes);
  const matched = allEpisodes.filter(
    (ep) => !ep.isArchived && episodeMatchesSmartRules(ep, rules, nowMs, backlog)
  );
  const sorted = sortEpisodesForPlaylist(matched, playlist.sortOrder, podcastsById);

  if (rules.maxEpisodes && rules.maxEpisodes > 0) {
    return sorted.slice(0, rules.maxEpisodes);
  }
  return sorted;
}

export function describeSmartRulesSummary(rules: SmartPlaylistRules): string {
  const parts: string[] = [];

  if (rules.playStatus === 'unplayed') parts.push('Unplayed');
  else if (rules.playStatus === 'in_progress') parts.push('In Progress');
  else if (rules.playStatus === 'unplayed_or_in_progress') parts.push('Unplayed');
  else if (rules.playStatus === 'played') parts.push('Played');

  if (rules.downloadStatus === 'downloaded') parts.push('Downloaded');
  else if (rules.downloadStatus === 'not_downloaded') parts.push('Streaming');

  if (rules.mediaType === 'audio') parts.push('Audio');
  else if (rules.mediaType === 'video') parts.push('Video');

  if (rules.starred === 'starred') parts.push('Starred');
  else if (rules.starred === 'unstarred') parts.push('Unstarred');
  if (rules.age !== 'any') parts.push(`Last ${rules.age}`);
  if (rules.duration !== 'any') parts.push(rules.duration.replace('_', ' '));

  if (rules.podcastScope === 'include') {
    parts.push(`${rules.podcastIds.length} shows`);
  } else if (rules.podcastScope === 'exclude') {
    parts.push(`Excl. ${rules.podcastIds.length}`);
  }

  return parts.length > 0 ? parts.join(' • ') : 'All Episodes';
}

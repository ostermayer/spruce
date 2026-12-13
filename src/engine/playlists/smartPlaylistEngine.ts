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

export function sortEpisodesForPlaylist(
  episodes: Episode[],
  sortOrder: PlaylistSortOrder,
  podcastsById: Record<string, Podcast>
): Episode[] {
  const list = [...episodes];

  const getPriority = (podcastId: string) =>
    podcastsById[podcastId]?.settings.priority ?? 100;
  const getPodcastTitle = (podcastId: string) =>
    podcastsById[podcastId]?.title ?? '';

  switch (sortOrder) {
    case 'newest_first':
      return list.sort((a, b) => (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt));
    case 'oldest_first':
      return list.sort((a, b) => (a.pubDate || a.addedAt) - (b.pubDate || b.addedAt));
    case 'priority_then_newest':
      return list.sort((a, b) => {
        const diff = getPriority(a.podcastId) - getPriority(b.podcastId);
        return diff !== 0 ? diff : (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt);
      });
    case 'priority_then_oldest':
      return list.sort((a, b) => {
        const diff = getPriority(a.podcastId) - getPriority(b.podcastId);
        return diff !== 0 ? diff : (a.pubDate || a.addedAt) - (b.pubDate || b.addedAt);
      });
    case 'shortest_first':
      return list.sort((a, b) => {
        const da = a.durationMs || Number.MAX_SAFE_INTEGER;
        const db = b.durationMs || Number.MAX_SAFE_INTEGER;
        return da - db || (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt);
      });
    case 'longest_first':
      return list.sort(
        (a, b) => b.durationMs - a.durationMs || (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt)
      );
    case 'podcast_title':
      return list.sort((a, b) => {
        const cmp = getPodcastTitle(a.podcastId).localeCompare(getPodcastTitle(b.podcastId));
        return cmp !== 0 ? cmp : (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt);
      });
    case 'manual':
    default:
      return list;
  }
}

export function sortByPriorityThenNewest(
  episodes: Episode[],
  podcastsById: Record<string, Podcast>
): Episode[] {
  return sortEpisodesForPlaylist(episodes, 'priority_then_newest', podcastsById);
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

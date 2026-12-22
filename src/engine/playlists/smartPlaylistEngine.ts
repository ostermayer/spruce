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

const AGE_WINDOW_MS: Partial<Record<SmartPlaylistRules['age'], number>> = {
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  '90d': 90 * 86_400_000,
};

function matchesAge(
  episode: Episode,
  filter: SmartPlaylistRules['age'],
  nowMs: number
): boolean {
  const windowMs = AGE_WINDOW_MS[filter];
  if (!windowMs) return true;
  return nowMs - episode.pubDate <= windowMs;
}

/**
 * Returns the earliest epoch timestamp (`> nowMs`) at which any non-archived episode currently
 * inside `rules.age` crosses the age boundary and expires, or `null` when `rules.age === 'any'`
 * or no episode is currently inside the age window.
 */
export function nextSmartRulesAgeExpiryMs(
  episodes: readonly Pick<Episode, 'isArchived' | 'pubDate'>[],
  rules: Pick<SmartPlaylistRules, 'age'>,
  nowMs = Date.now()
): number | null {
  const windowMs = AGE_WINDOW_MS[rules.age];
  if (!windowMs) return null;
  let earliest: number | null = null;
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    if (ep.isArchived) continue;
    if (nowMs - ep.pubDate <= windowMs) {
      const expiresAt = ep.pubDate + windowMs + 1;
      if (expiresAt > nowMs && (earliest === null || expiresAt < earliest)) {
        earliest = expiresAt;
      }
    }
  }
  return earliest;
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
function inPodcastScope(
  episode: Episode,
  rules: SmartPlaylistRules,
  scopeSet?: ReadonlySet<string>
): boolean {
  if (rules.podcastScope === 'include') {
    return scopeSet ? scopeSet.has(episode.podcastId) : rules.podcastIds.includes(episode.podcastId);
  }
  if (rules.podcastScope === 'exclude') {
    return scopeSet
      ? !scopeSet.has(episode.podcastId)
      : !rules.podcastIds.includes(episode.podcastId);
  }
  return true;
}

function buildScopeSet(rules: SmartPlaylistRules): ReadonlySet<string> | undefined {
  return rules.podcastScope !== 'all' ? new Set(rules.podcastIds) : undefined;
}

/**
 * Zero-allocation short-circuit matcher shared by `episodeMatchesSmartRules`,
 * `evaluatePlaylist`, `countPlaylistMatches`, and `evaluatePlaylistSummary`.
 * Evaluates cheap scalar rules before `isBacklogEpisode` in both `'all'` and `'any'` modes.
 */
function matchesSmartRulesInternal(
  episode: Episode,
  rules: SmartPlaylistRules,
  nowMs: number,
  backlog?: BacklogIndex,
  scopeSet?: ReadonlySet<string>
): boolean {
  if (!inPodcastScope(episode, rules, scopeSet)) return false;

  if (rules.matchMode === 'all') {
    if (rules.downloadStatus !== 'any' && !matchesDownloadStatus(episode, rules.downloadStatus)) {
      return false;
    }
    if (rules.mediaType !== 'any' && episode.mediaType !== rules.mediaType) {
      return false;
    }
    if (
      rules.starred !== 'any' &&
      (rules.starred === 'starred' ? !episode.isStarred : episode.isStarred)
    ) {
      return false;
    }
    if (rules.age !== 'any' && !matchesAge(episode, rules.age, nowMs)) {
      return false;
    }
    if (rules.duration !== 'any' && !matchesDuration(episode, rules.duration)) {
      return false;
    }
    if (rules.playStatus !== 'any') {
      if (!matchesPlayStatus(episode, rules.playStatus)) return false;
      if (backlog !== undefined && isBacklogEpisode(episode, backlog)) return false;
    }
    return true;
  }

  // `matchMode === 'any'`: at least one active check must pass (or zero active checks -> true).
  let hasCheck = false;
  if (rules.downloadStatus !== 'any') {
    hasCheck = true;
    if (matchesDownloadStatus(episode, rules.downloadStatus)) return true;
  }
  if (rules.mediaType !== 'any') {
    hasCheck = true;
    if (episode.mediaType === rules.mediaType) return true;
  }
  if (rules.starred !== 'any') {
    hasCheck = true;
    if (rules.starred === 'starred' ? episode.isStarred : !episode.isStarred) return true;
  }
  if (rules.age !== 'any') {
    hasCheck = true;
    if (matchesAge(episode, rules.age, nowMs)) return true;
  }
  if (rules.duration !== 'any') {
    hasCheck = true;
    if (matchesDuration(episode, rules.duration)) return true;
  }
  if (rules.playStatus !== 'any') {
    hasCheck = true;
    if (
      matchesPlayStatus(episode, rules.playStatus) &&
      !(backlog !== undefined && isBacklogEpisode(episode, backlog))
    ) {
      return true;
    }
  }
  return !hasCheck;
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
  return matchesSmartRulesInternal(episode, rules, nowMs, backlog);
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

  if (rules.matchMode === 'all') {
    if (rules.downloadStatus !== 'any' && !matchesDownloadStatus(episode, rules.downloadStatus)) {
      return false;
    }
    if (rules.mediaType !== 'any' && episode.mediaType !== rules.mediaType) {
      return false;
    }
    if (
      rules.starred !== 'any' &&
      (rules.starred === 'starred' ? !episode.isStarred : episode.isStarred)
    ) {
      return false;
    }
    if (rules.age !== 'any' && !matchesAge(episode, rules.age, nowMs)) {
      return false;
    }
    if (rules.duration !== 'any' && !matchesDuration(episode, rules.duration)) {
      return false;
    }
    return true;
  }

  // `matchMode === 'any'`: playStatus counts as a passing check when active.
  if (rules.playStatus !== 'any') return true;
  let hasCheck = false;
  if (rules.downloadStatus !== 'any') {
    hasCheck = true;
    if (matchesDownloadStatus(episode, rules.downloadStatus)) return true;
  }
  if (rules.mediaType !== 'any') {
    hasCheck = true;
    if (episode.mediaType === rules.mediaType) return true;
  }
  if (rules.starred !== 'any') {
    hasCheck = true;
    if (rules.starred === 'starred' ? episode.isStarred : !episode.isStarred) return true;
  }
  if (rules.age !== 'any') {
    hasCheck = true;
    if (matchesAge(episode, rules.age, nowMs)) return true;
  }
  if (rules.duration !== 'any') {
    hasCheck = true;
    if (matchesDuration(episode, rules.duration)) return true;
  }
  return !hasCheck;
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

/** Precomputes integer priority ranks once over the show map (<= 300 shows) instead of per comparison. */
function buildPriorityRankComparator(podcastsById: Record<string, Podcast>): EpisodeComparator {
  const defaultRank = priorityRank(undefined);
  const rankByPodcastId = new Map<string, number>();
  const ids = Object.keys(podcastsById);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    rankByPodcastId.set(id, priorityRank(podcastsById[id]));
  }
  return (a, b) =>
    (rankByPodcastId.get(a.podcastId) ?? defaultRank) -
    (rankByPodcastId.get(b.podcastId) ?? defaultRank);
}

/**
 * Pre-ranks unique show titles once via `localeCompare` (assigning equal integer ranks when
 * `prev.localeCompare(curr) === 0`) so sorting tens of thousands of episodes uses integer
 * subtraction while staying 100% collation-identical to `title(a).localeCompare(title(b))`.
 */
function buildPodcastTitleRankComparator(podcastsById: Record<string, Podcast>): EpisodeComparator {
  const ids = Object.keys(podcastsById);
  const uniqueTitles = new Set<string>(['']);
  for (let i = 0; i < ids.length; i++) {
    uniqueTitles.add(podcastsById[ids[i]]?.title ?? '');
  }
  const sortedTitles = Array.from(uniqueTitles).sort((a, b) => a.localeCompare(b));
  const rankByTitle = new Map<string, number>();
  let rank = 0;
  for (let i = 0; i < sortedTitles.length; i++) {
    if (i > 0 && sortedTitles[i - 1].localeCompare(sortedTitles[i]) !== 0) {
      rank++;
    }
    rankByTitle.set(sortedTitles[i], rank);
  }
  const emptyTitleRank = rankByTitle.get('') ?? 0;
  const rankByPodcastId = new Map<string, number>();
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const t = podcastsById[id]?.title ?? '';
    rankByPodcastId.set(id, rankByTitle.get(t) ?? emptyTitleRank);
  }
  return (a, b) =>
    (rankByPodcastId.get(a.podcastId) ?? emptyTitleRank) -
      (rankByPodcastId.get(b.podcastId) ?? emptyTitleRank) || newestFirst(a, b);
}

/** The comparator for a sort order; `null` keeps the list as it is (manual order). */
function playlistComparator(
  sortOrder: PlaylistSortOrder,
  podcastsById: Record<string, Podcast>
): EpisodeComparator | null {
  switch (sortOrder) {
    case 'newest_first':
      return newestFirst;
    case 'oldest_first':
      return oldestFirst;
    case 'priority_then_newest': {
      const rankDiff = buildPriorityRankComparator(podcastsById);
      return (a, b) => rankDiff(a, b) || newestFirst(a, b);
    }
    case 'priority_then_oldest': {
      const rankDiff = buildPriorityRankComparator(podcastsById);
      return (a, b) => rankDiff(a, b) || oldestFirst(a, b);
    }
    case 'shortest_first':
      return shortestFirst;
    case 'longest_first':
      return longestFirst;
    case 'podcast_title':
      return buildPodcastTitleRankComparator(podcastsById);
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
  if (episodes.length <= 1) return [...episodes];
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
      const ep = byId.get(manualIds[i]);
      if (ep && !podcastsById[ep.podcastId]?.notSubscribed) count++;
    }
    return count;
  }

  const rules = params.rules ?? DEFAULT_SMART_RULES;
  const nowMs = params.nowMs ?? Date.now();
  let maxEpisodes = 0;
  if (rules.maxEpisodes && rules.maxEpisodes > 0) {
    // Match `Array.prototype.slice(0, rules.maxEpisodes)` numeric coercion and integer truncation
    // (e.g. "1" -> 1, "1.5" -> 1, 0.5 -> 0).
    const numericLimit = Number(rules.maxEpisodes);
    const truncated = Number.isFinite(numericLimit)
      ? Math.trunc(numericLimit)
      : Number.POSITIVE_INFINITY;
    if (truncated <= 0) return 0;
    maxEpisodes = truncated;
  }
  const backlog =
    rules.playStatus === 'any' ? undefined : getBacklogIndex(podcastsById, episodes);
  const scopeSet = buildScopeSet(rules);

  let count = 0;
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    if (
      !podcastsById[ep.podcastId]?.notSubscribed &&
      !ep.isArchived &&
      matchesSmartRulesInternal(ep, rules, nowMs, backlog, scopeSet)
    ) {
      count++;
      if (maxEpisodes > 0 && count >= maxEpisodes) {
        return maxEpisodes;
      }
    }
  }
  return count;
}

export interface PlaylistSummary {
  count: number;
  totalRemainingMs: number;
}

function episodeRemainingMs(ep: Episode): number {
  if (ep.durationMs <= 0) return 0;
  return Math.max(0, ep.durationMs - (ep.isPlayed ? 0 : ep.positionMs));
}

/**
 * Computes `{ count, totalRemainingMs }` for a playlist row, skipping the sort pass whenever
 * ordering cannot change the included episodes (manual playlists or smart playlists without
 * `maxEpisodes`). When `maxEpisodes` is active, evaluates and slices identically to `evaluatePlaylist`.
 */
export function evaluatePlaylistSummary(
  playlist: Playlist,
  allEpisodes: Episode[],
  podcastsById: Record<string, Podcast>,
  nowMs = Date.now()
): PlaylistSummary {
  if (!playlist.isSmart) {
    const manualIds = playlist.manualEpisodeIds;
    if (manualIds.length === 0) return { count: 0, totalRemainingMs: 0 };
    const byId = getEpisodesByIdMap(allEpisodes);
    let count = 0;
    let totalRemainingMs = 0;
    for (let i = 0; i < manualIds.length; i++) {
      const ep = byId.get(manualIds[i]);
      if (ep && !podcastsById[ep.podcastId]?.notSubscribed) {
        count++;
        totalRemainingMs += episodeRemainingMs(ep);
      }
    }
    return { count, totalRemainingMs };
  }

  const rules = playlist.rules ?? DEFAULT_SMART_RULES;
  if (rules.maxEpisodes && rules.maxEpisodes > 0) {
    const matched = evaluatePlaylist(playlist, allEpisodes, podcastsById, nowMs);
    let totalRemainingMs = 0;
    for (let i = 0; i < matched.length; i++) {
      totalRemainingMs += episodeRemainingMs(matched[i]);
    }
    return { count: matched.length, totalRemainingMs };
  }

  const backlog =
    rules.playStatus === 'any' ? undefined : getBacklogIndex(podcastsById, allEpisodes);
  const scopeSet = buildScopeSet(rules);
  let count = 0;
  let totalRemainingMs = 0;
  for (let i = 0; i < allEpisodes.length; i++) {
    const ep = allEpisodes[i];
    if (
      !podcastsById[ep.podcastId]?.notSubscribed &&
      !ep.isArchived &&
      matchesSmartRulesInternal(ep, rules, nowMs, backlog, scopeSet)
    ) {
      count++;
      totalRemainingMs += episodeRemainingMs(ep);
    }
  }
  return { count, totalRemainingMs };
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
    if (playlist.manualEpisodeIds.length === 0) return [];
    const byId = getEpisodesByIdMap(allEpisodes);
    const manualList: Episode[] = [];
    for (let i = 0; i < playlist.manualEpisodeIds.length; i++) {
      const ep = byId.get(playlist.manualEpisodeIds[i]);
      if (ep && !podcastsById[ep.podcastId]?.notSubscribed) manualList.push(ep);
    }
    if (playlist.sortOrder === 'manual') return manualList;
    return sortEpisodesForPlaylist(manualList, playlist.sortOrder, podcastsById);
  }

  const rules = playlist.rules ?? DEFAULT_SMART_RULES;
  const backlog =
    rules.playStatus === 'any' ? undefined : getBacklogIndex(podcastsById, allEpisodes);
  const scopeSet = buildScopeSet(rules);
  const matched: Episode[] = [];
  for (let i = 0; i < allEpisodes.length; i++) {
    const ep = allEpisodes[i];
    if (
      !podcastsById[ep.podcastId]?.notSubscribed &&
      !ep.isArchived &&
      matchesSmartRulesInternal(ep, rules, nowMs, backlog, scopeSet)
    ) {
      matched.push(ep);
    }
  }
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

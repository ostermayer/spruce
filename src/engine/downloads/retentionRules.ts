/**
 * Pure Downcast + AntennaPod Auto-Download & Episode Retention Rule Evaluator.
 * - Resolves per-podcast overrides against GlobalSettings
 * - Evaluates Smart Playlist `autoDownloadMatching` rules
 * - Protects manually downloaded unplayed episodes, starred episodes, imported media,
 *   and the currently playing episode from automatic retention deletion!
 */

import { syncsAsSubscription } from '../library/hiddenShows';
import {
  AUDIO_MAX_SPEED,
  AUDIO_MIN_SPEED,
  AutoDeletePlayedMode,
  AutoDownloadMode,
  Episode,
  EpisodesToKeepMode,
  GlobalSettings,
  MediaType,
  normalizeNullableBoolean,
  Playlist,
  Podcast,
  SmartSkipMode,
  VIDEO_MAX_SPEED,
} from '../../models/types';
import { evaluatePlaylist } from '../playlists/smartPlaylistEngine';
import { buildBacklogIndex, isBacklogEpisode } from '../library/backlog';

export interface EffectivePodcastPlaybackRules {
  playbackSpeed: number;
  voiceBoost: boolean;
  smartSpeed: boolean;
  smartSkipMode: SmartSkipMode;
  smartSkip: boolean;
  skipIntroSeconds: number;
  skipOutroSeconds: number;
  skipBackwardSeconds: number;
  skipForwardSeconds: number;
}

export interface EffectivePodcastDownloadRules {
  autoDownload: Exclude<AutoDownloadMode, 'global'>;
  episodesToKeep: Exclude<EpisodesToKeepMode, 'global'>;
  autoDeletePlayed: Exclude<AutoDeletePlayedMode, 'global'>;
}

export function clampSpeedForMediaType(rate: number, mediaType: MediaType = 'audio'): number {
  const max = mediaType === 'video' ? VIDEO_MAX_SPEED : AUDIO_MAX_SPEED;
  return Math.round(Math.min(max, Math.max(AUDIO_MIN_SPEED, rate)) * 20) / 20;
}

export function normalizeSmartSkipMode(
  mode: SmartSkipMode | null | undefined,
  legacyBool: boolean | null | undefined
): SmartSkipMode | null {
  if (mode === 'auto' || mode === 'manual' || mode === 'off') {
    return mode;
  }
  if (typeof legacyBool === 'boolean') {
    return legacyBool ? 'auto' : 'off';
  }
  return null;
}

export function resolveEffectivePlaybackRules(
  podcast: Podcast | undefined,
  globalSettings: Pick<
    GlobalSettings,
    | 'defaultPlaybackSpeed'
    | 'voiceBoost'
    | 'smartSkipMode'
    | 'smartSkip'
    | 'defaultSkipIntroSeconds'
    | 'defaultSkipOutroSeconds'
    | 'skipBackwardSeconds'
    | 'skipForwardSeconds'
  > & { smartSpeed?: boolean },
  mediaType: MediaType = 'audio'
): EffectivePodcastPlaybackRules {
  const s = podcast?.settings;
  const rawSpeed = s?.playbackSpeed ?? globalSettings.defaultPlaybackSpeed;
  const podSmartSkip = normalizeSmartSkipMode(s?.smartSkipMode, s?.smartSkip);
  const globalSmartSkip =
    normalizeSmartSkipMode(globalSettings.smartSkipMode, globalSettings.smartSkip) ?? 'auto';
  const smartSkipMode: SmartSkipMode = podSmartSkip ?? globalSmartSkip;
  return {
    playbackSpeed: clampSpeedForMediaType(rawSpeed, mediaType),
    voiceBoost: normalizeNullableBoolean(s?.voiceBoost) ?? globalSettings.voiceBoost,
    smartSpeed: normalizeNullableBoolean(s?.smartSpeed) ?? globalSettings.smartSpeed ?? true,
    smartSkipMode,
    smartSkip: smartSkipMode !== 'off',
    skipIntroSeconds: s?.skipIntroSeconds ?? globalSettings.defaultSkipIntroSeconds,
    skipOutroSeconds: s?.skipOutroSeconds ?? globalSettings.defaultSkipOutroSeconds,
    skipBackwardSeconds: s?.skipBackwardSeconds ?? globalSettings.skipBackwardSeconds,
    skipForwardSeconds: s?.skipForwardSeconds ?? globalSettings.skipForwardSeconds,
  };
}

export function resolveEffectiveDownloadRules(
  podcast: Podcast,
  globalSettings: GlobalSettings
): EffectivePodcastDownloadRules {
  const s = podcast.settings;
  return {
    autoDownload:
      s.autoDownload === 'global' ? globalSettings.autoDownloadDefault : s.autoDownload,
    episodesToKeep:
      s.episodesToKeep === 'global'
        ? globalSettings.episodesToKeepDefault
        : s.episodesToKeep,
    autoDeletePlayed:
      s.autoDeletePlayed === 'global'
        ? globalSettings.autoDeletePlayedDefault
        : s.autoDeletePlayed,
  };
}

export function selectEpisodesForAutoDownload(
  podcast: Podcast,
  podcastEpisodes: Episode[],
  globalSettings: GlobalSettings,
  newEpisodeIds?: Set<string>,
  options?: { isInitialSubscribe?: boolean }
): string[] {
  if (!syncsAsSubscription(podcast)) return [];
  const rules = resolveEffectiveDownloadRules(podcast, globalSettings);
  if (rules.autoDownload === 'off') return [];

  // Episodes older than the subscription do not count as unplayed ("Newest only").
  const backlog = buildBacklogIndex([podcast], podcastEpisodes);
  const eligible = [...podcastEpisodes]
    .filter(
      (ep) =>
        !ep.isPlayed &&
        ep.downloadStatus === 'not_downloaded' &&
        !ep.isArchived &&
        !isBacklogEpisode(ep, backlog) &&
        (!newEpisodeIds || newEpisodeIds.size === 0 || newEpisodeIds.has(ep.id))
    )
    .sort((a, b) => (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt));

  let countLimit: number;
  switch (rules.autoDownload) {
    case 'latest_1':
      countLimit = 1;
      break;
    case 'latest_3':
      countLimit = 3;
      break;
    case 'latest_5':
      countLimit = 5;
      break;
    case 'all_new':
      // Never dump a 500-episode back catalog on initial subscribe — grab latest 1, then all future new releases!
      countLimit = options?.isInitialSubscribe ? 1 : eligible.length;
      break;
    default:
      return [];
  }

  if (rules.episodesToKeep !== 'all' && rules.episodesToKeep !== 'all_unplayed') {
    const keepCount = parseInt(rules.episodesToKeep, 10);
    if (Number.isFinite(keepCount) && keepCount > 0) {
      countLimit = Math.min(countLimit, keepCount);
    }
  }

  return eligible.slice(0, countLimit).map((e) => e.id);
}

/**
 * The first downloads of a new subscription pick as a fresh subscribe now would. An anchored
 * (gPodder) or restored line still decides what counts as unplayed in the library, but it never
 * widens this set (ADR-040). Turning on auto-download later keeps the show's own line.
 */
export function selectInitialSubscribeDownloads(
  podcast: Podcast,
  podcastEpisodes: Episode[],
  globalSettings: GlobalSettings,
  nowMs = Date.now()
): string[] {
  const asFreshSubscribe = { ...podcast, subscribedAt: Math.max(podcast.subscribedAt, nowMs) };
  return selectEpisodesForAutoDownload(asFreshSubscribe, podcastEpisodes, globalSettings, undefined, {
    isInitialSubscribe: true,
  });
}

/**
 * Evaluates Smart Playlists that have `autoDownloadMatching: true` enabled
 * and returns un-downloaded episode IDs that should be queued.
 */
export function selectSmartPlaylistAutoDownloadIds(
  playlists: Playlist[],
  allEpisodes: Episode[],
  podcastsById: Record<string, Podcast>,
  nowMs = Date.now()
): string[] {
  let hasAutoDownloadPlaylist = false;
  for (let i = 0; i < playlists.length; i++) {
    const pl = playlists[i];
    if (pl.isSmart && pl.rules?.autoDownloadMatching) {
      hasAutoDownloadPlaylist = true;
      break;
    }
  }
  if (!hasAutoDownloadPlaylist) return [];

  const selected = new Set<string>();
  // Apply the same order and limit as the playlist screen before choosing downloads.
  for (const pl of playlists) {
    if (!pl.isSmart || !pl.rules?.autoDownloadMatching) continue;
    const matched = evaluatePlaylist(pl, allEpisodes, podcastsById, nowMs);
    for (const ep of matched) {
      const pod = podcastsById[ep.podcastId];
      if (!pod || !syncsAsSubscription(pod)) continue;
      if (!ep.isPlayed && ep.downloadStatus === 'not_downloaded') {
        selected.add(ep.id);
      }
    }
  }
  return Array.from(selected);
}

/**
 * Computes downloaded episode IDs eligible for automatic local file deletion.
 * Protections:
 *  - Never deletes imported local media
 *  - Never deletes starred episodes
 *  - Never deletes the currently playing episode
 *  - Never auto-deletes delayed-window played episodes whose `playedAt` is unknown
 *  - `episodesToKeep` only auto-purges automatically-downloaded unplayed cache items
 *    (so manually downloaded back-catalog episodes are not silently wiped!)
 *  - `episodesToKeep` never deletes an unplayed episode the listener has started
 */
export function selectEpisodesForRetentionCleanup(
  podcast: Podcast,
  podcastEpisodes: Episode[],
  globalSettings: GlobalSettings,
  currentlyPlayingEpisodeId: string | null,
  nowMs = Date.now()
): string[] {
  if (podcast.isImportedMedia) return [];
  const rules = resolveEffectiveDownloadRules(podcast, globalSettings);
  const toDelete = new Set<string>();

  const downloaded = podcastEpisodes.filter(
    (ep) =>
      ep.downloadStatus === 'downloaded' &&
      !ep.isStarred &&
      ep.id !== currentlyPlayingEpisodeId
  );

  // 1. Auto-delete played episodes after configured window
  const hourMs = 3600000;
  for (const ep of downloaded) {
    if (!ep.isPlayed) continue;
    if (rules.autoDeletePlayed === 'never') continue;

    if (rules.autoDeletePlayed === 'immediately') {
      toDelete.add(ep.id);
      continue;
    }

    // Do not treat missing playedAt as epoch 0
    if (!ep.playedAt || ep.playedAt <= 0) continue;
    const elapsed = nowMs - ep.playedAt;
    if (
      (rules.autoDeletePlayed === 'after_24h' && elapsed >= 24 * hourMs) ||
      (rules.autoDeletePlayed === 'after_7d' && elapsed >= 7 * 24 * hourMs) ||
      (rules.autoDeletePlayed === 'after_30d' && elapsed >= 30 * 24 * hourMs)
    ) {
      toDelete.add(ep.id);
    }
  }

  // 2. Max episodes to keep per podcast (applies to auto-downloaded cache items & played items)
  if (rules.episodesToKeep === 'all_unplayed') {
    // Keep every unplayed downloaded episode without count trimming.
    // Played episodes strictly honor autoDeletePlayed windows above (including 'never').
  } else if (rules.episodesToKeep !== 'all') {
    const keepCount = parseInt(rules.episodesToKeep, 10);
    if (Number.isFinite(keepCount) && keepCount > 0) {
      const remaining = downloaded
        .filter((ep) => !toDelete.has(ep.id))
        .sort((a, b) => (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt));

      for (let i = keepCount; i < remaining.length; i++) {
        const candidate = remaining[i];
        // Protect user-initiated manual downloads of unplayed back-catalog episodes
        if (candidate.downloadedAutomatically === false && !candidate.isPlayed) {
          continue;
        }
        // Protect a started episode: deleting it would strand the listener mid-episode
        if (!candidate.isPlayed && candidate.positionMs > 0) {
          continue;
        }
        toDelete.add(candidate.id);
      }
    }
  }

  return Array.from(toDelete);
}

/**
 * Dry run of retention cleanup across the library: the exact episode IDs that cleanup would
 * delete for these settings. The store's cleanup uses the same per-podcast rule with the
 * current episode shielded, so a settings screen can say "Delete N downloads now?" first.
 */
export function planLibraryRetentionCleanup(params: {
  podcasts: Podcast[];
  episodes: Episode[];
  settings: GlobalSettings;
  currentlyPlayingEpisodeId: string | null;
  nowMs?: number;
}): string[] {
  const eligiblePodcasts = params.podcasts.filter((p) => !p.isImportedMedia);
  if (eligiblePodcasts.length === 0) return [];

  // Single-podcast fast path: avoid building a library-wide Map over all 300 shows.
  if (eligiblePodcasts.length === 1) {
    const podcast = eligiblePodcasts[0];
    const targetId = podcast.id;
    const downloadedForShow: Episode[] = [];
    for (let i = 0; i < params.episodes.length; i++) {
      const ep = params.episodes[i];
      if (ep.podcastId === targetId && ep.downloadStatus === 'downloaded') {
        downloadedForShow.push(ep);
      }
    }
    return selectEpisodesForRetentionCleanup(
      podcast,
      downloadedForShow,
      params.settings,
      params.currentlyPlayingEpisodeId,
      params.nowMs
    );
  }

  const eligibleIds = new Set<string>();
  for (let i = 0; i < eligiblePodcasts.length; i++) {
    eligibleIds.add(eligiblePodcasts[i].id);
  }

  const byPodcast = new Map<string, Episode[]>();
  for (let i = 0; i < params.episodes.length; i++) {
    const ep = params.episodes[i];
    if (ep.downloadStatus !== 'downloaded' || !eligibleIds.has(ep.podcastId)) continue;
    const list = byPodcast.get(ep.podcastId);
    if (list) list.push(ep);
    else byPodcast.set(ep.podcastId, [ep]);
  }
  const ids: string[] = [];
  for (let i = 0; i < eligiblePodcasts.length; i++) {
    const podcast = eligiblePodcasts[i];
    const showDownloaded = byPodcast.get(podcast.id);
    if (!showDownloaded || showDownloaded.length === 0) continue;
    ids.push(
      ...selectEpisodesForRetentionCleanup(
        podcast,
        showDownloaded,
        params.settings,
        params.currentlyPlayingEpisodeId,
        params.nowMs
      )
    );
  }
  return ids;
}

/** What a cleanup keeps: one episode, several, none (`null`), or the default (`undefined`). */
export type RetentionShield = string | null | readonly string[] | undefined;

/** The episode ids a cleanup must keep; `undefined` means the caller's playback default. */
export function retentionShieldIds(
  shield: RetentionShield,
  playbackDefault: readonly (string | null | undefined)[]
): string[] {
  if (shield === null) return [];
  const ids: readonly (string | null | undefined)[] =
    typeof shield === 'string' ? [shield] : (shield ?? playbackDefault);
  return Array.from(new Set(ids.filter((id): id is string => Boolean(id))));
}

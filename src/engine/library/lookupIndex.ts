/**
 * WeakMap-backed O(1) lookup indexes keyed by immutable Zustand `episodes` / `podcasts` arrays.
 * Shared across `usePineStore`, `carplayModel`, `notesService`, `daiAlignStore`, and UI screens
 * so every caller reuses the exact same `Map`/`Record`/`Set` per store snapshot.
 *
 * ZERO React / React Native imports so this compiles and tests cleanly under `node --test`.
 */

import { Episode, Podcast } from '../../models/types';

const episodeIndexCache = new WeakMap<readonly Episode[], Map<string, Episode>>();
const podcastIndexCache = new WeakMap<readonly Podcast[], Map<string, Podcast>>();
const podcastsRecordCache = new WeakMap<readonly Podcast[], Record<string, Podcast>>();
const videoPodcastIdsCache = new WeakMap<readonly Episode[], Set<string>>();

/**
 * WeakMap-memoized `Record<string, Podcast>` keyed by the immutable `podcasts` array reference.
 * Keeping the object reference stable per `podcasts` array guarantees `getBacklogIndex` WeakMap
 * hits across `evaluatePlaylist`, `carplayModel`, and store actions.
 */
export function buildPodcastsMap(podcasts: readonly Podcast[]): Record<string, Podcast> {
  const cached = podcastsRecordCache.get(podcasts);
  if (cached) return cached;
  const map: Record<string, Podcast> = {};
  for (let i = 0; i < podcasts.length; i++) {
    const p = podcasts[i];
    map[p.id] = p;
  }
  podcastsRecordCache.set(podcasts, map);
  return map;
}

/** O(1) WeakMap-cached `Map<episodeId, Episode>` keyed by the `episodes` array reference. */
export function getEpisodesByIdMap(episodes: readonly Episode[]): ReadonlyMap<string, Episode> {
  let index = episodeIndexCache.get(episodes);
  if (!index) {
    index = new Map<string, Episode>();
    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i];
      index.set(ep.id, ep);
    }
    episodeIndexCache.set(episodes, index);
  }
  return index;
}

/**
 * O(1) WeakMap-backed lookup for Episode by id, keyed by the immutable Zustand array reference.
 */
export function findEpisodeById(
  episodes: readonly Episode[],
  id: string | null | undefined
): Episode | undefined {
  if (!id) return undefined;
  return getEpisodesByIdMap(episodes).get(id);
}

/** O(1) WeakMap-cached `Map<podcastId, Podcast>` keyed by the `podcasts` array reference. */
export function getPodcastsByIdMap(podcasts: readonly Podcast[]): ReadonlyMap<string, Podcast> {
  let index = podcastIndexCache.get(podcasts);
  if (!index) {
    index = new Map<string, Podcast>();
    for (let i = 0; i < podcasts.length; i++) {
      const pod = podcasts[i];
      index.set(pod.id, pod);
    }
    podcastIndexCache.set(podcasts, index);
  }
  return index;
}

/**
 * O(1) WeakMap-backed lookup for Podcast by id, keyed by the immutable Zustand array reference.
 */
export function findPodcastById(
  podcasts: readonly Podcast[],
  id: string | null | undefined
): Podcast | undefined {
  if (!id) return undefined;
  return getPodcastsByIdMap(podcasts).get(id);
}

/**
 * WeakMap-cached set of podcast IDs that have at least one `mediaType === 'video'` episode.
 * Eliminates repeated 40k-episode `.some(...)` selector scans in `PodcastSettingsScreen`.
 */
export function getVideoPodcastIds(episodes: readonly Episode[]): ReadonlySet<string> {
  let ids = videoPodcastIdsCache.get(episodes);
  if (!ids) {
    ids = new Set<string>();
    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i];
      if (ep.mediaType === 'video') {
        ids.add(ep.podcastId);
      }
    }
    videoPodcastIdsCache.set(episodes, ids);
  }
  return ids;
}

/** O(1) WeakMap-cached check for whether `podcastId` has any video episodes. */
export function podcastHasVideoEpisodes(
  episodes: readonly Episode[],
  podcastId: string | null | undefined
): boolean {
  if (!podcastId) return false;
  return getVideoPodcastIds(episodes).has(podcastId);
}

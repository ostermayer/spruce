/**
 * Watch Video's decisions, apart from the player: what a tap does (`planWatchVideo`), the
 * server lookup behind the device cache (`createVideoLookup`), and which chapter offsets a
 * launch uses (`chapterOffsetsFor`). Storage and network come in as `VideoLookupDeps`.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import {
  CachedVideoAlignmentEntry,
  isCacheableAlignment,
  isFreshAlignEntry,
  pruneVideoAlignCache,
  VideoAlignCacheMap,
  VideoAlignmentResult,
  VideoAlignRequest,
  videoAlignCacheKey,
} from './videoAlignClient';
import {
  EpisodeVideoSource,
  EpisodeVideoSourceInput,
  findEpisodeVideoSources,
  pickPrimaryFromSources,
  showNotesVideosSharedInFeed,
  youtubeVideoSource,
} from './videoSources';
import {
  matchLocalChaptersToYoutube,
  RssChapterLike,
  VideoChapterOffset,
  YoutubeChapterLike,
} from './videoTimeMap';

const MIN_SERVER_OFFSETS = 2;
const MIN_YOUTUBE_CHAPTERS_FOR_LOCAL_MATCH = 3;
const MIN_RSS_CHAPTERS_FOR_LOCAL_MATCH = 2;

/** What a Watch Video tap does; `none` hides the menu item: no video is known. */
export type WatchVideoPlan =
  | { kind: 'none' }
  /** Switch to the feed's own video stream inside Spruce. */
  | { kind: 'rss_video' }
  /** Open a local YouTube link, aligned through the server when the episode may ask. */
  | { kind: 'youtube'; source: EpisodeVideoSource }
  /**
   * Open a link as it is: a Spotify link that outranks any YouTube link, or the feed's own link
   * while Spruce plays the episode's video.
   */
  | { kind: 'open'; source: EpisodeVideoSource }
  /**
   * No local YouTube link but a known video (`fallback`: a Spotify link, or the video the server
   * named before): ask the server for the episode's aligned video, else open `fallback`. A video
   * in `excludedVideoIds` (one the feed's notes share) is never opened.
   */
  | { kind: 'discover'; fallback: EpisodeVideoSource; excludedVideoIds?: readonly string[] };

export function planWatchVideo(input: {
  sources: readonly EpisodeVideoSource[];
  primary: EpisodeVideoSource | null;
  canAskServer: boolean;
  /** Spruce plays the episode's video now: only a link the feed names is worth opening. */
  playingVideo?: boolean;
  /** The video the server named for the episode (a fresh device answer), if any. */
  serverVideo?: EpisodeVideoSource | null;
  excludedVideoIds?: readonly string[];
}): WatchVideoPlan {
  const { sources, primary, canAskServer, playingVideo = false, serverVideo = null, excludedVideoIds = [] } = input;
  if (primary?.kind === 'rss_video') return { kind: 'rss_video' };
  // While the video plays, no lookup at all (the round 2 rule): its offsets map the audio's
  // timeline, and the feed's video need not share it, so the link opens at the playhead.
  if (primary?.kind === 'youtube' && !playingVideo) return { kind: 'youtube', source: primary };
  // The server reads the same feed item, so with a YouTube link here (below the primary
  // Spotify link) it would only find that link again: open the primary as it is.
  const hasLocalYoutube = sources.some((source) => source.kind === 'youtube');
  const known = primary ?? serverVideo;
  if (!hasLocalYoutube && canAskServer && !playingVideo && known) {
    return { kind: 'discover', fallback: known, ...(excludedVideoIds.length > 0 ? { excludedVideoIds } : {}) };
  }
  return primary ? { kind: 'open', source: primary } : { kind: 'none' };
}

/**
 * The plan for the player's episode, as its menu offers it: the episode's sources (without a
 * show-notes video the feed's other episodes name too), the link a tap opens (not the feed's
 * video while that plays), the server's video when it named one, and no lookup while the video
 * plays.
 */
export function planEpisodeWatchVideo(input: {
  episode: EpisodeVideoSourceInput | undefined;
  /** The feed's other stored episodes. */
  siblings?: readonly EpisodeVideoSourceInput[];
  isVideo: boolean;
  canAskServer: boolean;
  serverVideoId?: string | null;
}): WatchVideoPlan {
  const shared = input.episode ? showNotesVideosSharedInFeed(input.episode, input.siblings ?? []) : new Set<string>();
  const sources = input.episode ? findEpisodeVideoSources(input.episode, { sharedNotesVideoIds: shared }) : [];
  const serverVideoId = input.serverVideoId && !shared.has(input.serverVideoId) ? input.serverVideoId : null;
  return planWatchVideo({
    sources,
    primary: pickPrimaryFromSources(sources, input.isVideo),
    canAskServer: input.canAskServer,
    playingVideo: input.isVideo,
    serverVideo: serverVideoId ? youtubeVideoSource(serverVideoId) : null,
    excludedVideoIds: [...shared],
  });
}

/**
 * Whether the player asks the server, in the background, if a public episode (`request`) with
 * no known video has one: not while its video plays, and not while the device holds a fresh
 * answer. The answer lands in the device cache; the next plan shows the item for a named video
 * and stays hidden for a miss or a pending answer (never kept, so asked again the next time the
 * player shows the episode, never in a loop).
 */
export function shouldAskInBackground(
  input: { plan: WatchVideoPlan; request: VideoAlignRequest | null; playingVideo: boolean },
  lookup: Pick<VideoLookup, 'hasFreshMiss' | 'knownVideoId'>
): boolean {
  const { plan, request, playingVideo } = input;
  if (plan.kind !== 'none' || !request || playingVideo) return false;
  return !lookup.hasFreshMiss(request.episodeKey) && !lookup.knownVideoId(request.episodeKey);
}

/** The server's offsets, else the device's own match of RSS chapters to the video's chapters. */
export function chapterOffsetsFor(
  answer: { offsets: readonly VideoChapterOffset[]; youtubeChapters: readonly YoutubeChapterLike[] },
  episodeChapters: readonly RssChapterLike[]
): VideoChapterOffset[] {
  if (answer.offsets.length >= MIN_SERVER_OFFSETS) return [...answer.offsets];
  if (
    answer.youtubeChapters.length >= MIN_YOUTUBE_CHAPTERS_FOR_LOCAL_MATCH &&
    episodeChapters.length >= MIN_RSS_CHAPTERS_FOR_LOCAL_MATCH
  ) {
    return matchLocalChaptersToYoutube(episodeChapters, answer.youtubeChapters);
  }
  return [];
}

export interface VideoLookupDeps {
  loadCache: () => Promise<VideoAlignCacheMap>;
  saveCache: (cache: VideoAlignCacheMap) => Promise<void>;
  fetchAlignment: (request: VideoAlignRequest) => Promise<VideoAlignmentResult>;
  now: () => number;
}

export interface VideoLookupAnswer {
  videoId?: string;
  offsets: VideoChapterOffset[];
  youtubeChapters: YoutubeChapterLike[];
  /** The server is still working, or could not be reached: ask again on the next tap. */
  retryLater: boolean;
}

function answerFrom(result: CachedVideoAlignmentEntry | VideoAlignmentResult, retryLater: boolean): VideoLookupAnswer {
  return {
    ...(result.videoId ? { videoId: result.videoId } : {}),
    offsets: result.available ? result.offsets : [],
    youtubeChapters: result.youtubeChapters,
    retryLater,
  };
}

function entryFrom(result: VideoAlignmentResult, cachedAt: number): CachedVideoAlignmentEntry {
  return {
    available: result.available,
    ...(result.videoId ? { videoId: result.videoId } : {}),
    offsets: result.offsets,
    youtubeChapters: result.youtubeChapters,
    cachedAt,
  };
}

/**
 * The server lookup behind the device cache. An alignment is kept; a miss is kept for a day;
 * a pending or failed answer is never kept, so the next tap asks again.
 */
export function createVideoLookup(deps: VideoLookupDeps) {
  let cache: VideoAlignCacheMap | null = null;

  async function load(): Promise<VideoAlignCacheMap> {
    if (!cache) cache = await deps.loadCache().catch((): VideoAlignCacheMap => ({}));
    return cache;
  }

  function remember(key: string, result: VideoAlignmentResult, current: VideoAlignCacheMap): void {
    cache = pruneVideoAlignCache({ ...current, [key]: entryFrom(result, deps.now()) });
    deps.saveCache(cache).catch(() => {});
  }

  async function lookup(request: VideoAlignRequest): Promise<VideoLookupAnswer> {
    const current = await load();
    const key = videoAlignCacheKey(request.episodeKey, request.videoId);
    const hit = current[key];
    if (hit && isFreshAlignEntry(hit, deps.now())) return answerFrom(hit, false);
    const result = await deps.fetchAlignment(request);
    if (isCacheableAlignment(result)) remember(key, result, cache ?? current);
    return answerFrom(result, !isCacheableAlignment(result));
  }

  /** True while the device knows the server found no video for the episode (fresh miss). */
  function hasFreshMiss(episodeKey: string): boolean {
    const entry = cache?.[videoAlignCacheKey(episodeKey)];
    return Boolean(entry && !entry.videoId && isFreshAlignEntry(entry, deps.now()));
  }

  /** The video the server named for the episode, while the device's answer is fresh, else null. */
  function knownVideoId(episodeKey: string): string | null {
    const entry = cache?.[videoAlignCacheKey(episodeKey)];
    return entry?.videoId && isFreshAlignEntry(entry, deps.now()) ? entry.videoId : null;
  }

  return { load, lookup, hasFreshMiss, knownVideoId };
}

export type VideoLookup = ReturnType<typeof createVideoLookup>;

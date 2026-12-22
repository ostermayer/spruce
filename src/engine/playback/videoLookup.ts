/**
 * Watch Video's decisions, apart from the player: what a tap does (`planWatchVideo`), the
 * server lookup behind the device cache (`createVideoLookup`), and which chapter offsets a
 * launch uses (`chapterOffsetsFor`). Storage and network come in as `VideoLookupDeps`.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import {
  backgroundAlignRequest,
  CachedVideoAlignmentEntry,
  canRequestVideoAlignment,
  DISCOVERED_VIDEO_TTL_MS,
  FOUND_ALIGN_TTL_MS,
  isCacheableAlignment,
  isFreshAlignEntry,
  isShowMissCooldownActive,
  NEGATIVE_ALIGN_TTL_MS,
  pruneVideoAlignCache,
  pruneVideoShowMisses,
  VIDEO_SHOW_MISS_COOLDOWN_MS,
  VIDEO_SHOW_MISS_THRESHOLD,
  VideoAlignCacheMap,
  VideoAlignEligibilityInput,
  VideoAlignmentResult,
  VideoAlignRequest,
  videoAlignCacheKey,
  videoShowMissKey,
  VideoShowMissEntry,
  VideoShowMissMap,
} from './videoAlignClient';
import {
  EpisodeVideoSource,
  EpisodeVideoSourceInput,
  declaredVideoSources,
  extractVideoLinksFromShowNotes,
  findEpisodeVideoSources,
  pickPrimaryFromSources,
  showNotesVideosSharedInFeed,
  videoSourceKey,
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
/** A background question the server could not answer yet is asked again after this long. */
export const BACKGROUND_RETRY_MS = 10 * 60 * 1000;

/** What a Watch Video tap does; `none` hides the menu item: no video is known. */
export type WatchVideoPlan =
  | { kind: 'none' }
  /** Switch to the feed's own video stream inside Spruce. */
  | { kind: 'rss_video' }
  /**
   * Open a local YouTube link, aligned through the server when the episode may ask. `fromNotes`:
   * only the show notes name it (no declaration), so a server still working on the episode
   * (an unnamed pending answer) has not confirmed it yet.
   */
  | { kind: 'youtube'; source: EpisodeVideoSource; fromNotes?: boolean }
  /**
   * Open a link as it is: a Spotify link that outranks any YouTube link, or the feed's own link
   * while Spruce plays the episode's video.
   */
  | { kind: 'open'; source: EpisodeVideoSource }
  /**
   * No local YouTube link but a known video (`fallback`: a Spotify link, or the video the server
   * named before): ask the server for the episode's aligned video, else open `fallback`. A video
   * in `excludedVideoIds` (one the feed's notes share) is never opened. `fallbackFromServer`: only
   * the server named `fallback`, so its definite miss now opens nothing.
   */
  | {
      kind: 'discover';
      fallback: EpisodeVideoSource;
      excludedVideoIds?: readonly string[];
      fallbackFromServer?: boolean;
      /** The YouTube video the server named for the episode, when it named one. */
      serverVideoId?: string;
    };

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
    return {
      kind: 'discover',
      fallback: known,
      ...(excludedVideoIds.length > 0 ? { excludedVideoIds } : {}),
      ...(primary ? {} : { fallbackFromServer: true }),
      ...(serverVideo?.youtubeVideoId ? { serverVideoId: serverVideo.youtubeVideoId } : {}),
    };
  }
  return primary ? { kind: 'open', source: primary } : { kind: 'none' };
}

/**
 * The plan for the player's episode, as its menu offers it: the episode's sources (without a
 * show-notes video the feed's other episodes name too, or one the server refused as the show's),
 * the link a tap opens (not the feed's video while that plays), the server's video when it named
 * one, and no lookup while the video plays. A video only the server named is the server's call:
 * it already drops links the feed's notes share, but keeps an episode page's own player that
 * other episodes link back to (server review, Astra F7).
 */
export function planEpisodeWatchVideo(input: {
  episode: EpisodeVideoSourceInput | undefined;
  /** The feed's other stored episodes. */
  siblings?: readonly EpisodeVideoSourceInput[];
  isVideo: boolean;
  canAskServer: boolean;
  serverVideoId?: string | null;
  /** Videos the server refused for the episode as the show's (`VideoLookup.refusedVideoIds`). */
  refusedVideoIds?: readonly string[];
}): WatchVideoPlan {
  const { episode, siblings = [] } = input;
  const shared = episode ? showNotesVideosSharedInFeed(episode, siblings) : new Set<string>();
  const refused = new Set((input.refusedVideoIds ?? []).map((id) => `yt:${id}`));
  for (const key of refused) shared.add(key);
  // A video the server refused is no source, declared or not (review F17); the local sibling
  // count above leaves declarations alone.
  const sources = (episode ? findEpisodeVideoSources(episode, { sharedNotesSources: shared }) : []).filter(
    (source) => !refused.has(videoSourceKey(source))
  );
  const serverId = input.serverVideoId;
  const serverVideoId = serverId && !shared.has(`yt:${serverId}`) ? serverId : null;
  const plan = planWatchVideo({
    sources,
    primary: pickPrimaryFromSources(sources, input.isVideo),
    canAskServer: input.canAskServer,
    playingVideo: input.isVideo,
    serverVideo: serverVideoId ? youtubeVideoSource(serverVideoId) : null,
    excludedVideoIds: [...shared].filter((key) => key.startsWith('yt:')).map((key) => key.slice(3)),
  });
  if (plan.kind !== 'youtube' || !episode) return plan;
  const declared = new Set(declaredVideoSources(episode).map(videoSourceKey));
  return declared.has(videoSourceKey(plan.source)) ? plan : { ...plan, fromNotes: true };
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
  lookup: Pick<VideoLookup, 'hasFreshMiss' | 'knownVideoId' | 'askedRecently'> &
    Partial<Pick<VideoLookup, 'isAsking' | 'isShowBackgroundCooledDown'>>
): boolean {
  const { plan, request, playingVideo } = input;
  if (plan.kind !== 'none' || !request || playingVideo) return false;
  const key = request.episodeKey;
  // Rejoin an already in-flight lookup for this episode so the player receives its answer.
  if (lookup.isAsking?.(key)) return true;
  if (lookup.isShowBackgroundCooledDown?.(request.feedUrl)) return false;
  return !lookup.hasFreshMiss(key) && !lookup.knownVideoId(key) && !lookup.askedRecently(key);
}

export interface BackgroundVideoLookupSnapshot {
  episode:
    | (EpisodeVideoSourceInput &
        NonNullable<VideoAlignEligibilityInput['episode']> & { link?: string })
    | undefined;
  podcast: VideoAlignEligibilityInput['podcast'];
  isVideo: boolean;
  /** Lazy sibling lookup; invoked only when the episode's own notes link a video. */
  siblings?: () => readonly EpisodeVideoSourceInput[];
}

/**
 * Quiet background Watch Video check when the listener starts or resumes playback from in-app UI:
 * uses the exact same privacy, eligibility, refusal, cache, and retry rules as the player screen.
 * Awaits the single shared cache load and stops immediately if the disk read failed (no retry or
 * server ask). Re-verifies foreground and eligibility right before dispatching the request,
 * short-circuits before scanning sibling notes, and applies a per-episode play-time cooldown
 * without consuming the player's open-time retry. Returns true when a server request ran.
 */
export async function requestBackgroundVideoLookup(
  input: {
    readCurrent: () => BackgroundVideoLookupSnapshot | null;
    isForeground: () => boolean;
  },
  lookup: VideoLookup
): Promise<boolean> {
  const { readCurrent, isForeground } = input;
  const resolveLive = (
    expectedEpisodeKey?: string
  ): { snapshot: BackgroundVideoLookupSnapshot; request: VideoAlignRequest } | null => {
    if (!isForeground()) return null;
    const snapshot = readCurrent();
    if (!snapshot?.episode || snapshot.isVideo) return null;
    const eligibility = canRequestVideoAlignment({ episode: snapshot.episode, podcast: snapshot.podcast });
    if (!eligibility.allowed) return null;
    if (expectedEpisodeKey !== undefined && eligibility.episodeKey !== expectedEpisodeKey) return null;
    const request = backgroundAlignRequest(snapshot.episode, eligibility);
    return request ? { snapshot, request } : null;
  };

  const before = resolveLive();
  if (!before) return false;
  const beforeKey = before.request.episodeKey;
  // Fast exit when cache is loaded and the episode is already known, missed, in flight, or cooling down.
  if (
    lookup.isLoaded() &&
    (lookup.isAsking(beforeKey) ||
      lookup.isShowBackgroundCooledDown(before.request.feedUrl) ||
      lookup.hasFreshMiss(beforeKey) ||
      lookup.knownVideoId(beforeKey) !== null ||
      lookup.askedRecently(beforeKey) ||
      lookup.warmedRecently(beforeKey))
  ) {
    return false;
  }
  await lookup.load();
  // Stop quietly if the shared disk read failed: never start a second read or ask uncached (Astra F1, Neon F1).
  if (!lookup.isLoaded()) return false;
  const after = resolveLive(beforeKey);
  if (!after) return false;
  const { snapshot, request } = after;
  const key = request.episodeKey;
  if (
    lookup.isAsking(key) ||
    lookup.isShowBackgroundCooledDown(request.feedUrl) ||
    lookup.hasFreshMiss(key) ||
    lookup.knownVideoId(key) !== null ||
    lookup.askedRecently(key) ||
    lookup.warmedRecently(key)
  ) {
    return false;
  }
  // Only scan sibling show notes when this episode's own notes contain a video link (Astra F6, Neon F2).
  const hasNotesLinks =
    extractVideoLinksFromShowNotes(snapshot.episode!.descriptionHtml, snapshot.episode!.description).length > 0;
  const siblings = hasNotesLinks ? (snapshot.siblings?.() ?? []) : [];
  const plan = planEpisodeWatchVideo({
    episode: snapshot.episode,
    siblings,
    isVideo: snapshot.isVideo,
    canAskServer: true,
    serverVideoId: null,
    refusedVideoIds: lookup.refusedVideoIds(key),
  });
  if (!shouldAskInBackground({ plan, request, playingVideo: snapshot.isVideo }, lookup)) return false;
  let dispatched = false;
  await lookup.lookup(request, {
    reserveRetry: false,
    beforeFetch: () => {
      const ok = resolveLive(key) !== null;
      if (ok) dispatched = true;
      return ok;
    },
  });
  return dispatched;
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
  loadShowMisses?: () => Promise<VideoShowMissMap>;
  saveShowMisses?: (misses: VideoShowMissMap) => Promise<void>;
  fetchAlignment: (request: VideoAlignRequest) => Promise<VideoAlignmentResult>;
  now: () => number;
}

export interface VideoLookupAnswer {
  videoId?: string;
  offsets: VideoChapterOffset[];
  youtubeChapters: YoutubeChapterLike[];
  /** The server is still working, or could not be reached: ask again on the next tap. */
  retryLater: boolean;
  /** The server refused the proposed video: the feed's other items link it too. */
  shared?: boolean;
  /** The server answered that it is still working (not a failed request). */
  pending?: boolean;
}

function answerFrom(result: CachedVideoAlignmentEntry | VideoAlignmentResult, retryLater: boolean): VideoLookupAnswer {
  return {
    ...(result.videoId ? { videoId: result.videoId } : {}),
    offsets: result.available ? result.offsets : [],
    youtubeChapters: result.youtubeChapters,
    retryLater,
    ...(result.shared ? { shared: true } : {}),
    ...('pending' in result && result.pending ? { pending: true } : {}),
  };
}

function entryFrom(
  result: VideoAlignmentResult,
  cachedAt: number,
  discoveredOnly = false
): CachedVideoAlignmentEntry {
  const isDiscoveredOnly = Boolean(discoveredOnly && !result.available && !result.shared && result.videoId);
  return {
    available: result.available,
    ...(result.videoId ? { videoId: result.videoId } : {}),
    ...(result.shared ? { shared: true } : {}),
    ...(isDiscoveredOnly ? { discoveredOnly: true } : {}),
    offsets: result.offsets,
    youtubeChapters: result.youtubeChapters,
    cachedAt,
  };
}

/**
 * Whether an answer is kept on disk: never a pending or failed one; background hits that name
 * an unaligned video are persisted with `discoveredOnly: true` so restarts keep the Video tab
 * while an explicit tap still asks the server to align.
 */
function isKeptAnswer(result: VideoAlignmentResult): boolean {
  return isCacheableAlignment(result);
}

/**
 * The server lookup behind the device cache. Alignments and background-discovered videos are kept
 * on disk; definite misses are kept for a day; pending or failed answers are never kept, so the
 * next tap asks again. A pending answer that still names a video stays known in memory for a day,
 * and a background question left unanswered waits `BACKGROUND_RETRY_MS` before it is asked again.
 * After `VIDEO_SHOW_MISS_THRESHOLD` consecutive definite `discoverOnly` misses for distinct
 * episodes of a show, background checks pause for `VIDEO_SHOW_MISS_COOLDOWN_MS` (explicit taps
 * and local video links always check).
 */
export function createVideoLookup(deps: VideoLookupDeps) {
  let cache: VideoAlignCacheMap | null = null;
  let showMisses: VideoShowMissMap | null = null;
  /** True only after `loadCache()` succeeded; until then `remember()` never saves over disk (Carbon F3, Astra F10). */
  let loadedFromDisk = false;
  let showMissesLoadedFromDisk = !deps.loadShowMisses;
  let loading: Promise<VideoAlignCacheMap> | null = null;
  let version = 0;
  let nextAskSeq = 0;
  const listeners = new Set<() => void>();
  const named = new Map<string, { videoId: string; at: number; ttlMs: number }>();
  const unanswered = new Map<string, number>();
  /** Per-episode play-time retry cooldown (same `BACKGROUND_RETRY_MS`, separate from open-time `unanswered`). */
  const playTimeUnanswered = new Map<string, number>();
  const clearedShowMissKeys = new Set<string>();
  const latestSeqByKey = new Map<string, number>();
  const latestExplicitSeqByKey = new Map<string, number>();
  const explicitInFlightByKey = new Map<string, number>();

  function notify(): void {
    version += 1;
    for (const listener of listeners) listener();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getVersion(): number {
    return version;
  }

  function isLoaded(): boolean {
    return loadedFromDisk && showMissesLoadedFromDisk;
  }

  /**
   * Preserves fresh `:auto` video ids dropped solely by LRU cache pruning so an unrelated
   * episode's lookup never removes the Video tab from an episode currently open (Astra F9).
   */
  function retainEvictedVideos(merged: VideoAlignCacheMap, pruned: VideoAlignCacheMap): void {
    const now = deps.now();
    for (const [entryKey, entry] of Object.entries(merged)) {
      if (entryKey in pruned || !entryKey.endsWith(':auto')) continue;
      if (entry.videoId && !entry.shared && isFreshAlignEntry(entry, now)) {
        const episodeKey = entryKey.slice(0, -':auto'.length);
        named.set(episodeKey, {
          videoId: entry.videoId,
          at: entry.cachedAt,
          ttlMs: entry.discoveredOnly
            ? DISCOVERED_VIDEO_TTL_MS
            : entry.available
              ? FOUND_ALIGN_TTL_MS
              : NEGATIVE_ALIGN_TTL_MS,
        });
      }
    }
  }

  /**
   * Reconciles in-memory entries learned during a transient disk failure with the recovered disk
   * cache: keeps fresh disk alignments over unaligned/miss in-memory entries (Astra F6).
   */
  function mergeRecoveredCache(
    disk: VideoAlignCacheMap,
    inMemory: VideoAlignCacheMap,
    now: number
  ): VideoAlignCacheMap {
    const merged: VideoAlignCacheMap = { ...disk };
    for (const [entryKey, diskEntry] of Object.entries(disk)) {
      if (!diskEntry.discoveredOnly || !entryKey.endsWith(':auto') || entryKey in inMemory) continue;
      const episodeKey = entryKey.slice(0, -':auto'.length);
      const recent = named.get(episodeKey);
      if (recent && recent.at >= diskEntry.cachedAt && recent.videoId !== diskEntry.videoId) {
        delete merged[entryKey];
      }
    }
    for (const [entryKey, memEntry] of Object.entries(inMemory)) {
      const diskEntry = disk[entryKey];
      if (diskEntry?.available && isFreshAlignEntry(diskEntry, now) && !memEntry.available) {
        continue;
      }
      merged[entryKey] = memEntry;
    }
    return merged;
  }

  function mergeRecoveredShowMisses(
    disk: VideoShowMissMap,
    inMemory: VideoShowMissMap,
    cleared: ReadonlySet<string>,
    now: number
  ): VideoShowMissMap {
    const merged: VideoShowMissMap = { ...pruneVideoShowMisses(disk, now) };
    for (const showKey of cleared) {
      delete merged[showKey];
    }
    for (const [showKey, memEntry] of Object.entries(pruneVideoShowMisses(inMemory, now))) {
      const diskEntry = merged[showKey];
      if (!diskEntry) {
        merged[showKey] = memEntry;
        continue;
      }
      if (isShowMissCooldownActive(memEntry, now) || isShowMissCooldownActive(diskEntry, now)) {
        merged[showKey] =
          memEntry.cooledUntilMs >= diskEntry.cooledUntilMs ? memEntry : diskEntry;
        continue;
      }
      const combinedKeys = [...diskEntry.missEpisodeKeys];
      for (const epKey of memEntry.missEpisodeKeys) {
        if (!combinedKeys.includes(epKey)) combinedKeys.push(epKey);
      }
      const trimmedKeys = combinedKeys.slice(-VIDEO_SHOW_MISS_THRESHOLD);
      const updatedAt = Math.max(diskEntry.updatedAt, memEntry.updatedAt);
      merged[showKey] = {
        missEpisodeKeys: trimmedKeys,
        cooledUntilMs:
          trimmedKeys.length >= VIDEO_SHOW_MISS_THRESHOLD ? updatedAt + VIDEO_SHOW_MISS_COOLDOWN_MS : 0,
        updatedAt,
      };
    }
    return merged;
  }

  async function load(): Promise<VideoAlignCacheMap> {
    if (loadedFromDisk && showMissesLoadedFromDisk && cache) return cache;
    if (!loading) {
      loading = (async (): Promise<VideoAlignCacheMap> => {
        const cachePromise =
          loadedFromDisk && cache
            ? Promise.resolve({ ok: true as const, value: cache })
            : deps
                .loadCache()
                .then((value) => ({ ok: true as const, value }))
                .catch(() => ({ ok: false as const }));
        const missPromise =
          showMissesLoadedFromDisk || !deps.loadShowMisses
            ? Promise.resolve({ ok: true as const, value: showMisses ?? {} })
            : deps
                .loadShowMisses()
                .then((value) => ({ ok: true as const, value }))
                .catch(() => ({ ok: false as const }));
        const [cacheRes, missRes] = await Promise.all([cachePromise, missPromise]);
        let didNotify = false;
        if (cacheRes.ok && !loadedFromDisk) {
          const hadUnsaved = cache !== null;
          const merged = mergeRecoveredCache(cacheRes.value, cache ?? {}, deps.now());
          const pruned = pruneVideoAlignCache(merged);
          retainEvictedVideos(merged, pruned);
          const invalidated = Object.keys(cacheRes.value).some((k) => !(k in merged));
          cache = pruned;
          loadedFromDisk = true;
          // Persist answers learned in memory while disk was unavailable (Carbon F2)
          // and any stale disk entries invalidated by newer in-memory `named` entries (Astra F13).
          if (hadUnsaved || invalidated) deps.saveCache(pruned).catch(() => {});
          didNotify = true;
        }
        if (missRes.ok && !showMissesLoadedFromDisk) {
          const hadUnsavedMisses = showMisses !== null || clearedShowMissKeys.size > 0;
          const mergedMisses = mergeRecoveredShowMisses(
            missRes.value,
            showMisses ?? {},
            clearedShowMissKeys,
            deps.now()
          );
          const prunedMisses = pruneVideoShowMisses(mergedMisses, deps.now());
          showMisses = prunedMisses;
          clearedShowMissKeys.clear();
          showMissesLoadedFromDisk = true;
          if (hadUnsavedMisses) deps.saveShowMisses?.(prunedMisses).catch(() => {});
          didNotify = true;
        }
        if (didNotify) notify();
        return cache ?? {};
      })().finally(() => {
        loading = null;
      });
    }
    return loading;
  }

  function remember(
    key: string,
    result: VideoAlignmentResult,
    current: VideoAlignCacheMap,
    discoveredOnly = false
  ): void {
    const merged = { ...(cache ?? current), [key]: entryFrom(result, deps.now(), discoveredOnly) };
    const pruned = pruneVideoAlignCache(merged);
    retainEvictedVideos(merged, pruned);
    cache = pruned;
    if (loadedFromDisk) deps.saveCache(cache).catch(() => {});
  }

  function isShowBackgroundCooledDown(feedUrl: string): boolean {
    const showKey = videoShowMissKey(feedUrl);
    if (!showKey) return false;
    return isShowMissCooldownActive(showMisses?.[showKey], deps.now());
  }

  function recordShowDiscoverMiss(feedUrl: string, episodeKey: string, now: number): void {
    const showKey = videoShowMissKey(feedUrl);
    if (!showKey) return;
    const currentMisses = showMisses ?? {};
    const prev = currentMisses[showKey];
    let nextEntry: VideoShowMissEntry;
    if (
      !prev ||
      prev.updatedAt > now ||
      (prev.cooledUntilMs > 0 && now >= prev.cooledUntilMs) ||
      (prev.cooledUntilMs === 0 && now - prev.updatedAt >= VIDEO_SHOW_MISS_COOLDOWN_MS)
    ) {
      nextEntry = { missEpisodeKeys: [episodeKey], cooledUntilMs: 0, updatedAt: now };
    } else if (isShowMissCooldownActive(prev, now)) {
      return;
    } else {
      const missEpisodeKeys = prev.missEpisodeKeys.includes(episodeKey)
        ? prev.missEpisodeKeys
        : [...prev.missEpisodeKeys, episodeKey].slice(-VIDEO_SHOW_MISS_THRESHOLD);
      const cooledUntilMs =
        missEpisodeKeys.length >= VIDEO_SHOW_MISS_THRESHOLD ? now + VIDEO_SHOW_MISS_COOLDOWN_MS : 0;
      nextEntry = { missEpisodeKeys, cooledUntilMs, updatedAt: now };
    }
    showMisses = pruneVideoShowMisses({ ...currentMisses, [showKey]: nextEntry }, now);
    if (showMissesLoadedFromDisk) deps.saveShowMisses?.(showMisses).catch(() => {});
  }

  function clearShowDiscoverMiss(feedUrl: string): void {
    const showKey = videoShowMissKey(feedUrl);
    if (!showKey) return;
    if (!showMissesLoadedFromDisk) clearedShowMissKeys.add(showKey);
    if (showMisses && showKey in showMisses) {
      const next = { ...showMisses };
      delete next[showKey];
      showMisses = next;
      if (showMissesLoadedFromDisk) deps.saveShowMisses?.(showMisses).catch(() => {});
    }
  }

  /** Background questions in flight, by episode: a second one waits for the first (review F21). */
  const asking = new Map<
    string,
    {
      promise: Promise<VideoLookupAnswer>;
      reserveRetry: boolean;
      reservedAt: number | null;
      /** Caller predicates: dispatch if any joined caller authorizes it (or passed none) (Neon F3). */
      beforeFetchers: (((() => boolean) | undefined))[];
    }
  >();

  /** Explicit Watch Video tap requests in flight, keyed by `(episodeKey, videoId)` (A7). */
  const explicitAsking = new Map<
    string,
    {
      promise: Promise<VideoLookupAnswer>;
      beforeFetchers: (((() => boolean) | undefined))[];
    }
  >();

  function isAsking(episodeKey: string): boolean {
    return asking.has(episodeKey);
  }

  async function lookup(
    request: VideoAlignRequest,
    options?: { reserveRetry?: boolean; beforeFetch?: () => boolean }
  ): Promise<VideoLookupAnswer> {
    const reserveRetry = options?.reserveRetry ?? true;
    const beforeFetch = options?.beforeFetch;
    if (!request.discoverOnly) {
      const key = videoAlignCacheKey(request.episodeKey, request.videoId);
      const inFlight = explicitAsking.get(key);
      if (inFlight) {
        inFlight.beforeFetchers.push(beforeFetch);
        return inFlight.promise;
      }
      const entry = {
        promise: null as unknown as Promise<VideoLookupAnswer>,
        beforeFetchers: [beforeFetch] as (((() => boolean) | undefined))[],
      };
      entry.promise = ask(
        request,
        () => false,
        () => entry.beforeFetchers.some((check) => !check || check())
      ).finally(() => explicitAsking.delete(key));
      explicitAsking.set(key, entry);
      return entry.promise;
    }
    const inFlight = asking.get(request.episodeKey);
    if (inFlight) {
      inFlight.beforeFetchers.push(beforeFetch);
      // If the player screen joins a play-time discovery, upgrade it to reserve the retry window.
      if (reserveRetry && !inFlight.reserveRetry) {
        inFlight.reserveRetry = true;
        inFlight.reservedAt = deps.now();
        unanswered.set(request.episodeKey, inFlight.reservedAt);
      }
      return inFlight.promise;
    }
    const reservedAt = reserveRetry ? deps.now() : null;
    if (reservedAt !== null) {
      // Reserved before the wait: the episode is not asked again while this question is out.
      unanswered.set(request.episodeKey, reservedAt);
    }
    const entry = {
      promise: null as unknown as Promise<VideoLookupAnswer>,
      reserveRetry,
      reservedAt,
      beforeFetchers: [beforeFetch] as (((() => boolean) | undefined))[],
    };
    entry.promise = ask(
      request,
      () => entry.reserveRetry,
      () => entry.beforeFetchers.some((check) => !check || check()),
      () => {
        if (entry.reservedAt !== null && unanswered.get(request.episodeKey) === entry.reservedAt) {
          unanswered.delete(request.episodeKey);
        }
      }
    ).finally(() => asking.delete(request.episodeKey));
    asking.set(request.episodeKey, entry);
    return entry.promise;
  }

  async function ask(
    request: VideoAlignRequest,
    shouldReserveRetry: () => boolean,
    beforeFetch?: () => boolean,
    onAbortedBeforeFetch?: () => void
  ): Promise<VideoLookupAnswer> {
    const current = await load();
    const key = videoAlignCacheKey(request.episodeKey, request.videoId);
    const hit = current[key];
    if (hit && isFreshAlignEntry(hit, deps.now()) && !(hit.discoveredOnly && !request.discoverOnly)) {
      return answerFrom(hit, false);
    }
    // Skip background discovery while the show is in 14-day miss cooldown; explicit taps and local links always check.
    if (request.discoverOnly && !request.videoId && isShowBackgroundCooledDown(request.feedUrl)) {
      onAbortedBeforeFetch?.();
      return { offsets: [], youtubeChapters: [], retryLater: false };
    }
    // Final live foreground & eligibility check immediately before hitting the server (Astra F1, Neon F1).
    if (beforeFetch && !beforeFetch()) {
      onAbortedBeforeFetch?.();
      return { offsets: [], youtubeChapters: [], retryLater: true };
    }
    const reqSeq = ++nextAskSeq;
    latestSeqByKey.set(key, reqSeq);
    if (!request.discoverOnly) {
      latestExplicitSeqByKey.set(key, reqSeq);
      explicitInFlightByKey.set(key, (explicitInFlightByKey.get(key) ?? 0) + 1);
    }
    let result: VideoAlignmentResult;
    try {
      result = await deps.fetchAlignment(request);
    } finally {
      if (!request.discoverOnly) {
        const remaining = (explicitInFlightByKey.get(key) ?? 1) - 1;
        if (remaining <= 0) explicitInFlightByKey.delete(key);
        else explicitInFlightByKey.set(key, remaining);
      }
    }
    const superseded = request.discoverOnly
      ? latestSeqByKey.get(key) !== reqSeq ||
        (latestExplicitSeqByKey.get(key) ?? 0) > reqSeq ||
        (explicitInFlightByKey.get(key) ?? 0) > 0
      : latestExplicitSeqByKey.get(key) !== reqSeq;
    const existing = cache?.[key];
    // Never let an older discovery overwrite a newer request or downgrade a fresh alignment (Astra F5).
    const protectExistingAligned = Boolean(
      request.discoverOnly && existing?.available && isFreshAlignEntry(existing, deps.now())
    );
    const kept = !superseded && !protectExistingAligned && isKeptAnswer(result);
    const discoveredOnly = Boolean(request.discoverOnly && !result.available && !result.shared && result.videoId);
    let changed = false;
    if (kept) {
      remember(key, result, cache ?? current, discoveredOnly);
      if (!request.videoId) {
        named.delete(request.episodeKey);
      }
      changed = true;
    }
    // A kept answer outranks this memory (`knownVideoId`); a busy server's empty answer forgets none.
    // When a newer authoritative (even pending) response names a different video, invalidate any
    // older `discoveredOnly` entry so the stale discovery cannot shadow it (Astra F13).
    if (!superseded && !protectExistingAligned && !kept && result.videoId && !request.videoId) {
      const currentCache = cache ?? current;
      const existingEntry = currentCache[key];
      if (existingEntry?.discoveredOnly && existingEntry.videoId !== result.videoId) {
        const nextCache = { ...currentCache };
        delete nextCache[key];
        cache = nextCache;
        if (loadedFromDisk) deps.saveCache(cache).catch(() => {});
      }
      named.set(request.episodeKey, {
        videoId: result.videoId,
        at: deps.now(),
        ttlMs: NEGATIVE_ALIGN_TTL_MS,
      });
      changed = true;
    }
    if (!superseded && !protectExistingAligned) {
      if (result.videoId || result.available) {
        clearShowDiscoverMiss(request.feedUrl);
      } else if (
        request.discoverOnly &&
        !request.videoId &&
        isCacheableAlignment(result) &&
        !result.rejected
      ) {
        recordShowDiscoverMiss(request.feedUrl, request.episodeKey, deps.now());
      }
    }
    if (request.discoverOnly && !isCacheableAlignment(result)) {
      if (shouldReserveRetry()) {
        unanswered.set(request.episodeKey, deps.now());
      } else {
        playTimeUnanswered.set(request.episodeKey, deps.now());
      }
    }
    if (changed) notify();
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
    if (entry && isFreshAlignEntry(entry, deps.now())) return entry.videoId ?? null;
    const recent = named.get(episodeKey);
    const age = recent ? deps.now() - recent.at : -1;
    return recent && age >= 0 && age < recent.ttlMs ? recent.videoId : null;
  }

  /** True while a background question the server left unanswered waits to be asked again. */
  function askedRecently(episodeKey: string): boolean {
    const at = unanswered.get(episodeKey);
    if (at === undefined) return false;
    const age = deps.now() - at;
    return age >= 0 && age < BACKGROUND_RETRY_MS;
  }

  /** True while a play-time warm-up that failed or was pending cools down (reuses `BACKGROUND_RETRY_MS`). */
  function warmedRecently(episodeKey: string): boolean {
    const at = playTimeUnanswered.get(episodeKey);
    if (at === undefined) return false;
    const age = deps.now() - at;
    return age >= 0 && age < BACKGROUND_RETRY_MS;
  }

  /** The videos the server refused for the episode as the show's, while those answers are fresh. */
  function refusedVideoIds(episodeKey: string): string[] {
    const prefix = `${episodeKey}:`;
    return Object.entries(cache ?? {})
      .filter(([key, entry]) => key.startsWith(prefix) && entry.shared && isFreshAlignEntry(entry, deps.now()))
      .map(([key]) => key.slice(prefix.length));
  }

  return {
    load,
    isLoaded,
    isAsking,
    isShowBackgroundCooledDown,
    subscribe,
    getVersion,
    lookup,
    hasFreshMiss,
    knownVideoId,
    askedRecently,
    warmedRecently,
    refusedVideoIds,
  };
}

export type VideoLookup = ReturnType<typeof createVideoLookup>;

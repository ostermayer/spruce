/**
 * The notes store's side of DAI alignment (ADR-049 v1 + Revision 2 / ADR-051 v2): the real
 * decoder, hashing, storage, track cache, clock and app/network policy checks for both
 * `createDaiAlignService` (v1) and `createDaiTrackService` (v2).
 *
 * Both workers share one serial native execution lock so v1 and v2 never contend on the native
 * decoder. When `DAI_TRACK_V2_ENABLED` is on and an episode final carries a `daiTrack`
 * descriptor, v2 runs first and falls back automatically to v1 (`daiAnchors`) if the track is
 * unavailable, offline/Wi-Fi blocked, deferred on slow codecs, or fails. Existing v1 rows stay
 * intact in `dai_alignments` until a complete validated v2 verdict supersedes them.
 */

import { AppState, Platform } from 'react-native';
import {
  cancelFingerprinting,
  cancelJob,
  fileContentHash,
  fingerprintWindow,
  isAudioAlignAvailable,
  isNativeAnchorScanAvailable,
  isNativeGapVetoAvailable,
  loadTrackReference,
  releaseDecoder,
  releaseTrackReference,
  scanTrackAnchor,
  vetoTrackGap,
} from '../../../modules/spruce-audio-align';
import { usePineStore } from '../../store/usePineStore';
import { resolveEffectivePlaybackRules } from '../downloads/retentionRules';
import { findEpisodeById, findPodcastById } from '../library/lookupIndex';
import { createInsertionAdVerifier } from '../playback/daiAdLibrary';
import { encodeFrames, encodeQuietMask } from '../playback/daiFingerprint';
import { DAI_SEARCH_PHASES, decodedWindowFrom } from '../playback/daiSearch';
import { canonicalTimelineDigest } from '../playback/daiTrackFormat';
import { alignedFileKey, DownloadContentHash } from '../playback/smartSkip';
import { AdTimesUpdate } from './adTimesMaps';
import { isArchivePlaybackEpisode } from './archivePlayback';
import { createExpoDaiAdLibraryCache } from './daiAdLibraryCache';
import { loadOrFetchDaiAdLibrary } from './daiAdLibraryClient';
import { createDaiAlignService, DaiAlignService, DaiEdition, DaiLocalFile } from './daiAlignService';
import {
  AlignedAdTimes,
  AnyDaiAlignmentRecord,
  DAI_TRACK_ALIGN_VERSION,
  DaiAlignmentRecord,
  withAlignedRecords,
  withoutAlignedFiles,
  withV1InCharge,
} from './daiAlignmentRows';
import { DAI_TIER_B_ENABLED, DAI_TRACK_V2_ENABLED } from './daiFlags';
import { createExpoDaiTrackCache } from './daiTrackCache';
import { loadOrFetchDaiTrack } from './daiTrackClient';
import { createDaiTrackService, DaiTrackService } from './daiTrackService';
import { isPrivateEpisodeForNotes, isValidEpisodeKey } from './notesModel';
import { NotesStorage } from './notesStorage';

/** The notes store's DAI state: aligned times by content hash, and each download's content hash. */
export interface DaiAlignState extends AlignedAdTimes {
  episodeContentHashById: Record<string, DownloadContentHash>;
}

export interface DaiAlignStore {
  service: DaiAlignService;
  trackService: DaiTrackService;
  /**
   * The episode's downloaded file is about to be used (download end, or play): its content hash
   * is found again first, so a replaced file never takes the times of the one before.
   */
  noteLocalFile(input: { episodeKey: string; episodeId?: string; localFilePath?: string }): Promise<void>;
  /** An episode final went into the maps: its anchors and/or full-track descriptor. */
  onEpisodeFinal(update: AdTimesUpdate): void;
  /** A final for good replaces older times: no alignment runs for those again; what they gave stays. */
  forgetEditions(episodeKey: string): void;
  /** The episode's ads are gone: its downloads no longer skip the times aligned from them. */
  forgetAligned(episodeKey: string): void;
}

const CONTENT_HASH_RE = /^[0-9a-f]{64}$/;
const MAX_V1_FALLBACK_EDITIONS = 64;
const ANDROID_MAX_DECODE_MS_PER_AUDIO_SEC = 18;
const ANDROID_V2_WALL_MS = 90_000;
const IOS_V2_WALL_MS = 120_000;

/** The un-merged server spans when present: digest and alignment keep 1–2 s gaps between ad slots. */
const serverSpansOf = (update: AdTimesUpdate) => ({
  adSegments: update.rawServerAdSegments ?? update.adSegments,
  possibleAdSegments: update.rawServerPossibleAdSegments ?? update.possibleAdSegments,
});

function timelineDigestOf(update: AdTimesUpdate): string | undefined {
  if (update.daiTrack) return update.daiTrack.timelineDigest;
  if (!update.durationSec || !(update.durationSec > 0)) return undefined;
  return canonicalTimelineDigest({ measuredDurationSec: update.durationSec, ...serverSpansOf(update) });
}

const downloadOf = (episodeId: string) =>
  findEpisodeById(usePineStore.getState().episodes, episodeId);

/** The file is still the episode's download (not deleted, not replaced at another address). */
function isStillLocal(file: { episodeId: string; fileUri: string }): boolean {
  const episode = downloadOf(file.episodeId);
  return episode?.downloadStatus === 'downloaded' && episode.localFileUri === file.fileUri;
}

/** Smart Skip is still enabled and the episode's show is still public (not private/imported/archive). */
function isEligibleForDaiTrack(file: DaiLocalFile): boolean {
  const st = usePineStore.getState();
  const episode = findEpisodeById(st.episodes, file.episodeId);
  if (!episode || isArchivePlaybackEpisode(episode)) return false;
  const podcast = findPodcastById(st.podcasts, episode.podcastId);
  const { smartSkipMode } = resolveEffectivePlaybackRules(podcast, st.settings, episode.mediaType);
  if (smartSkipMode === 'off') return false;
  return !isPrivateEpisodeForNotes({
    feedUrl: podcast?.feedUrl || '',
    mediaUrl: episode.mediaUrl,
    username: podcast?.settings.username,
    hasPassword: podcast?.settings.hasPassword,
    isImportedMedia: podcast?.isImportedMedia,
  });
}

/** Network is online and not blocked by the listener's Wi-Fi-only download preference. */
function mayFetchTrackNetwork(): boolean {
  return usePineStore.getState().networkBlockKind === 'none';
}

/** Not suspended: in the foreground, or playing in the background. */
function mayRun(): boolean {
  return AppState.currentState !== 'background' || usePineStore.getState().playback.isPlaying;
}

/** Longer than hashing any download takes: a read that never answers must not hold the job queue. */
const CONTENT_HASH_TIMEOUT_MS = 60_000;

async function contentHashOf(fileUri: string): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CONTENT_HASH_TIMEOUT_MS);
  });
  try {
    const hash = await Promise.race([fileContentHash(fileUri), late]);
    return hash && CONTENT_HASH_RE.test(hash) ? hash : null;
  } finally {
    clearTimeout(timer);
  }
}

export function createDaiAlignStore(get: () => DaiAlignState, set: (patch: Partial<DaiAlignState>) => void): DaiAlignStore {
  const apply = (record: AnyDaiAlignmentRecord) => set(withAlignedRecords(get(), [record]));
  const trackCache = createExpoDaiTrackCache();
  // Do not allocate any Tier B cache or verifier work while Tier B is disabled.
  const adLibraryCache = DAI_TIER_B_ENABLED ? createExpoDaiAdLibraryCache() : null;
  const v1FallbackEditions = new Map<string, DaiEdition>();

  /**
   * A full-track result normally wins over an anchor one. When it was found for other ad times
   * than the final's, the anchor result of that final takes its place, for good (ADR-061).
   */
  const applyV1 = async (record: DaiAlignmentRecord): Promise<void> => {
    apply(record);
    const digest = v1FallbackEditions.get(record.episodeKey)?.timelineDigest;
    const winner = get().alignedVersionByFile?.[alignedFileKey(record.episodeKey, record.contentHash)];
    if (record.status !== 'aligned' || !digest || winner !== DAI_TRACK_ALIGN_VERSION) return;
    if (!(await NotesStorage.saveOverOtherTrackRow(record, digest))) return;
    if (v1FallbackEditions.get(record.episodeKey)?.timelineDigest === digest) set(withV1InCharge(get(), record));
  };

  // Serial execution lock shared by v1 and v2 so native decode calls never contend.
  let nativeLock: Promise<unknown> = Promise.resolve();
  const runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = nativeLock.then(fn, fn);
    nativeLock = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const decodeWindow = async (
    fileUri: string,
    startSec: number,
    durationSec: number,
    deadlineMs: number,
    jobId?: string
  ) =>
    decodedWindowFrom(await fingerprintWindow(fileUri, startSec, durationSec, DAI_SEARCH_PHASES, deadlineMs, jobId));

  const service = createDaiAlignService({
    now: () => Date.now(),
    available: isAudioAlignAvailable,
    decode: decodeWindow,
    contentHash: contentHashOf,
    load: (episodeKey, contentHash) => NotesStorage.loadDaiAlignment(episodeKey, contentHash),
    save: (record) => NotesStorage.saveDaiAlignment(record),
    apply: (record) => void applyV1(record).catch(() => {}),
    isStillLocal,
    mayRun,
    releaseDecoder,
    abandonDecode: cancelFingerprinting,
    runExclusive,
  });

  const rememberV1Fallback = (edition: DaiEdition) => {
    v1FallbackEditions.delete(edition.episodeKey);
    v1FallbackEditions.set(edition.episodeKey, edition);
    if (v1FallbackEditions.size > MAX_V1_FALLBACK_EDITIONS) {
      v1FallbackEditions.delete(v1FallbackEditions.keys().next().value as string);
    }
  };

  const trackService = createDaiTrackService({
    now: () => Date.now(),
    enabled: () => DAI_TRACK_V2_ENABLED,
    tierBEnabled: () => DAI_TIER_B_ENABLED,
    available: isAudioAlignAvailable,
    decode: decodeWindow,
    contentHash: contentHashOf,
    load: (episodeKey, contentHash) => NotesStorage.loadDaiTrackAlignment(episodeKey, contentHash),
    save: (record) => NotesStorage.saveDaiTrackAlignment(record),
    apply,
    loadTrack: ({ episodeKey, descriptor, expectedTimelineDigest, mayFetchNetwork: mayNet, shouldStop }) =>
      loadOrFetchDaiTrack({
        episodeKey,
        descriptor,
        expectedTimelineDigest,
        cache: trackCache,
        mayFetchNetwork: mayNet,
        shouldStop,
      }),
    deleteCachedTrack: (episodeKey, sha256) => trackCache.remove(episodeKey, sha256),
    ...(DAI_TIER_B_ENABLED && adLibraryCache
      ? {
          createTierBVerifier: async ({ adLibrary, mayFetchNetwork: mayNet, shouldStop }) => {
            const loaded = await loadOrFetchDaiAdLibrary({
              descriptor: adLibrary,
              cache: adLibraryCache,
              mayFetchNetwork: mayNet,
              shouldStop,
            });
            if (loaded.status !== 'ok') {
              return {
                status: loaded.status,
                ...(loaded.status === 'retryable' && loaded.retryAfterSec !== undefined
                  ? { retryAfterSec: loaded.retryAfterSec }
                  : {}),
              };
            }
            return {
              status: 'ok' as const,
              adLibrarySha256: loaded.library.sha256,
              verify: createInsertionAdVerifier(loaded.library),
            };
          },
        }
      : {}),
    isStillLocal,
    isEligible: isEligibleForDaiTrack,
    mayRun,
    mayFetchNetwork: mayFetchTrackNetwork,
    releaseDecoder,
    abandonDecode: (jobId) => {
      if (jobId) cancelJob(jobId);
      else cancelFingerprinting();
    },
    openScanner: async (jobId, ref, refEligible) => {
      if (!isNativeAnchorScanAvailable()) return null;
      const handleId = await loadTrackReference({
        jobId,
        wordsBase64: encodeFrames(ref.words),
        quietBase64: encodeQuietMask(ref.quiet),
        activeBase64: encodeQuietMask(ref.active),
        eligibleBase64: encodeQuietMask(refEligible),
        wordCount: ref.words.length,
      });
      return {
        scan: (req) =>
          scanTrackAnchor({
            handleId,
            jobId,
            probePhasesBase64: req.probePhases.map(encodeFrames),
            probeQuietBase64: req.probeQuiet.map(encodeQuietMask),
            firstR: req.firstR,
            lastR: req.lastR,
            veto: req.veto,
            hintR: req.hintR,
            deadlineMs: req.deadlineMs,
          }),
        ...(isNativeGapVetoAvailable()
          ? {
              vetoGap: (req) =>
                vetoTrackGap({
                  handleId,
                  jobId,
                  gapPhasesBase64: req.gapPhases.map(encodeFrames),
                  gapQuietBase64: req.gapQuiet.map(encodeQuietMask),
                  gapWordCount: req.gapPhases[0]?.length ?? 0,
                  deadlineMs: req.deadlineMs,
                }),
            }
          : {}),
        release: () => releaseTrackReference(handleId),
      };
    },
    runExclusive,
    onFallbackToV1: (episodeKey) => {
      const v1 = v1FallbackEditions.get(episodeKey);
      if (v1) service.noteEdition(v1);
    },
    yieldTurn: () => new Promise((resolve) => setTimeout(resolve, 0)),
    maxWallMs: Platform.OS === 'android' ? ANDROID_V2_WALL_MS : IOS_V2_WALL_MS,
    maxDecodeMsPerAudioSec: Platform.OS === 'android' ? ANDROID_MAX_DECODE_MS_PER_AUDIO_SEC : 0,
  });

  // A suspension stops a decode in flight at once; the job keeps nothing and runs again later. In
  // the background that is also a pause (lock screen, headphones, CarPlay, a sleep timer), which
  // changes no app state (review round 2, Neon F5): watched from the first download noted (the
  // player store is not there yet while the stores are made).
  AppState.addEventListener?.('change', () => {
    if (!mayRun()) cancelFingerprinting();
  });
  let watchingPauses = false;
  const watchPauses = () => {
    if (watchingPauses) return;
    watchingPauses = true;
    usePineStore.subscribe?.((state, previous) => {
      if (previous.playback.isPlaying && !state.playback.isPlaying && !mayRun()) cancelFingerprinting();
    });
  };

  const forgetEditions = (episodeKey: string) => {
    v1FallbackEditions.delete(episodeKey);
    service.forget(episodeKey);
    trackService.forget(episodeKey);
  };

  return {
    service,
    trackService,
    forgetEditions,
    async noteLocalFile(input) {
      const { episodeKey, episodeId, localFilePath } = input;
      if (!episodeId || !localFilePath || !isValidEpisodeKey(episodeKey)) return;
      if (!isAudioAlignAvailable()) return;
      watchPauses();
      // The hash found for this download stays while it is found again, and when that fails (a
      // failed hash proves nothing; review round 2, Astra F8, DeepSeek F4). Another download (a
      // new download time) never uses it meanwhile (`resolveAlignedContentHash`).
      const downloadedAt = downloadOf(episodeId)?.downloadedAt;
      const contentHash = await contentHashOf(localFilePath).catch(() => null);
      const sameDownload = isStillLocal({ episodeId, fileUri: localFilePath }) && downloadOf(episodeId)?.downloadedAt === downloadedAt;
      if (!contentHash || !sameDownload) return;
      set({ episodeContentHashById: { ...get().episodeContentHashById, [episodeId]: { contentHash, downloadedAt } } });
      const file: DaiLocalFile = { episodeKey, episodeId, fileUri: localFilePath, contentHash };
      trackService.noteFile(file);
      service.noteFile(file);
    },
    forgetAligned(episodeKey) {
      forgetEditions(episodeKey);
      set(withoutAlignedFiles(get(), episodeKey));
      void NotesStorage.deleteAlignedDaiRows(episodeKey).catch(() => {});
    },
    onEpisodeFinal(update) {
      if (update.partial || update.audioHash) return;
      const serverAds = { adSegments: update.adSegments, possibleAdSegments: update.possibleAdSegments };
      let v1Edition: DaiEdition | undefined;
      if (update.daiAnchors) {
        v1Edition = {
          episodeKey: update.episodeKey,
          anchors: update.daiAnchors,
          serverAds,
          ...(update.durationSec !== undefined ? { serverDurationSec: update.durationSec } : {}),
          timelineDigest: timelineDigestOf(update),
        };
        rememberV1Fallback(v1Edition);
      }
      if (
        DAI_TRACK_V2_ENABLED &&
        update.daiTrack &&
        typeof update.durationSec === 'number' &&
        Number.isFinite(update.durationSec) &&
        update.durationSec > 0
      ) {
        trackService.noteEdition({
          episodeKey: update.episodeKey,
          daiTrack: update.daiTrack,
          ...(DAI_TIER_B_ENABLED && update.adLibrary ? { adLibrary: update.adLibrary } : {}),
          serverAds: serverSpansOf(update),
          serverDurationSec: update.durationSec,
        });
        return;
      }
      if (v1Edition) {
        service.noteEdition(v1Edition);
      }
    },
  };
}

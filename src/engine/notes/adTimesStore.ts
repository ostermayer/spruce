/**
 * The notes store's side of free ad times: the real network, clock and player for
 * `createAdTimesService`, and `put`, the one way ad times enter the maps the player reads on
 * every tick (`exactAdSegmentsByAudioHash`, `adSegmentsByKey` with `adDurationSecByKey`).
 * A final is saved in `ad_timestamps_cache` as before; a partial stays in memory.
 */

import { AppState } from 'react-native';
import { nextEpisodeIdToPlay, usePineStore } from '../../store/usePineStore';
import { AdTimesMaps, AdTimesUpdate, holdsEpisodeAdTimes, holdsFinalAdTimes, planAdTimesUpdate, withAdTimes } from './adTimesMaps';
import { planAdTimesAsk } from './adTimesAsk';
import { anyAdPollAudience } from './adTimesPolling';
import { AdTimesEpisode, AdTimesService, createAdTimesService } from './adTimesService';
import { PersistedAdAskHold } from './adAskHolds';
import { DaiTrackTier, hasSettledDaiAlignmentForPolicy } from './daiAlignmentRows';
import { DAI_TIER_B_ENABLED, DAI_TRACK_V2_ENABLED } from './daiFlags';
import { alignedFileKey, DownloadContentHash, resolveAlignedContentHash } from '../playback/smartSkip';
import {
  EpisodeNote,
  isValidAudioHash,
  lookupAdTimestampsApi,
  normalizeAdSegments,
  NoteAdSegment,
  requestAdTimestampsApi,
} from './notesModel';
import { NotesStorage } from './notesStorage';

/** The part of the notes store free ad times read. */
export interface AdTimesStoreState extends AdTimesMaps {
  episodeAudioHashByKey: Record<string, string>;
  notesByKey: Record<string, EpisodeNote>;
  daiAlignmentsLoaded?: boolean;
  episodeContentHashById?: Record<string, DownloadContentHash>;
  alignedVersionByFile?: Record<string, number>;
  alignedTierByFile?: Record<string, DaiTrackTier>;
}

export interface AdTimesStore {
  service: AdTimesService;
  /** Puts ad times in the player's maps; returns the ad times kept (none when it kept nothing). */
  put(update: AdTimesUpdate, updatedAt?: number): Promise<NoteAdSegment[]>;
  /** Whether the episode's own entry holds a partial (the first minutes only). */
  holdsPartial(episodeKey: string): boolean;
  /** Whether this episode already has a settled episode-key final (including an ad-free final). */
  holdsEpisodeFinal(episodeKey: string): boolean;
  /** Hydrates persisted final episode keys (including ad-free finals) loaded at startup. */
  hydrateFinals(episodeKeys: readonly string[]): void;
  /** Hydrates persisted terminal/timed ad-ask holds loaded at startup. */
  hydrateHolds(holds: readonly PersistedAdAskHold[]): void;
}

/** Resolves a library episode as it is now (settings, privacy, subscription), or null when it is gone. */
export type ResolveAdTimesEpisode = (episodeId: string) => AdTimesEpisode | null;

/** Whether someone is about to hear one of these episodes now, each read as it is now. */
function isAudienceNow(episodeIds: ReadonlySet<string>, resolve: ResolveAdTimesEpisode): boolean {
  const st = usePineStore.getState();
  return anyAdPollAudience(episodeIds, {
    currentEpisodeId: st.playback.currentEpisodeId,
    isPlaying: st.playback.isPlaying,
    nextEpisodeId: nextEpisodeIdToPlay(),
    appInBackground: AppState.currentState === 'background',
    episode: (episodeId) => {
      const episode = resolve(episodeId);
      if (!episode) return null;
      const downloading = st.episodes.find((e) => e.id === episodeId)?.downloadStatus === 'downloading';
      return { eligible: planAdTimesAsk(episode).ask, downloading };
    },
  });
}

function normalized(update: AdTimesUpdate): AdTimesUpdate {
  return {
    ...update,
    adSegments: normalizeAdSegments(update.adSegments),
    possibleAdSegments: normalizeAdSegments(update.possibleAdSegments),
  };
}

/** Saves a final as the cache always kept one: an exact match even empty, an episode's only with ads. */
async function saveFinal(u: AdTimesUpdate, updatedAt?: number): Promise<void> {
  const times = { adSegments: u.adSegments, possibleAdSegments: u.possibleAdSegments, updatedAt };
  const saved = isValidAudioHash(u.audioHash)
    ? NotesStorage.saveCachedAdSegments({ audioHash: u.audioHash, matchType: 'audioHash', ...times })
    : NotesStorage.saveCachedAdSegments({ episodeKey: u.episodeKey, matchType: 'episodeKey', durationSec: u.durationSec, ...times });
  await saved.catch(() => {});
}

/** Called with each episode final put in the maps (its anchors, when it came with them). */
export type OnEpisodeFinal = (update: AdTimesUpdate) => void;

export function createAdTimesStore(
  get: () => AdTimesStoreState,
  set: (patch: Partial<AdTimesMaps>) => void,
  resolve: ResolveAdTimesEpisode,
  onEpisodeFinal?: OnEpisodeFinal
): AdTimesStore {
  const partialKeys = new Set<string>();
  /** Episodes with a final (session or persisted at startup), including ad-free finals. */
  const finalKeys = new Set<string>();
  /** Episode keys that currently have a persisted hold in `pine_notes.db`. */
  const persistedHoldKeys = new Set<string>();

  /** An exact final fits one file: the episode's own ad times and state stay for a stream. */
  const putExact = async (u: AdTimesUpdate, updatedAt?: number): Promise<NoteAdSegment[]> => {
    const patch = withAdTimes(get(), u, false);
    if (patch) set(patch);
    await saveFinal(u, updatedAt);
    return u.adSegments;
  };

  const put = async (update: AdTimesUpdate, updatedAt?: number): Promise<NoteAdSegment[]> => {
    const u = normalized(update);
    if (!u.partial && isValidAudioHash(u.audioHash)) return putExact(u, updatedAt);
    if (!u.episodeKey) return [];
    const heldPartial = partialKeys.has(u.episodeKey);
    const holdsFinalEntry = finalKeys.has(u.episodeKey) || (!heldPartial && holdsEpisodeAdTimes(get(), u.episodeKey));
    const plan = planAdTimesUpdate(u, holdsFinalEntry);
    if (!plan.apply) return [];
    if (u.partial) {
      partialKeys.add(u.episodeKey);
    } else {
      partialKeys.delete(u.episodeKey);
      finalKeys.add(u.episodeKey);
    }
    // Computed and set with no await between: nothing else can change the maps meanwhile.
    const patch = withAdTimes(get(), u, heldPartial);
    if (patch) set(patch);
    // An ad-free final too: a listener's own cut may still carry inserted ads.
    if (!u.partial) onEpisodeFinal?.(u);
    if (plan.persist) await saveFinal(u, updatedAt);
    return patch ? u.adSegments : [];
  };

  const holdsFinal = (episodeKey: string, episode: AdTimesEpisode): boolean => {
    const s = get();
    if (episode.hasLocalFile && s.daiAlignmentsLoaded && episode.episodeId && s.episodeContentHashById) {
      const liveDownloadedAt = usePineStore
        .getState()
        .episodes.find((e) => e.id === episode.episodeId)?.downloadedAt;
      const contentHash = resolveAlignedContentHash({
        noted: s.episodeContentHashById[episode.episodeId],
        downloadedAt: liveDownloadedAt,
        playingLocalFile: true,
      });
      if (contentHash && hasSettledDaiAlignmentForPolicy(s, alignedFileKey(episodeKey, contentHash))) {
        return true;
      }
    }
    const note = s.notesByKey[episodeKey];
    return holdsFinalAdTimes(s, {
      episodeKey,
      audioHash: s.episodeAudioHashByKey[episodeKey],
      hasLocalFile: Boolean(episode.hasLocalFile),
      heldPartial: partialKeys.has(episodeKey),
      finalSeen: finalKeys.has(episodeKey),
      noteHasAdTimes: Boolean(note?.adSegments?.length || note?.possibleAdSegments?.length),
    });
  };

  const service = createAdTimesService({
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    request: (payload) => requestAdTimestampsApi({ payload }),
    // A free job's ad times are the episode's, never an exact match: polled by the key alone,
    // with the anchors and full-track descriptor its final carries for a downloaded file.
    lookup: async (episodeKey) => ({
      result: await lookupAdTimestampsApi({
        episodeKey,
        includeAnchors: true,
        ...(DAI_TRACK_V2_ENABLED ? { includeTrack: true } : {}),
        ...(DAI_TIER_B_ENABLED ? { includeAdLibrary: true } : {}),
      }),
    }),
    resolve,
    holdsFinal,
    apply: (update) => {
      void put(update);
    },
    isAudience: (episodeIds) => isAudienceNow(episodeIds, resolve),
    onPersistHold: (hold) => {
      persistedHoldKeys.add(hold.episodeKey);
      void NotesStorage.saveAdAskHold(hold).catch(() => {});
    },
    onClearHold: (episodeKey) => {
      if (!persistedHoldKeys.delete(episodeKey)) return;
      void NotesStorage.deleteAdAskHold(episodeKey).catch(() => {});
    },
  });

  const holdsEpisodeFinal = (episodeKey: string): boolean =>
    finalKeys.has(episodeKey) || (!partialKeys.has(episodeKey) && holdsEpisodeAdTimes(get(), episodeKey));

  const hydrateFinals = (episodeKeys: readonly string[]) => {
    for (const key of episodeKeys) finalKeys.add(key);
  };

  const hydrateHolds = (holds: readonly PersistedAdAskHold[]) => {
    for (const hold of holds) persistedHoldKeys.add(hold.episodeKey);
    service.hydrateHolds(holds);
  };

  return {
    service,
    put,
    holdsPartial: (episodeKey) => partialKeys.has(episodeKey),
    holdsEpisodeFinal,
    hydrateFinals,
    hydrateHolds,
  };
}

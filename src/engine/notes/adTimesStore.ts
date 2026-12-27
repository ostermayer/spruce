/**
 * The notes store's side of free ad times: the real network, clock and player for
 * `createAdTimesService`, and `put`, the one way ad times enter the maps the player reads on
 * every tick (`exactAdSegmentsByAudioHash`, `adSegmentsByKey` with `adDurationSecByKey`).
 * A final is saved in `ad_timestamps_cache` as before; a partial stays in memory.
 */

import { AppState } from 'react-native';
import { nextEpisodeIdToPlay, usePineStore } from '../../store/usePineStore';
import { findEpisodeById } from '../library/lookupIndex';
import { AdTimesMaps, AdTimesUpdate, hasAds, holdsEpisodeAdTimes, holdsFinalAdTimes, planAdTimesUpdate, withAdTimes } from './adTimesMaps';
import { planAdTimesAsk } from './adTimesAsk';
import { anyAdPollAudience } from './adTimesPolling';
import { AdTimesEpisode, AdTimesService, createAdTimesService } from './adTimesService';
import type { DaiAlignStore } from './daiAlignStore';
import { DAI_TIER_B_ENABLED, DAI_TRACK_V2_ENABLED } from './daiFlags';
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
}

export interface AdTimesStore {
  service: AdTimesService;
  /** Puts ad times in the player's maps; returns the ad times kept (none when it kept nothing). */
  put(update: AdTimesUpdate, updatedAt?: number): Promise<NoteAdSegment[]>;
  /**
   * Episodes whose saved ad times an older version found: each is asked for once more when it next
   * downloads or plays, and keeps its times until a final comes (ADR-061).
   */
  renew(episodeKeys: readonly string[]): void;
  /** Whether the episode's own entry holds a partial (the first minutes only). */
  holdsPartial(episodeKey: string): boolean;
}

/** Resolves a library episode as it is now (settings, privacy, subscription), or null when it is gone. */
export type ResolveAdTimesEpisode = (episodeId: string) => AdTimesEpisode | null;

/** Whether someone is about to hear one of these episodes now, each read as it is now. */
function isAudienceNow(episodeIds: ReadonlySet<string>, resolve: ResolveAdTimesEpisode): boolean {
  const st = usePineStore.getState();
  return anyAdPollAudience(episodeIds, {
    currentEpisodeId: st.playback.currentEpisodeId,
    isPlaying: st.playback.isPlaying,
    nextEpisodeId: () => nextEpisodeIdToPlay(),
    appInBackground: AppState.currentState === 'background',
    episode: (episodeId) => {
      const episode = resolve(episodeId);
      if (!episode) return null;
      const downloading = findEpisodeById(st.episodes, episodeId)?.downloadStatus === 'downloading';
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
    : NotesStorage.saveCachedAdSegments({
        episodeKey: u.episodeKey,
        matchType: 'episodeKey',
        durationSec: u.durationSec,
        toRenew: Boolean(u.redo),
        ...times,
      });
  await saved.catch(() => {});
}

/** What the alignment of downloads needs to know of an episode's ad times. */
export type AdTimesAlignment = Pick<DaiAlignStore, 'onEpisodeFinal' | 'forgetAligned'>;

export function createAdTimesStore(
  get: () => AdTimesStoreState,
  set: (patch: Partial<AdTimesMaps>) => void,
  resolve: ResolveAdTimesEpisode,
  alignment?: AdTimesAlignment
): AdTimesStore {
  const partialKeys = new Set<string>();
  /** Episodes with a final this session, an ad-free one too (it keeps nothing in the maps). */
  const finalKeys = new Set<string>();
  /** Episodes with older ad times (an older version's, or a `redo` answer's), until a final for good. */
  const renewKeys = new Set<string>();
  /** Episodes whose renewal ended this session: a slow answer never puts older times back. */
  const renewedKeys = new Set<string>();

  /** An exact final fits one file: the episode's own ad times and state stay for a stream. */
  const putExact = async (u: AdTimesUpdate, updatedAt?: number): Promise<NoteAdSegment[]> => {
    const patch = withAdTimes(get(), u, false);
    if (patch) set(patch);
    await saveFinal(u, updatedAt);
    return u.adSegments;
  };

  /** Keeps what the episode now holds; whether a partial or older times gave way to a final. */
  const noteHeld = (u: AdTimesUpdate): boolean => {
    if (u.partial) {
      const heldPartial = partialKeys.has(u.episodeKey);
      partialKeys.add(u.episodeKey);
      return heldPartial;
    }
    const heldPartial = partialKeys.delete(u.episodeKey);
    if (u.redo) {
      renewKeys.add(u.episodeKey);
      return heldPartial;
    }
    finalKeys.add(u.episodeKey);
    return renewKeys.has(u.episodeKey) || heldPartial;
  };

  /** A final for good ends the renewal, and older times with it when it has no ads. */
  const finishRenewal = async (u: AdTimesUpdate): Promise<void> => {
    if (u.redo || !renewKeys.delete(u.episodeKey)) return;
    renewedKeys.add(u.episodeKey);
    if (hasAds(u)) return;
    alignment?.forgetAligned(u.episodeKey);
    await NotesStorage.deleteEpisodeAdSegments(u.episodeKey).catch(() => {});
  };

  const put = async (update: AdTimesUpdate, updatedAt?: number): Promise<NoteAdSegment[]> => {
    const u = normalized(update);
    if (!u.partial && isValidAudioHash(u.audioHash)) return putExact(u, updatedAt);
    if (!u.episodeKey || (u.redo && renewedKeys.has(u.episodeKey))) return [];
    const holdsFinalEntry =
      finalKeys.has(u.episodeKey) || (!partialKeys.has(u.episodeKey) && holdsEpisodeAdTimes(get(), u.episodeKey));
    const plan = planAdTimesUpdate(u, holdsFinalEntry);
    if (!plan.apply) return [];
    // Computed and set with no await between: nothing else can change the maps meanwhile.
    const patch = withAdTimes(get(), u, noteHeld(u));
    if (patch) set(patch);
    // An ad-free final too: a listener's own cut may still carry inserted ads.
    if (!u.partial) {
      const renewed = finishRenewal(u);
      alignment?.onEpisodeFinal(u);
      await renewed;
    }
    if (plan.persist) await saveFinal(u, updatedAt);
    return patch ? u.adSegments : [];
  };

  const holdsFinal = (episodeKey: string, episode: AdTimesEpisode): boolean => {
    const s = get();
    const note = s.notesByKey[episodeKey];
    return holdsFinalAdTimes(s, {
      episodeKey,
      audioHash: s.episodeAudioHashByKey[episodeKey],
      hasLocalFile: Boolean(episode.hasLocalFile),
      heldPartial: partialKeys.has(episodeKey),
      renewing: renewKeys.has(episodeKey),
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
    isRenewal: (episodeKey) => renewKeys.has(episodeKey),
    apply: (update) => {
      void put(update);
    },
    isAudience: (episodeIds) => isAudienceNow(episodeIds, resolve),
  });

  const renew = (episodeKeys: readonly string[]) => episodeKeys.forEach((key) => renewKeys.add(key));

  return { service, put, renew, holdsPartial: (episodeKey) => partialKeys.has(episodeKey) };
}

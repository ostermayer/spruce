/**
 * The notes store's side of free ad times: the real network, clock and player for
 * `createAdTimesService`, and `put`, the one way ad times enter the maps the player reads on
 * every tick (`exactAdSegmentsByAudioHash`, `adSegmentsByKey` with `adDurationSecByKey`).
 * A final is saved in `ad_timestamps_cache` as before; a partial stays in memory.
 */

import { AppState } from 'react-native';
import { nextEpisodeIdToPlay, usePineStore } from '../../store/usePineStore';
import { findEpisodeById } from '../library/lookupIndex';
import {
  AdTimesMaps,
  AdTimesUpdate,
  hasAds,
  HeldAdTimes,
  holdsEpisodeAdTimes,
  holdsFinalAdTimes,
  keepsHeldTimes,
  planAdTimesUpdate,
  sameHeldTimes,
  withAdTimes,
} from './adTimesMaps';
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
export type AdTimesAlignment = Pick<DaiAlignStore, 'onEpisodeFinal' | 'forgetEditions' | 'forgetAligned'>;

export function createAdTimesStore(
  get: () => AdTimesStoreState,
  set: (patch: Partial<AdTimesMaps>) => void,
  resolve: ResolveAdTimesEpisode,
  alignment?: AdTimesAlignment
): AdTimesStore {
  /** What each episode holds, once this session put or loaded it; else the maps tell (`heldOf`). */
  const heldByKey = new Map<string, HeldAdTimes>();
  /** The anchors and track of older times given to the alignment: each poll brings them again. */
  const olderEditions = new Map<string, string>();

  /** An entry this session did not put was saved by an earlier one, as final for good. */
  const heldOf = (episodeKey: string): HeldAdTimes =>
    heldByKey.get(episodeKey) ?? (holdsEpisodeAdTimes(get(), episodeKey) ? 'final' : 'none');

  /** An exact final fits one file: the episode's own ad times and state stay for a stream. */
  const putExact = async (u: AdTimesUpdate, updatedAt?: number): Promise<NoteAdSegment[]> => {
    const patch = withAdTimes(get(), u, false);
    if (patch) set(patch);
    await saveFinal(u, updatedAt);
    return u.adSegments;
  };

  /** Older times' anchors and track, once: they align a download while a search may run. */
  const alignOlder = (u: AdTimesUpdate) => {
    const edition = `${u.daiAnchors?.id ?? ''}|${u.daiTrack?.sha256 ?? ''}|${u.daiTrack?.timelineDigest ?? ''}`;
    if (olderEditions.get(u.episodeKey) === edition) return;
    olderEditions.set(u.episodeKey, edition);
    alignment?.onEpisodeFinal(u);
  };

  /** A final for good: older times' alignment work ends; with no ads, what it found goes too. */
  const alignFinal = (u: AdTimesUpdate, clearsOlder: boolean) => {
    if (clearsOlder) alignment?.forgetAligned(u.episodeKey);
    else if (olderEditions.has(u.episodeKey)) alignment?.forgetEditions(u.episodeKey);
    olderEditions.delete(u.episodeKey);
    // An ad-free final too: a listener's own cut may still carry inserted ads.
    alignment?.onEpisodeFinal(u);
  };

  /** The episode's own times stay; the answer's anchors are used when they fit those times. */
  const keepHeld = (u: AdTimesUpdate, held: HeldAdTimes): NoteAdSegment[] => {
    const maySupersede = heldByKey.get(u.episodeKey) === 'final';
    if (hasAds(u) && (held === 'renewing' || (!maySupersede && sameHeldTimes(get(), u)))) alignOlder(u);
    return get().adSegmentsByKey[u.episodeKey] ?? [];
  };

  /**
   * Maps, alignment and the write to disk all start here with no await between, so two answers
   * for one episode never mix: the later call wins everywhere.
   */
  const put = async (update: AdTimesUpdate, updatedAt?: number): Promise<NoteAdSegment[]> => {
    const u = normalized(update);
    if (!u.partial && isValidAudioHash(u.audioHash)) return putExact(u, updatedAt);
    if (!u.episodeKey) return [];
    const held = heldOf(u.episodeKey);
    if (keepsHeldTimes(get(), u, held)) return keepHeld(u, held);
    const plan = planAdTimesUpdate(u, held === 'final' || held === 'renewing');
    if (!plan.apply) return [];
    const endsRenewal = held === 'renewing' && !u.redo;
    const patch = withAdTimes(get(), u, held === 'partial' || endsRenewal);
    if (patch) set(patch);
    heldByKey.set(u.episodeKey, u.partial ? 'partial' : u.redo ? 'renewing' : 'final');
    const clearsOlder = endsRenewal && !hasAds(u);
    if (u.redo) alignOlder(u);
    else if (!u.partial) alignFinal(u, clearsOlder);
    if (clearsOlder) await NotesStorage.deleteEpisodeAdSegments(u.episodeKey).catch(() => {});
    else if (plan.persist) await saveFinal(u, updatedAt);
    return patch ? u.adSegments : [];
  };

  const holdsFinal = (episodeKey: string, episode: AdTimesEpisode): boolean => {
    const s = get();
    const note = s.notesByKey[episodeKey];
    return holdsFinalAdTimes(s, {
      held: heldOf(episodeKey),
      audioHash: s.episodeAudioHashByKey[episodeKey],
      hasLocalFile: Boolean(episode.hasLocalFile),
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
    isRenewal: (episodeKey) => heldOf(episodeKey) === 'renewing',
    apply: (update) => {
      void put(update);
    },
    isAudience: (episodeIds) => isAudienceNow(episodeIds, resolve),
  });

  const renew = (episodeKeys: readonly string[]) => episodeKeys.forEach((key) => heldByKey.set(key, 'renewing'));

  return { service, put, renew, holdsPartial: (episodeKey) => heldOf(episodeKey) === 'partial' };
}

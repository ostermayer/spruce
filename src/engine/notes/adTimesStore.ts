/**
 * The notes store's side of free ad times: the real network, clock and player for
 * `createAdTimesService`, and `put`, the one way ad times enter the maps the player reads on
 * every tick (`exactAdSegmentsByAudioHash`, `adSegmentsByKey` with `adDurationSecByKey`).
 * A final is saved in `ad_timestamps_cache` as before; a partial stays in memory.
 */

import { AppState } from 'react-native';
import { usePineStore } from '../../store/usePineStore';
import { resolveEffectivePlaybackRules } from '../downloads/retentionRules';
import { AdTimesMaps, AdTimesUpdate, holdsEpisodeAdTimes, holdsFinalAdTimes, planAdTimesUpdate, withAdTimes } from './adTimesMaps';
import { isAdPollAudience } from './adTimesPolling';
import { AdTimesService, createAdTimesService } from './adTimesService';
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
  /** Whether the episode's own entry holds a partial (the first minutes only). */
  holdsPartial(episodeKey: string): boolean;
}

/** Whether someone is about to hear one of these episodes now, as the player store says. */
function isAudienceNow(episodeIds: ReadonlySet<string>): boolean {
  const st = usePineStore.getState();
  const appInBackground = AppState.currentState === 'background';
  const nextEpisodeId = st.playback.queueEpisodeIds[0];
  for (const episodeId of episodeIds) {
    const episode = st.episodes.find((e) => e.id === episodeId);
    if (!episode) continue;
    const podcast = st.podcasts.find((p) => p.id === episode.podcastId);
    const rules = resolveEffectivePlaybackRules(podcast, st.settings, episode.mediaType);
    const heard = isAdPollAudience({
      episodeId,
      currentEpisodeId: st.playback.currentEpisodeId,
      isPlaying: st.playback.isPlaying,
      downloading: episode.downloadStatus === 'downloading',
      nextEpisodeId,
      appInBackground,
      smartSkipOn: rules.smartSkipMode !== 'off',
    });
    if (heard) return true;
  }
  return false;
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

export function createAdTimesStore(get: () => AdTimesStoreState, set: (patch: Partial<AdTimesMaps>) => void): AdTimesStore {
  const partialKeys = new Set<string>();

  const put = async (update: AdTimesUpdate, updatedAt?: number): Promise<NoteAdSegment[]> => {
    const u = normalized(update);
    const exact = !u.partial && isValidAudioHash(u.audioHash);
    if (!exact && !u.episodeKey) return [];
    const heldPartial = partialKeys.has(u.episodeKey);
    const plan = planAdTimesUpdate(u, { present: holdsEpisodeAdTimes(get(), u.episodeKey), partial: heldPartial });
    if (!plan.apply) return [];
    if (u.partial) partialKeys.add(u.episodeKey);
    else partialKeys.delete(u.episodeKey);
    // Computed and set with no await between: nothing else can change the maps meanwhile.
    const patch = withAdTimes(get(), u, heldPartial);
    if (patch) set(patch);
    if (plan.persist) await saveFinal(u, updatedAt);
    return exact || patch ? u.adSegments : [];
  };

  const holdsFinal = (episodeKey: string): boolean => {
    const s = get();
    const note = s.notesByKey[episodeKey];
    return holdsFinalAdTimes(s, {
      episodeKey,
      audioHash: s.episodeAudioHashByKey[episodeKey],
      heldPartial: partialKeys.has(episodeKey),
      noteHasAdTimes: Boolean(note?.adSegments?.length || note?.possibleAdSegments?.length),
    });
  };

  const service = createAdTimesService({
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    request: (payload) => requestAdTimestampsApi({ payload }),
    lookup: async (episodeKey) => {
      // The downloaded file's hash, when known: an exact match then fits that file alone.
      const audioHash = get().episodeAudioHashByKey[episodeKey];
      const result = await lookupAdTimestampsApi({ episodeKey, audioHash });
      return { result, ...(audioHash ? { audioHash } : {}) };
    },
    holdsFinal,
    apply: (update) => {
      void put(update);
    },
    isAudience: isAudienceNow,
  });

  return { service, put, holdsPartial: (episodeKey) => partialKeys.has(episodeKey) };
}

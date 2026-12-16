/**
 * The notes store's side of DAI alignment (ADR-047): the real decoder, storage, clock and app
 * state for `createDaiAlignService`, and the one way aligned ad times enter the player's exact
 * maps. An aligned file's times are exact for that file, as a server audio-hash match is; a
 * server match for the same file stays.
 */

import { AppState } from 'react-native';
import { fingerprintWindow, isAudioAlignAvailable } from '../../../modules/spruce-audio-align';
import { usePineStore } from '../../store/usePineStore';
import { DAI_SEARCH_PHASES, decodedWindowFrom } from '../playback/daiSearch';
import { AdTimesMaps, AdTimesUpdate, alignedAdTimesPatch } from './adTimesMaps';
import { createDaiAlignService, DaiAlignService } from './daiAlignService';
import { DaiAlignmentRecord } from './daiAlignmentRows';
import { isValidAudioHash, isValidEpisodeKey, NoteAdSegment } from './notesModel';
import { NotesStorage } from './notesStorage';

export interface DaiAlignStore {
  service: DaiAlignService;
  /** A lookup hashed this downloaded file of the episode (at download end, or as it plays). */
  noteLocalFile(input: { episodeKey: string; episodeId?: string; localFilePath?: string; audioHash?: string }): void;
  /** An episode final went into the maps: its anchors, when it came with them. */
  onEpisodeFinal(update: AdTimesUpdate): void;
  /** Puts every kept aligned file's ad times in the maps, once at launch (nothing runs then). */
  loadAtLaunch(): Promise<void>;
}

/** The file is still the episode's download (not deleted, not replaced). */
function isStillLocal(file: { episodeId: string; fileUri: string }): boolean {
  const episode = usePineStore.getState().episodes.find((e) => e.id === file.episodeId);
  return episode?.downloadStatus === 'downloaded' && episode.localFileUri === file.fileUri;
}

/** Not suspended: in the foreground, or playing in the background. */
function mayRun(): boolean {
  return AppState.currentState !== 'background' || usePineStore.getState().playback.isPlaying;
}

export function createDaiAlignStore(get: () => AdTimesMaps, set: (patch: Partial<AdTimesMaps>) => void): DaiAlignStore {
  /** The entries this store put in the exact map: any other entry there is the server's. */
  const aligned = new Map<string, NoteAdSegment[]>();

  const patchFor = (maps: AdTimesMaps, record: DaiAlignmentRecord) => {
    const current = maps.exactAdSegmentsByAudioHash[record.audioHash];
    const serverExact = current !== undefined && current !== aligned.get(record.audioHash);
    return alignedAdTimesPatch(maps, record, serverExact);
  };

  const apply = (record: DaiAlignmentRecord) => {
    const patch = patchFor(get(), record);
    if (!patch) return;
    set(patch);
    aligned.set(record.audioHash, record.adSegments);
  };

  const service = createDaiAlignService({
    now: () => Date.now(),
    available: isAudioAlignAvailable,
    decode: async (fileUri, startSec, durationSec) =>
      decodedWindowFrom(await fingerprintWindow(fileUri, startSec, durationSec, DAI_SEARCH_PHASES)),
    load: (episodeKey, audioHash) => NotesStorage.loadDaiAlignment(episodeKey, audioHash),
    save: (record) => NotesStorage.saveDaiAlignment(record),
    apply,
    isStillLocal,
    mayRun,
  });

  return {
    service,
    noteLocalFile(input) {
      const { episodeKey, episodeId, localFilePath, audioHash } = input;
      if (!episodeId || !localFilePath || !isValidAudioHash(audioHash) || !isValidEpisodeKey(episodeKey)) return;
      service.noteFile({ episodeKey, episodeId, fileUri: localFilePath, audioHash });
    },
    onEpisodeFinal(update) {
      if (!update.daiAnchors || update.partial || update.audioHash) return;
      service.noteEdition({
        episodeKey: update.episodeKey,
        anchors: update.daiAnchors,
        serverAds: { adSegments: update.adSegments, possibleAdSegments: update.possibleAdSegments },
      });
    },
    async loadAtLaunch() {
      const records = await NotesStorage.loadAlignedDaiAlignments().catch(() => [] as DaiAlignmentRecord[]);
      let maps = get();
      let changed = false;
      for (const record of records) {
        // One aligned this session is newer than the kept one.
        if (aligned.has(record.audioHash)) continue;
        const patch = patchFor(maps, record);
        if (!patch) continue;
        maps = { ...maps, ...patch };
        aligned.set(record.audioHash, record.adSegments);
        changed = true;
      }
      if (changed) {
        set({
          exactAdSegmentsByAudioHash: maps.exactAdSegmentsByAudioHash,
          exactPossibleAdSegmentsByAudioHash: maps.exactPossibleAdSegmentsByAudioHash,
        });
      }
    },
  };
}

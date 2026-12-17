/**
 * The notes store's side of DAI alignment (ADR-049): the real decoder, hashing, storage, clock and
 * app state for `createDaiAlignService`, and the one way aligned ad times enter the player's maps.
 * Aligned times are kept by the file's content hash (SHA-256 of every byte), apart from the
 * server's exact matches, and the player uses them only while the download whose content hash was
 * found (`episodeContentHashById`, with that download's time) plays: a deleted or replaced
 * download never takes the times of the one before, even before its own hash is found.
 */

import { AppState } from 'react-native';
import {
  cancelFingerprinting,
  fileContentHash,
  fingerprintWindow,
  isAudioAlignAvailable,
  releaseDecoder,
} from '../../../modules/spruce-audio-align';
import { usePineStore } from '../../store/usePineStore';
import { DAI_SEARCH_PHASES, decodedWindowFrom } from '../playback/daiSearch';
import { AdTimesUpdate } from './adTimesMaps';
import { DownloadContentHash } from '../playback/smartSkip';
import { createDaiAlignService, DaiAlignService } from './daiAlignService';
import { AlignedAdTimes, DaiAlignmentRecord, withAlignedRecords } from './daiAlignmentRows';
import { isValidEpisodeKey } from './notesModel';
import { NotesStorage } from './notesStorage';

/** The notes store's DAI state: aligned times by content hash, and each download's content hash. */
export interface DaiAlignState extends AlignedAdTimes {
  episodeContentHashById: Record<string, DownloadContentHash>;
}

export interface DaiAlignStore {
  service: DaiAlignService;
  /**
   * The episode's downloaded file is about to be used (download end, or play): its content hash
   * is found again first, so a replaced file never takes the times of the one before.
   */
  noteLocalFile(input: { episodeKey: string; episodeId?: string; localFilePath?: string }): Promise<void>;
  /** An episode final went into the maps: its anchors, when it came with them. */
  onEpisodeFinal(update: AdTimesUpdate): void;
}

const CONTENT_HASH_RE = /^[0-9a-f]{64}$/;

const downloadOf = (episodeId: string) => usePineStore.getState().episodes.find((e) => e.id === episodeId);

/** The file is still the episode's download (not deleted, not replaced at another address). */
function isStillLocal(file: { episodeId: string; fileUri: string }): boolean {
  const episode = downloadOf(file.episodeId);
  return episode?.downloadStatus === 'downloaded' && episode.localFileUri === file.fileUri;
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
  const apply = (record: DaiAlignmentRecord) => set(withAlignedRecords(get(), [record]));

  const service = createDaiAlignService({
    now: () => Date.now(),
    available: isAudioAlignAvailable,
    decode: async (fileUri, startSec, durationSec, deadlineMs) =>
      decodedWindowFrom(await fingerprintWindow(fileUri, startSec, durationSec, DAI_SEARCH_PHASES, deadlineMs)),
    contentHash: contentHashOf,
    load: (episodeKey, contentHash) => NotesStorage.loadDaiAlignment(episodeKey, contentHash),
    save: (record) => NotesStorage.saveDaiAlignment(record),
    apply,
    isStillLocal,
    mayRun,
    releaseDecoder,
    abandonDecode: cancelFingerprinting,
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

  return {
    service,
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
      service.noteFile({ episodeKey, episodeId, fileUri: localFilePath, contentHash });
    },
    onEpisodeFinal(update) {
      if (!update.daiAnchors || update.partial || update.audioHash) return;
      service.noteEdition({
        episodeKey: update.episodeKey,
        anchors: update.daiAnchors,
        serverAds: { adSegments: update.adSegments, possibleAdSegments: update.possibleAdSegments },
        ...(update.durationSec !== undefined ? { serverDurationSec: update.durationSec } : {}),
      });
    },
  };
}

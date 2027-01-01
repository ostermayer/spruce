/**
 * Pine Notes — Runtime Orchestrator, Reactive Store, Markdown Exporter,
 * Missed-Episode Backfill Engine, and Player / MP3 Redownload Bridge.
 *
 * Strictly zero user-account / listening-history tracking:
 *  - Only sends anonymous `Authorization: Bearer pine_...` + `episodeKey` (and
 *    `mediaUrl` on cache miss; a private feed's link too, unless skipPrivateFeeds is on) when user has positive credits.
 *  - Automatic notes are opt-in. At `$0.00` balance nothing is queued for a listened
 *    episode; a manual capture without credits is kept locally (`pending_backfill`) with
 *    ZERO server requests and offered for backfill with its exact cost after a top-up.
 *  - Bookmark <-> Note/Transcript correlation runs 100% on-device.
 */

import { AccessibilityInfo, AppState, Clipboard, Linking, Platform, Share } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { create, useStore } from 'zustand';
import * as StoreKit from '../../../modules/spruce-storekit';
import * as PlayBilling from '../../../modules/spruce-play-billing';
import { Episode, EpisodeBookmark, Podcast, SmartSkipMode } from '../../models/types';
import {
  beginListenerTap,
  canSeekCurrentInPlace,
  getMeasuredDurationMs,
  getPlaybackGeneration,
  getPlayIntentMark,
  isPlayIntentCurrent,
  ListenerTap,
  noListenerActionSince,
  PlayIntentMark,
  usePineStore,
} from '../../store/usePineStore';
import { findEpisodeById, findPodcastById } from '../library/lookupIndex';
import { currentEpisodeTap } from '../playback/pendingPlays';
import { keptQueueFor } from '../playback/queueSelection';
import { resolveEpisodeArtwork } from '../utils/artwork';
import {
  ARCHIVED_COPY_CAPTURE_NOTICE,
  PRIVATE_FEED_CAPTURE_NOTICE,
  getNotesCaptureBlock,
  hasJobInFlight,
  NotesCaptureBlock,
  NotesCaptureCandidate,
  opensNoteAsIs,
} from './noteCapture';
import { buildArchiveStoreInput, isPrivateEpisodeCapture, queueNoteKeys, withPrivateSource } from './captureKeys';
import { findCopyBeforeArchiving, LibraryCapture } from './captureArchiveMatch';
import {
  backfillEstimateInput,
  captureInputForStoredNote,
  fallbackNoteMediaUrl,
  recapturedNote,
} from './storedNoteCapture';
import { runCaptureServerStep } from './captureServerStep';
import { libraryResolverCache, NoteLibraryResolver } from './noteLibraryMatch';
import { buildClipQuoteShareMessage, resolveExportMarkdown } from './noteSharing';
import { keepLocalArchiveDetails } from './archiveShows';
import { archiveLibrary } from './archiveLibrary';
import { captureEpisodeKey, libraryEpisodeKey } from './archiveIdentity';
import { AppStoreCreditsState, AppStoreKit, createAppStoreService, OtherPayment } from './appStoreService';
import { nominalCreditUsd, StoreProvider, WalletUnreadError } from './appStorePurchases';
import {
  AdTimestampsLookupResult,
  applyServerNoteToLocal,
  archiveEpisodeApi,
  ArchivedEpisodeItem,
  ArchiveListResponse,
  ArchivePreferences,
  BackfillEpisodeInput,
  BackfillEstimateResult,
  BookmarkLike,
  canonicalizeUrlWithoutQuery,
  checkNotesHealthApi,
  createLocalEpisodeNoteStub,
  createNotesWalletApi,
  createTopupInvoiceApi,
  DEFAULT_ARCHIVE_PREFERENCES,
  DEFAULT_NOTES_PREFERENCES,
  EMPTY_NOTES_WALLET,
  EpisodeNote,
  estimateBackfillApi,
  estimateBackfillLocally,
  exchangeIapTopupApi,
  feedSubscriptionIdentity,
  formatTimestampSec,
  generateBulkMarkdownDigest,
  getArchiveDownloadUrlApi,
  getNotesApiUrl,
  getNotesWalletBalanceApi,
  hasUsableCredits,
  HybridSearchResult,
  isOlderPaidInstall,
  isPodcastExcludedFromNotes,
  isPrivateEpisodeForNotes,
  isPrivateNoteSource,
  isRefundedTopupError,
  isRetryableNotesError,
  isTransientAutoCaptureError,
  isValidAudioHash,
  listArchivedEpisodesApi,
  lookupAdTimestampsApi,
  lookupEpisodeNoteApi,
  microsToUsd,
  normalizeCreditKey,
  normalizeExcludedFeedUrls,
  NoteAdSegment,
  NoteAudioClip,
  NOTES_CLIP_TIMEOUT_MS,
  NOTES_JOB_POLL_BACKOFF_MS,
  nextNotesJobPollDelayMs,
  NotesApiError,
  NotesPreferences,
  NotesWalletState,
  PersonalNote,
  pollNoteJobApi,
  pollTopupInvoiceStatusApi,
  queueEpisodeNoteApi,
  removeArchivedEpisodeApi,
  searchNotesHybridPure,
  ServerNoteContent,
  resolveStoredNotesPreferences,
  shouldAutoQueueEpisodeForNotes,
  toggleExcludedFeedUrl,
  TopupInvoice,
  TopupStatusResult,
  validateClipWindow,
} from './notesModel';
import {
  computeLocalFileAudioHash,
  ensureNoteMarkdownFile,
  findMissedCreditKey,
  moveLegacyNoteFiles,
  NotesStorage,
  PendingTopupRecord,
  syncAllReadyNotesToMarkdownFiles,
  writeNoteMarkdownFile,
} from './notesStorage';
import { noteFileName, splitNotePath } from './noteFilePaths';
import { fromArchive, isPrivatePersonalNote, withNotePrivacy } from './notePrivacy';
import { renderPersonalOnlyMarkdown } from './personalNotes';
import { isPublicWebMediaUrl } from '../utils/mediaAccess';
import { ArchiveLinkResult, archiveLinkFailure } from './archiveLink';
import { walletEpoch } from './walletEpoch';
import { archiveWalletTag, itemsForWallet } from './walletTag';
import { isFinalUnpaidTopup, mayStopPolling, TopupReconcile } from './pendingTopups';
import { ReplacementRisk, replacementRiskToConfirm } from './creditsDisplay';
import { CreditTopupRecord } from './spending';
import { classifyLookup } from './adTimesMaps';
import { adAudienceChanged } from './adTimesPolling';
import { AdTimesEpisode } from './adTimesService';
import { createAdTimesStore } from './adTimesStore';
import { createDaiAlignStore } from './daiAlignStore';
import { DAI_TIER_B_ENABLED, DAI_TRACK_V2_ENABLED } from './daiFlags';
import { AnyDaiAlignmentRecord, DaiShowRunSpan, withAlignedRecords } from './daiAlignmentRows';
import type { DownloadContentHash } from '../playback/smartSkip';
import { isArchivePlaybackEpisode } from './archivePlayback';
import { resolveEffectivePlaybackRules } from '../downloads/retentionRules';

export * from './notesModel';
export {
  computeLocalFileAudioHash,
  ensureNoteMarkdownFile,
  getPineNotesDirectory,
  loadPersistedCreditKey,
  moveLegacyNoteFiles,
  NotesStorage,
  PINE_NOTES_DIR_NAME,
  savePersistedCreditKey,
  syncAllReadyNotesToMarkdownFiles,
  writeNoteMarkdownFile,
} from './notesStorage';
export type { PendingTopupRecord } from './notesStorage';

export interface EpisodeCaptureInput {
  episodeId?: string;
  podcastId?: string;
  podcastTitle: string;
  episodeTitle: string;
  artworkUrl?: string;
  feedUrl: string;
  episodeGuid: string;
  mediaUrl: string;
  transcriptUrl?: string;
  publishedAt?: number;
  listenedAt?: number;
  durationSec?: number;
  username?: string;
  hasPassword?: boolean;
  isImportedMedia?: boolean;
  /** A stored note's record that its feed was private (Retry, backfill). */
  isPrivateFeed?: boolean;
  /** A stored note's private source (`withPrivateSource`; Retry, backfill). */
  privateSourceHash?: string;
  /**
   * A stored note's current library link, refused only for the key `/queue` sends (Retry,
   * backfill; `captureInputForStoredNote`): tried after a definite `/lookup` miss.
   */
  fallbackMediaUrl?: string;
  /** Optional local downloaded audio file path for O(1) DAI audio fingerprint hashing. */
  localFilePath?: string;
  /** Optional pre-computed 64-char hex audio fingerprint hash. */
  audioHash?: string;
}

/**
 * Convenience converter for `usePineStore` episodes & podcasts.
 */
export function buildCaptureInputFromStoreEpisode(
  episode: Episode,
  podcast?: Podcast
): EpisodeCaptureInput {
  return {
    episodeId: episode.id,
    podcastId: episode.podcastId,
    podcastTitle: podcast?.title || 'Unknown Podcast',
    episodeTitle: episode.title,
    artworkUrl: resolveEpisodeArtwork(episode, podcast),
    feedUrl: podcast?.feedUrl || '',
    episodeGuid: episode.guid || episode.id,
    mediaUrl: episode.mediaUrl,
    transcriptUrl: episode.transcriptUrl,
    publishedAt: episode.pubDate || episode.addedAt || 0,
    listenedAt: episode.playedAt || Date.now(),
    durationSec: episode.durationMs > 0 ? Math.round(episode.durationMs / 1000) : 0,
    username: podcast?.settings.username,
    hasPassword: podcast?.settings.hasPassword,
    isImportedMedia: podcast?.isImportedMedia,
  };
}

/**
 * A library episode as free ad times read it now: its show's Smart Skip mode, its feed's own
 * GUID (never the local ID that stands in for a missing one elsewhere), and whether it has its
 * file. Null for an episode gone from the library or a session-only archive stream.
 */
export function adTimesEpisodeFor(episodeId: string): (EpisodeCaptureInput & AdTimesEpisode) | null {
  const st = usePineStore.getState();
  const episode = findEpisodeById(st.episodes, episodeId);
  if (!episode || isArchivePlaybackEpisode(episode)) return null;
  const podcast = findPodcastById(st.podcasts, episode.podcastId);
  const { smartSkipMode } = resolveEffectivePlaybackRules(podcast, st.settings, episode.mediaType);
  return {
    ...buildCaptureInputFromStoreEpisode(episode, podcast),
    episodeId,
    episodeGuid: episode.guid ?? '',
    smartSkipMode,
    hasLocalFile: episode.downloadStatus === 'downloaded',
  };
}

function sortNotesList(notes: EpisodeNote[]): EpisodeNote[] {
  return [...notes].sort((a, b) => {
    const tB = b.listenedAt || b.publishedAt || b.createdAt;
    const tA = a.listenedAt || a.publishedAt || a.createdAt;
    return tB - tA;
  });
}

function indexNotesByKey(notes: EpisodeNote[]): Record<string, EpisodeNote> {
  const map: Record<string, EpisodeNote> = {};
  for (const n of notes) {
    map[n.episodeKey] = n;
  }
  return map;
}

function upsertInList(list: EpisodeNote[], updated: EpisodeNote): EpisodeNote[] {
  const idx = list.findIndex((n) => n.episodeKey === updated.episodeKey);
  if (idx >= 0) {
    const next = [...list];
    next[idx] = updated;
    return sortNotesList(next);
  }
  return sortNotesList([updated, ...list]);
}

function notesSlice(notes: EpisodeNote[]): {
  notes: EpisodeNote[];
  notesByKey: Record<string, EpisodeNote>;
} {
  return {
    notes,
    notesByKey: indexNotesByKey(notes),
  };
}

// ---------------------------------------------------------------------------
// On-Device Bookmark & Library Episode Correlation Helpers
// ---------------------------------------------------------------------------

type LibraryNoteResolver = NoteLibraryResolver<Episode, Podcast>;

/**
 * The library as it is now, matched to stored notes. One resolver serves every note until a
 * feed refresh or a show edit replaces the store's episodes or shows, so a long run reads each
 * library address once yet never matches a note to a library that has since changed.
 */
const currentLibraryResolver: () => LibraryNoteResolver = libraryResolverCache(() => usePineStore.getState());

/**
 * Locates the matching Pine library `{ episode, podcast }` for an `EpisodeNote`
 * using local `episodeId`, an episode downloaded back from the Archive (its note's key),
 * canonical `(feedUrl + guid)`, or canonical `mediaUrl` (`libraryNoteResolver`).
 * The library is indexed once while it is unchanged (`currentLibraryResolver`).
 */
export function findLibraryEpisodeForNote(
  note: EpisodeNote,
  resolve: LibraryNoteResolver = currentLibraryResolver()
): {
  episode?: Episode;
  podcast?: Podcast;
} {
  return resolve.match(note);
}

/**
 * The note's own subscription and that show's episode of the note, never a show that only
 * shares its audio address: what a Share Link may take a feed, guid or recipients from.
 */
export function findOwnLibraryEpisodeForNote(
  note: EpisodeNote,
  resolve: LibraryNoteResolver = currentLibraryResolver()
): {
  episode?: Episode;
  podcast?: Podcast;
} {
  return resolve.ownSubscription(note);
}

/**
 * Returns the user's saved on-device bookmarks for an `EpisodeNote` (strictly local!).
 */
export function getBookmarksForNote(note: EpisodeNote): EpisodeBookmark[] {
  const { episode } = findLibraryEpisodeForNote(note);
  return episode?.bookmarks ?? [];
}

/**
 * Builds a map of `episodeKey -> BookmarkLike[]` purely on-device for local search
 * indexing and bulk Markdown export.
 */
export function collectEpisodeBookmarksMap(): Record<string, BookmarkLike[]> {
  const state = usePineStore.getState();
  const podcastsById = new Map(state.podcasts.map((p) => [p.id, p]));
  const map: Record<string, BookmarkLike[]> = {};

  for (const ep of state.episodes) {
    if (!ep.bookmarks || ep.bookmarks.length === 0) continue;
    const key = libraryEpisodeKey(ep, podcastsById.get(ep.podcastId));
    map[key] = ep.bookmarks;
  }
  return map;
}

// ---------------------------------------------------------------------------
// Direct Play / Jump-to-Timestamp / Redownload MP3 Bridge
// ---------------------------------------------------------------------------

export interface PlayOrRedownloadResult {
  action:
    | 'played'
    | 'downloaded'
    | 'already_downloaded'
    | 'opened_stream_url'
    | 'private_link_refused'
    | 'needs_resubscribe'
    /** The listener started something else while this waited: nothing was played. */
    | 'superseded';
  episodeId?: string;
  message?: string;
}

export const PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE =
  "This episode isn't available in Spruce right now. Spruce won't open private audio links in an external browser so your subscriber link stays out of browser history. Re-subscribe to the private feed in Spruce (with your login if needed), or play or download an archived copy from More → Archive.";

function privateExternalOpenRefusedMessage(subscribed: boolean): string {
  if (subscribed) {
    return "This episode is no longer in your private feed. Spruce won't open private audio links in an external browser so your subscriber link stays out of browser history. If you archived a copy, play or download it from More → Archive in Spruce.";
  }
  return PRIVATE_EXTERNAL_OPEN_REFUSED_MESSAGE;
}

interface NotePlayOptions {
  mode: 'play' | 'download';
  startPositionSec?: number;
  /** A Notes clip's end, installed by the play request itself so it stays with its episode. */
  clipEndMs?: number;
  bypassWifiCheck?: boolean;
  allowResubscribe?: boolean;
}

/**
 * Plays an episode at an exact timestamp (or redownloads its MP3) straight from a
 * Pine Note or Search Result — even if the MP3 was deleted or the show was
 * unsubscribed a year ago!
 */
export async function playOrRedownloadFromNote(
  note: EpisodeNote,
  options: NotePlayOptions
): Promise<PlayOrRedownloadResult> {
  // A play tap counts at once and holds the pending-play slot until its request starts, so
  // a completion during the feed refresh, or one that starts before the request, yields.
  const tap = options.mode === 'play' ? beginListenerTap() : null;
  try {
    return await findAndPlayNote(note, options, tap);
  } finally {
    tap?.release();
  }
}

async function findAndPlayNote(
  note: EpisodeNote,
  options: NotePlayOptions,
  tap: ListenerTap | null
): Promise<PlayOrRedownloadResult> {
  const store = usePineStore.getState();
  // Anything the listener starts while a feed refresh runs wins over this note's play.
  const intent = tap?.intent ?? getPlayIntentMark();
  let { episode, podcast } = findLibraryEpisodeForNote(note);
  // Hidden shows can resolve saved episodes, but a refresh cannot insert a missing one.
  if (!episode && podcast?.notSubscribed) podcast = undefined;

  // If the show is subscribed but the episode isn't currently loaded, refresh feed once
  if (!episode && podcast && !podcast.isImportedMedia) {
    try {
      await store.refreshPodcast(podcast.id, true);
      const afterRefresh = findLibraryEpisodeForNote(note);
      episode = afterRefresh.episode;
      podcast = afterRefresh.podcast;
    } catch {
      // Proceed to fallback below
    }
  }

  // If unsubscribed and caller allowed re-subscribing, re-add the RSS feed to recover episode
  if (
    !episode &&
    !podcast &&
    note.feedUrl &&
    /^https?:\/\//i.test(note.feedUrl) &&
    options.allowResubscribe
  ) {
    try {
      await store.subscribeToFeed(note.feedUrl, undefined, {
        fallbackArtworkUrl: note.artworkUrl,
      });
      const afterSub = findLibraryEpisodeForNote(note);
      episode = afterSub.episode;
      podcast = afterSub.podcast;
    } catch {
      // Proceed to direct audio URL fallback below
    }
  }

  if (episode) {
    const startMs =
      options.startPositionSec !== undefined &&
      Number.isFinite(options.startPositionSec) &&
      options.startPositionSec >= 0
        ? Math.round(options.startPositionSec * 1000)
        : undefined;

    if (options.mode === 'download') {
      if (episode.downloadStatus === 'downloaded') {
        return { action: 'already_downloaded', episodeId: episode.id };
      }
      await store.downloadEpisode(episode.id, {
        automatic: false,
        bypassWifiCheck: options.bypassWifiCheck,
      });
      return { action: 'downloaded', episodeId: episode.id };
    }

    if (!isPlayIntentCurrent(intent)) return { action: 'superseded', episodeId: episode.id };
    const playing = playNoteEpisode(episode.id, startMs, options.clipEndMs, intent);
    // Its request (or seek) has started: from here on the pending-play slot tracks it.
    tap?.release();
    const played = await playing;
    return { action: played ? 'played' : 'superseded', episodeId: episode.id };
  }

  // Episode not in library (e.g., feed unsubscribed and allowResubscribe not yet confirmed)
  if (
    !podcast &&
    note.feedUrl &&
    /^https?:\/\//i.test(note.feedUrl) &&
    !options.allowResubscribe
  ) {
    return {
      action: 'needs_resubscribe',
      message: !mayOpenOutside(note)
        ? `Re-subscribe to "${note.podcastTitle}" to ${
            options.mode === 'download' ? 'download' : 'play'
          } this episode in Spruce. Private feed links are not opened outside Spruce.`
        : `Re-subscribe to "${note.podcastTitle}" to redownload & play this episode in Spruce, or stream the original audio URL directly.`,
    };
  }

  // Last-resort fallback: episode aged off the RSS feed, open stored enclosure URL directly!
  if (note.mediaUrl && /^https?:\/\//i.test(note.mediaUrl)) {
    // Not over something the listener started while the feed refreshed.
    if (!isPlayIntentCurrent(intent)) return { action: 'superseded' };
    if (!mayOpenOutside(note)) {
      return {
        action: 'private_link_refused',
        message: privateExternalOpenRefusedMessage(Boolean(podcast)),
      };
    }
    await Linking.openURL(note.mediaUrl);
    return {
      action: 'opened_stream_url',
      message: 'Opened original audio URL directly (episode is no longer listed in the RSS feed).',
    };
  }

  throw new Error('Original episode audio URL is unavailable.');
}

/**
 * Plays a library episode from a note. The current episode, playing or paused, seeks there
 * and plays on while the player holds it with nothing loading, so its media variant stays;
 * with no time to go to (a link's time past the end, the measured end included) it plays on
 * where it is. Before the player has measured it, the tap loads it (`currentEpisodeTap`).
 * Anything else loads the episode: a cold-restored current one, one whose player a dropped
 * load cleared, or one an advance is replacing (its newer request drops that advance), so
 * the clip end commits with the load itself. An episode already in the queue keeps that queue,
 * as an Up Next tap does. False when a newer play or
 * listener action took over: a seek, pause or other action since the tap (`tapIntent`) drops
 * the load too, like a dropped advance.
 */
async function playNoteEpisode(
  episodeId: string,
  startMs: number | undefined,
  clipEndMs: number | undefined,
  tapIntent: PlayIntentMark
): Promise<boolean> {
  const store = usePineStore.getState();
  const live = store.playback;
  const tap = currentEpisodeTap({
    inPlace: live.currentEpisodeId === episodeId && canSeekCurrentInPlace(episodeId),
    measuredDurationMs: getMeasuredDurationMs(episodeId),
    startMs,
  });
  if (tap === 'resume') return resumeCurrentNoteEpisode();
  if (tap === 'seek' && startMs !== undefined) return seekCurrentNoteEpisode(episodeId, startMs, clipEndMs);
  // The current or a queued episode keeps the queue and the listener's queue edits.
  const sameQueue = keptQueueFor(live, episodeId);
  // Taken when the request counts itself, so only something newer counts.
  let mark: PlayIntentMark | null = null;
  let committed = false;
  await store.playEpisode(episodeId, {
    startPositionMs: startMs,
    clipEndMs,
    ...sameQueue,
    stillWanted: () => noListenerActionSince(tapIntent),
    onClaimed: () => { mark = getPlayIntentMark(); },
    onCommitted: () => { committed = true; },
  });
  if (!committed || mark === null || !isPlayIntentCurrent(mark)) return false;
  return usePineStore.getState().playback.currentEpisodeId === episodeId;
}

/**
 * Plays a library episode at `startMs` for a listener tap that waited on a slow step (a
 * shared clip link's feed refresh): the current episode seeks in place and keeps its queue,
 * as a Notes tap does. False when a newer play or listener action took over.
 */
export function playLibraryEpisodeAt(
  episodeId: string,
  startMs: number | undefined,
  tapIntent: PlayIntentMark
): Promise<boolean> {
  return playNoteEpisode(episodeId, startMs, undefined, tapIntent);
}

/** The current episode plays on where it is (a paused one resumes, with Resume-Back). */
async function resumeCurrentNoteEpisode(): Promise<boolean> {
  const store = usePineStore.getState();
  // A YouTube video playing inline stops; the podcast plays on from the video's place.
  store.stopInlineVideoHere();
  if (!store.playback.isPlaying) await store.togglePlayPause();
  return true;
}

/**
 * Seeks the current episode to a note and plays on, as base does. The clip end is bound to
 * this episode and item before any status from the new position is handled, so Skip Outro
 * never fires inside a clip that ends in the outro. It arms once the seek has landed, so a
 * status from before the seek cannot use it up. A seek that fails or is superseded leaves no
 * clip window behind, unless a newer clip replaced it.
 */
async function seekCurrentNoteEpisode(
  episodeId: string,
  startMs: number,
  clipEndMs: number | undefined
): Promise<boolean> {
  const store = usePineStore.getState();
  // A note's time is the podcast's: a YouTube video playing inline stops first, so the seek
  // and the clip end are podcast time (final check, Carbon F6).
  store.stopInlineVideoHere();
  const generation = getPlaybackGeneration();
  // The seek clears any older clip end and counts itself before its first await.
  const seek = store.seekToMs(startMs);
  const mark = getPlayIntentMark();
  const clip =
    clipEndMs === undefined ? null : store.setActiveClipEndMs(episodeId, clipEndMs, generation);
  const dropClip = () => {
    if (clip !== null) store.clearClipEnd(clip);
  };
  try {
    await seek;
    if (!isPlayIntentCurrent(mark)) {
      dropClip();
      return false;
    }
    // The seek landed: from now on any playing status at or past the clip end stops it.
    if (clip !== null) store.armClipEnd(episodeId, mark);
    // The note's or link's time exactly: Resume-Back would start it seconds early.
    if (!usePineStore.getState().playback.isPlaying) await store.resumeAtPosition();
    return true;
  } catch (err) {
    dropClip();
    throw err;
  }
}

/**
 * Plays an exact audio clip window (`[startSec..endSec]`) inside Pine's player. The play
 * request itself installs the clip end, bound to its episode, so playback pauses cleanly at
 * `endSec`. The clip playing now keeps its own end until the new play commits: a cancelled
 * resubscribe prompt changes nothing.
 */
export async function playClipFromNote(
  note: EpisodeNote,
  startSec: number,
  endSec: number,
  options?: { allowResubscribe?: boolean }
): Promise<PlayOrRedownloadResult> {
  const win = validateClipWindow(startSec, endSec, note.durationSec || undefined);
  if (!win) {
    throw new Error('Invalid audio clip timestamp range.');
  }

  return playOrRedownloadFromNote(note, {
    mode: 'play',
    startPositionSec: win.startSec,
    clipEndMs: win.endSec * 1000,
    allowResubscribe: options?.allowResubscribe,
  });
}

function sanitizeClipFilename(note: EpisodeNote, clip: NoteAudioClip): string {
  const clean = (s: string, max: number) =>
    s
      .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max)
      .trim();
  const base =
    clean(clip.title || note.episodeTitle, 48) ||
    `spruce-clip-${note.episodeKey.slice(0, 8)}`;
  const stamp = `${formatTimestampSec(clip.startSec)}-${formatTimestampSec(clip.endSec)}`.replace(
    /:/g,
    'm'
  );
  return `${base} (${stamp}).mp3`;
}

const PRIVATE_FEED_REASON = 'private_feed';

async function shareClipQuoteFallback(
  note: EpisodeNote,
  clip: NoteAudioClip,
  reason: string
): Promise<{ method: 'quote_fallback'; reason: string }> {
  await Share.share({
    title: clip.title || note.episodeTitle,
    message: buildClipQuoteShareMessage(note, clip, {
      includeAudioUrl: reason !== PRIVATE_FEED_REASON,
    }),
  });
  return { method: 'quote_fallback', reason };
}

function exportState() {
  const state = usePineNotesStore.getState();
  if (state.personalNotesLoadFailed) {
    throw new Error('Personal notes did not finish loading. Restart Spruce before exporting.');
  }
  return state;
}

function withLibraryPrivacy(note: EpisodeNote): EpisodeNote {
  const state = usePineNotesStore.getState();
  return withNotePrivacy(
    note, state.personalNotes[note.episodeKey], findOwnLibraryEpisodeForNote(note), state.notesByKey[note.episodeKey]
  );
}

function isPrivateSourceForSharing(note: EpisodeNote): boolean {
  return isPrivateNoteSource(withLibraryPrivacy(note));
}

/** The audio link may open outside Spruce: a public note, and by the rule clip links use, no access in it. */
function mayOpenOutside(note: EpisodeNote): boolean {
  return !isPrivateSourceForSharing(note) && isPublicWebMediaUrl(note.mediaUrl);
}

function persistNote(note: EpisodeNote): Promise<EpisodeNote> {
  const source = note.status === 'ready' ? withLibraryPrivacy(note) : note;
  return NotesStorage.upsertNote(source, undefined, usePineNotesStore.getState().personalNotesLoadFailed);
}

/**
 * A stored note as a capture input (Retry, backfill): its own subscription's saved login, and
 * that show's episode's current audio link, as a private feed's signed links expire (a link
 * that changes the key `/queue` sends comes as `fallbackMediaUrl`). Found as the note's own
 * subscription (`ownSubscription`), never the same show's other subscription.
 */
function captureInputFromNote(
  note: EpisodeNote,
  resolve: LibraryNoteResolver = currentLibraryResolver()
): EpisodeCaptureInput {
  const { episode, podcast } = resolve.ownSubscription(note);
  return captureInputForStoredNote(note, podcast, episode);
}

/**
 * A capture's library episode and show, matched to the Archive as the library's own rows are
 * (`findCopyBeforeArchiving`); undefined for an episode the library does not hold.
 */
function libraryCaptureOf(input: EpisodeCaptureInput): LibraryCapture | undefined {
  if (!input.episodeId) return undefined;
  const { episodes, podcasts } = usePineStore.getState();
  const episode = episodes.find((it) => it.id === input.episodeId);
  if (!episode) return undefined;
  const podcast = podcasts.find((it) => it.id === episode.podcastId);
  return { episode, podcast, library: archiveLibrary(podcasts) };
}

/**
 * Exports a trimmed MP3 audio clip via stateless `POST /api/notes/clip` (zero server
 * persistence; temp audio deleted immediately in `finally`) and opens the native OS
 * Share Sheet (`expo-sharing`). Gracefully falls back to sharing the timestamped quote
 * + audio URL if the episode is private/local, offline, or the clip endpoint is unavailable.
 */
export async function exportAudioClipMp3(
  note: EpisodeNote,
  clip: NoteAudioClip
): Promise<{ method: 'mp3_share' | 'quote_fallback'; filename?: string; reason?: string }> {
  const win = validateClipWindow(clip.startSec, clip.endSec, note.durationSec || undefined);
  if (!win) {
    throw new Error('Invalid audio clip timestamp range.');
  }

  // Privacy guard: NEVER send private/authenticated/local URLs to server
  if (usePineNotesStore.getState().personalNotesLoadFailed || isPrivateSourceForSharing(note)) {
    return shareClipQuoteFallback(note, clip, PRIVATE_FEED_REASON);
  }

  const state = usePineNotesStore.getState();
  if (!hasUsableCredits(state.wallet) || !state.wallet.creditKey) {
    return shareClipQuoteFallback(note, clip, 'no_credits');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NOTES_CLIP_TIMEOUT_MS);
  // Its balance answer is applied only while this wallet is in use and unchanged since.
  const sent = walletRequest(state.wallet.creditKey);

  try {
    const base = getNotesApiUrl();
    const res = await fetch(`${base}/clip`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${state.wallet.creditKey}`,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg, application/json',
      },
      body: JSON.stringify({
        mediaUrl: note.mediaUrl,
        startSec: win.startSec,
        endSec: win.endSec,
        title: clip.title || note.episodeTitle,
      }),
      signal: controller.signal,
    });

    if (res.status === 402) {
      let actualBalanceMicros = state.wallet.balanceMicros;
      let requiredMicros: number | undefined;
      try {
        const errText = await res.text();
        if (errText.trim()) {
          const parsed = JSON.parse(errText) as Record<string, unknown>;
          if (
            typeof parsed.balanceMicros === 'number' &&
            Number.isFinite(parsed.balanceMicros)
          ) {
            actualBalanceMicros = Math.max(0, Math.round(parsed.balanceMicros));
          } else {
            actualBalanceMicros = 0;
          }
          if (
            typeof parsed.requiredMicros === 'number' &&
            Number.isFinite(parsed.requiredMicros)
          ) {
            requiredMicros = Math.max(0, Math.round(parsed.requiredMicros));
          }
        } else {
          actualBalanceMicros = 0;
        }
      } catch {
        actualBalanceMicros = 0;
      }

      await usePineNotesStore
        .getState()
        .applyRequestBalance(sent, actualBalanceMicros, microsToUsd(actualBalanceMicros))
        .catch(() => {});
      throw new NotesApiError(
        'INSUFFICIENT_CREDITS',
        'Out of Notes & Transcripts credits to trim MP3 clips. Top up credits or share the timestamped quote instead.',
        { statusCode: 402, balanceMicros: actualBalanceMicros, requiredMicros }
      );
    }

    if (!res.ok) {
      return shareClipQuoteFallback(note, clip, `server_status_${res.status}`);
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('audio')) {
      return shareClipQuoteFallback(note, clip, 'non_audio_response');
    }

    const arrayBuf = await res.arrayBuffer();
    const bytes = new Uint8Array(arrayBuf);
    if (bytes.byteLength === 0) {
      return shareClipQuoteFallback(note, clip, 'empty_audio');
    }

    const costHeader = res.headers.get('x-pine-cost-micros');
    const parsedHeaderCost =
      costHeader && /^\d+$/.test(costHeader.trim()) ? Number(costHeader.trim()) : undefined;
    const balanceHeader = res.headers.get('x-pine-balance-micros');
    const liveWalletBefore = usePineNotesStore.getState().wallet;
    const prevMicros =
      liveWalletBefore.creditKey === state.wallet.creditKey
        ? liveWalletBefore.balanceMicros
        : state.wallet.balanceMicros;
    const clipChargeTitle = clip.title?.trim()
      ? `Audio Clip: ${clip.title.trim()}`
      : `Audio Clip: ${note.episodeTitle}`;
    const clipChargeShow = note.podcastTitle || 'Audio Clip';
    let clipCostMicros =
      parsedHeaderCost !== undefined && Number.isFinite(parsedHeaderCost) && parsedHeaderCost > 0
        ? parsedHeaderCost
        : 0;

    if (balanceHeader && /^\d+$/.test(balanceHeader.trim())) {
      const nextMicros = Number(balanceHeader.trim());
      if (
        Number.isFinite(nextMicros) &&
        usePineNotesStore.getState().wallet.creditKey === state.wallet.creditKey
      ) {
        if (clipCostMicros <= 0 && prevMicros > nextMicros) {
          clipCostMicros = prevMicros - nextMicros;
        }
        usePineNotesStore
          .getState()
          .applyRequestBalance(sent, nextMicros)
          .catch(() => {});
      }
    } else {
      state
        .refreshWalletBalance()
        .then((fresh) => {
          if (
            clipCostMicros <= 0 &&
            fresh.creditKey === state.wallet.creditKey &&
            prevMicros > fresh.balanceMicros
          ) {
            NotesStorage.recordExtraSpendingCharge({
              idPrefix: 'clip',
              title: clipChargeTitle,
              showTitle: clipChargeShow,
              costMicros: prevMicros - fresh.balanceMicros,
              at: Date.now(),
            }).catch(() => {});
          }
        })
        .catch(() => {});
    }

    if (clipCostMicros > 0) {
      NotesStorage.recordExtraSpendingCharge({
        idPrefix: 'clip',
        title: clipChargeTitle,
        showTitle: clipChargeShow,
        costMicros: clipCostMicros,
        at: Date.now(),
      }).catch(() => {});
    }

    const filename = sanitizeClipFilename(note, clip);
    const exportDir = getTempNotesExportDirectory();
    const mp3File = new File(exportDir, filename);
    try {
      if (mp3File.exists) mp3File.delete();
    } catch {
      // ignore
    }
    mp3File.create({ overwrite: true });
    await mp3File.write(bytes);

    const canShare = await Sharing.isAvailableAsync();
    if (canShare) {
      await Sharing.shareAsync(
        mp3File.uri,
        Platform.OS === 'android'
          ? { mimeType: 'audio/mpeg', dialogTitle: `Share Audio Clip: ${clip.title}` }
          : { UTI: 'public.mp3', dialogTitle: `Share Audio Clip: ${clip.title}` }
      );
      return { method: 'mp3_share', filename };
    }

    return shareClipQuoteFallback(note, clip, 'sharing_unavailable');
  } catch (err) {
    if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
      throw err;
    }
    return shareClipQuoteFallback(note, clip, 'network_fallback');
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Native OS Markdown Exporters
// ---------------------------------------------------------------------------

function getTempNotesExportDirectory(): Directory {
  const dir = new Directory(Paths.cache, 'pine_notes_exports');
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
}

async function writeCacheShareFile(filename: string, content: string): Promise<File> {
  const exportDir = getTempNotesExportDirectory();
  const safeName = filename.replace(/[/\\]/g, '_');
  const file = new File(exportDir, safeName);
  try {
    if (file.exists) file.delete();
  } catch {
    // ignore
  }
  file.create({ overwrite: true });
  await file.write(content);
  return file;
}

async function shareMarkdownFileNative(
  filename: string,
  markdown: string,
  dialogTitle: string
): Promise<void> {
  const shareFile = await writeCacheShareFile(filename, markdown);
  const canShare = await Sharing.isAvailableAsync();
  if (canShare) {
    // On iOS, omitting mimeType avoids expo-sharing appending a duplicate extension to `.md` files.
    await Sharing.shareAsync(
      shareFile.uri,
      Platform.OS === 'android'
        ? { mimeType: 'text/markdown', dialogTitle }
        : { UTI: 'net.daringfireball.markdown', dialogTitle }
    );
    return;
  }
  await Share.share({ title: dialogTitle, message: markdown });
}

/**
 * Shares a single note as a Markdown (`.md`) file via the native OS Share Sheet,
 * ensuring the permanent copy in `Documents/pine_notes/` is saved first.
 */
export async function shareNoteFile(
  sourceNote: EpisodeNote,
  bookmarks?: BookmarkLike[]
): Promise<{ filename: string }> {
  const state = exportState();
  const note = withLibraryPrivacy(sourceNote);
  const resolvedBookmarks = bookmarks ?? getBookmarksForNote(note);
  const personal = state.personalNotes[sourceNote.episodeKey] ?? null;
  const saved = await ensureNoteMarkdownFile(note, resolvedBookmarks, state.notes, personal);
  if (saved.filename && saved.filename !== sourceNote.localMdFilename) {
    NotesStorage.updateNoteLocalFilename(sourceNote.episodeKey, saved.filename).catch(() => {});
    usePineNotesStore.setState((s) =>
      notesSlice(
        s.notes.map((item) =>
          item.episodeKey === sourceNote.episodeKey
            ? { ...item, localMdFilename: saved.filename }
            : item
        )
      )
    );
  }
  await shareMarkdownFileNative(
    splitNotePath(saved.filename).file,
    saved.markdown,
    `Share "${note.episodeTitle}" (.md)`
  );
  return { filename: saved.filename };
}

export const shareNoteMarkdownFile = shareNoteFile;

function personalSourceIsPrivate(personal: Pick<PersonalNote, 'episodeKey' | 'episodeId' | 'podcastId' | 'feedUrl' | 'isPrivateFeed'>): boolean {
  const state = exportState();
  const stored = state.notesByKey[personal.episodeKey];
  if (stored && isPrivateSourceForSharing(stored)) return true;
  const previous = state.personalNotes[personal.episodeKey];
  if (previous && isPrivatePersonalNote({ ...previous, feedUrl: previous.feedUrl || stored?.feedUrl })) return true;
  const feedUrl = personal.feedUrl || stored?.feedUrl || '';
  const source = { ...personal, feedUrl, episodeGuid: '', mediaUrl: '' };
  const own = currentLibraryResolver().ownSubscription(source);
  return isPrivateNoteSource(withNotePrivacy(source, null, own));
}

export async function sharePersonalNoteMarkdownFile(
  personal: PersonalNote
): Promise<{ filename: string }> {
  const markdown = renderPersonalOnlyMarkdown(personal, {
    isPrivate: personalSourceIsPrivate(personal),
  });
  const filename = noteFileName(personal);
  await shareMarkdownFileNative(filename, markdown, `Share "${personal.episodeTitle}" (.md)`);
  return { filename };
}

export async function copyPersonalNoteMarkdown(personal: PersonalNote): Promise<boolean> {
  const markdown = renderPersonalOnlyMarkdown(personal, {
    isPrivate: personalSourceIsPrivate(personal),
  });
  try {
    if (Clipboard && typeof Clipboard.setString === 'function') {
      Clipboard.setString(markdown);
      return true;
    }
  } catch {
    // Fall through to Share sheet
  }
  await Share.share({ title: personal.episodeTitle, message: markdown });
  return false;
}

export async function copyNoteMarkdown(
  note: EpisodeNote,
  bookmarks?: BookmarkLike[]
): Promise<boolean> {
  const personal = exportState().personalNotes[note.episodeKey] ?? null;
  const markdown = resolveExportMarkdown(
    withLibraryPrivacy(note),
    bookmarks ?? getBookmarksForNote(note),
    personal
  );

  try {
    if (Clipboard && typeof Clipboard.setString === 'function') {
      Clipboard.setString(markdown);
      return true;
    }
  } catch {
    // Fall through to Share sheet
  }
  await Share.share({ title: note.episodeTitle, message: markdown });
  return false;
}

/**
 * Bulk-exports all ready notes:
 *  - Syncs every individual `.md` file cleanly to `Documents/pine_notes/`
 *  - Shares a consolidated Markdown `.md` collection file via native OS Share Sheet!
 */
export async function exportAllNotesMarkdown(notes: EpisodeNote[]): Promise<{
  exportedCount: number;
  syncedFileCount: number;
  directoryUri: string;
}> {
  // A show saved with a login keeps its feed and audio URLs out of the shared file too.
  const storeState = exportState();
  const personalMap = storeState.personalNotes;
  const ready = notes.filter((n) => n.status === 'ready').map(withLibraryPrivacy);
  const readyKeys = new Set(ready.map((n) => n.episodeKey));
  const standalonePersonal = Object.values(personalMap).filter(
    (p) => p.markdown.trim() && !readyKeys.has(p.episodeKey)
  );
  if (ready.length === 0 && standalonePersonal.length === 0) {
    throw new Error('No ready notes to export yet.');
  }
  const bookmarksMap = collectEpisodeBookmarksMap();
  const synced = await syncAllReadyNotesToMarkdownFiles(ready, bookmarksMap, personalMap);
  if (Object.keys(synced.updatedFilenames).length > 0) {
    usePineNotesStore.setState((s) =>
      notesSlice(
        s.notes.map((item) => {
          const nextFilename = synced.updatedFilenames[item.episodeKey];
          return nextFilename && nextFilename !== item.localMdFilename
            ? { ...item, localMdFilename: nextFilename }
            : item;
        })
      )
    );
  }
  const spruceDigest =
    ready.length > 0
      ? generateBulkMarkdownDigest(ready, bookmarksMap, (n, bms) =>
          resolveExportMarkdown({ ...n, notesMarkdown: '' }, bms, personalMap[n.episodeKey])
        )
      : '';
  const personalBlocks = standalonePersonal.map((p) =>
    renderPersonalOnlyMarkdown(p, { isPrivate: personalSourceIsPrivate(p) })
  );
  const digest = [spruceDigest, ...personalBlocks].filter(Boolean).join('\n\n---\n\n');
  const totalCount = ready.length + standalonePersonal.length;
  const dateStamp = new Date().toISOString().slice(0, 10);
  await shareMarkdownFileNative(
    `spruce-notes-export-${dateStamp}.md`,
    digest,
    `Export All ${totalCount} Notes (.md)`
  );
  return {
    exportedCount: totalCount,
    syncedFileCount: synced.count,
    directoryUri: synced.directoryUri,
  };
}

// ---------------------------------------------------------------------------
// Reactive Zustand Store (`usePineNotesStore`)
// ---------------------------------------------------------------------------

let walletBackupCallback: (() => void) | null = null;

/**
 * Registers a callback fired whenever the credits wallet key is created, restored, found
 * late, or disconnected so the app can immediately refresh its iCloud / Google device backup.
 */
export function registerNotesWalletBackupCallback(cb: () => void): void {
  walletBackupCallback = cb;
}

function notifyWalletBackupChanged(): void {
  try {
    walletBackupCallback?.();
  } catch {
    // Backup refresh must never break wallet flows.
  }
}

const WALLET_INVALID_MESSAGE =
  "Your recovery key wasn't recognized. Restore a valid key or remove it.";

export interface PineNotesStoreState {
  initialized: boolean;
  notes: EpisodeNote[];
  /** O(1) map of `episodeKey -> EpisodeNote` kept strictly synchronized with `notes`. */
  notesByKey: Record<string, EpisodeNote>;
  /** O(1) map of `episodeKey -> PersonalNote` (free user-authored notes, separate from Spruce notes). */
  personalNotes: Record<string, PersonalNote>;
  /** True when `personal_notes` failed to load at startup; prevents overwriting unloaded rows. */
  personalNotesLoadFailed: boolean;
  /**
   * Authoritative exact DAI audio-hash matches (`matchType === 'audioHash'` ONLY).
   * Key presence (`Object.prototype.hasOwnProperty.call(exactAdSegmentsByAudioHash, audioHash)`)
   * — EVEN for `[]` — proves an exact-audio server match and suppresses `episodeKey` fallback!
   */
  exactAdSegmentsByAudioHash: Record<string, NoteAdSegment[]>;
  /** O(1) map of verified exact-audio (`audioHash`) possible ad segments (manual Skip Ad only). */
  exactPossibleAdSegmentsByAudioHash: Record<string, NoteAdSegment[]>;
  /** O(1) map of `episodeId -> 64-hex audioHash` resolved on download or playback start. */
  episodeAudioHashById: Record<string, string>;
  /** O(1) map of `episodeKey -> 64-hex audioHash` resolved on download or playback start. */
  episodeAudioHashByKey: Record<string, string>;
  /**
   * DAI-aligned downloads' ad times (ADR-049) by file content hash (SHA-256 of every byte), apart
   * from the server's exact matches: used only while the downloaded file of that hash plays.
   */
  alignedAdSegmentsByFile: Record<string, NoteAdSegment[]>;
  alignedPossibleAdSegmentsByFile: Record<string, NoteAdSegment[]>;
  /** Downloads (`alignedFileKey`) found to be another cut: no sampled-hash exact match or same-length fallback auto-skip answers for them. */
  divergentFiles: Record<string, true>;
  /** Verified continuous show runs from v2 full-track alignment (suppresses feed chapter buttons over verified show). */
  alignedShowRunsByFile: Record<string, DaiShowRunSpan[]>;
  /** Highest settled alignment version applied for each file key (1 or 2). */
  alignedVersionByFile: Record<string, number>;
  /**
   * True only after startup SQLite hydration of settled DAI alignment rows (`dai_alignments` and
   * `dai_track_alignments`) succeeded. While false (pre-hydration or after a transient v2 query
   * error), local downloads fail closed against fallback auto-skip (Round 2, Astra F7).
   */
  daiAlignmentsLoaded: boolean;
  /** `episodeId -> content hash` of its downloaded file, found again at each play and download. */
  episodeContentHashById: Record<string, DownloadContentHash>;
  /** O(1) cache of episode-level (`episodeKey`) Smart Skip fallback ad segments. */
  adSegmentsByKey: Record<string, NoteAdSegment[]>;
  /** O(1) cache of episode-level (`episodeKey`) possible ad segments (manual Skip Ad only). */
  possibleAdSegmentsByKey: Record<string, NoteAdSegment[]>;
  /**
   * For each `adSegmentsByKey` entry: the length the server measured on the cut those ad times
   * came from, saved with them. Absent when unknown; such ads are never skipped automatically.
   */
  adDurationSecByKey: Record<string, number>;
  wallet: NotesWalletState;
  /** True when the server rejected the stored recovery key (401). The key is never auto-deleted. */
  walletInvalid: boolean;
  preferences: NotesPreferences;
  archivePreferences: ArchivePreferences;
  archivedEpisodes: ArchivedEpisodeItem[];
  archiveTotalBytes: number;
  archiveMonthlyCostMicros: number;
  archiveInGraceCount: number;
  archiveEarliestGraceUntilMs: number | null;
  /** The grace period the last Archive list gave; null until one gives it (see `selectArchiveGraceDays`). */
  archiveGraceDays: number | null;
  archiveConfigured: boolean;
  isRefreshingArchive: boolean;
  isRefreshingBalance: boolean;
  isPollingJobs: boolean;
  lastError: string | null;
  lastDepletedAt: number | null;
  /** Grows with every top-up written to the history, however it was paid. */
  topupsLogged: number;

  initializeNotes: () => Promise<void>;
  refreshWalletBalance: () => Promise<NotesWalletState>;
  /** Polls every saved invoice once; a call during a run shares it. */
  reconcilePendingTopups: () => Promise<TopupReconcile>;
  /** Resolves once the wallet saved on this device was read; throws `WalletUnreadError` if it can't be. */
  requireReadWallet: () => Promise<void>;
  /** The key in use, or a new one, saved. Throws `WalletUnreadError` rather than replace an unread one. */
  ensureWalletCreated: () => Promise<string>;
  /**
   * A balance the server credited to `creditKey` (the key in use when it is absent): applied
   * only while that key is the one in use, once any key change saving now has finished. When the
   * wallet changed after the server was asked (`askedAtSeq`), the balance may be older than the
   * one shown: the larger one shows until the server's own, read again once, replaces it.
   */
  applyTopupResult: (params: {
    creditKey?: string;
    balanceMicros: number;
    balanceUsd?: number;
    askedAtSeq?: number;
  }) => Promise<TopupOutcome>;
  /**
   * A paid top-up invoice: credited to its key while that key is in use, and logged. Its pending
   * record goes either way: the server holds the credits on the invoice's key, and a restore of
   * that key reads them there. With no balance in the answer, the key in use's is fetched.
   */
  settleTopupInvoice: (
    invoice: Pick<PendingTopupRecord, 'invoiceId' | 'creditKey' | 'amountUsd'>,
    status: AskedTopupStatus
  ) => Promise<TopupOutcome>;
  /**
   * A balance the server sent in answer to `request` (`walletRequest`): shown while its wallet
   * is the one in use, and saved only if no wallet change came since it was sent.
   */
  applyRequestBalance: (request: WalletRequest, balanceMicros: number, balanceUsd?: number) => Promise<void>;
  /**
   * Puts a key the server knows in use. With `acceptedRisk` (what the listener agreed to, null
   * for nothing yet), throws `KeyReplacementError` instead when the switch could strand other
   * credits: checked first, and again right before the switch. Without it, never asks.
   */
  restoreCreditKey: (rawKey: string, acceptedRisk?: ReplacementRisk | null) => Promise<NotesWalletState>;
  /**
   * A device backup's key: `restoreCreditKey`, or offline the key alone (`unverifiedWallet`),
   * only while the wallet is as it was and `mayReplace(the key in use)` still holds.
   */
  adoptBackupCreditKey: (
    rawKey: string,
    mayReplace?: (localKey: string | null) => boolean
  ) => Promise<BackupKeyOutcome>;
  disconnectCreditKey: () => Promise<void>;
  updatePreferences: (patch: Partial<NotesPreferences>) => Promise<void>;
  /**
   * Excludes or re-includes a podcast feed from automatic transcription & queueing.
   * When excluding, clears any un-transcribed `pending_backfill` entries for that feed
   * while preserving already-completed notes forever.
   */
  setPodcastExcluded: (feedUrl: string, excluded: boolean) => Promise<void>;

  setArchiveEnabled: (enabled: boolean) => Promise<void>;
  setArchivePodcastExcluded: (feedUrl: string, excluded: boolean) => Promise<void>;
  /** Re-enables archiving for every podcast (clears all per-podcast opt-outs). */
  setAllArchivePodcastsEnabled: () => Promise<void>;
  /** Turns archiving off for every listed feed (Select None). */
  setAllArchivePodcastsDisabled: (feedUrls: readonly string[]) => Promise<void>;
  refreshArchiveList: () => Promise<void>;
  /**
   * Explicit user action: archives an episode now, for the wallet of `epoch` (default: now).
   * Throws NotesApiError for credit/network issues. Null, quietly, when the recovery key
   * changed before the request (nothing is sent, so the new key is never billed) or the answer.
   */
  archiveEpisodeNow: (input: EpisodeCaptureInput, epoch?: number) => Promise<ArchivedEpisodeItem | null>;
  /** Silent best-effort auto-archive; never throws and never blocks. */
  maybeAutoArchiveEpisode: (input: EpisodeCaptureInput) => Promise<void>;
  /**
   * Deletes an archived copy for the wallet of `epoch` (default: now). False, with nothing
   * changed here and no error, when the recovery key changed before or during the request:
   * episode keys are the same in every Archive, so a delete never reaches another key's.
   */
  removeArchivedEpisode: (episodeKey: string, epoch?: number) => Promise<boolean>;
  /**
   * The recovery key was replaced or disconnected: the old key's Archive list (and its cache)
   * goes, and the new key's is loaded. Called by the key-change subscriber below.
   */
  resetArchiveForNewKey: () => void;
  /**
   * Presigned download URL for an archived episode, or why there is none. Never throws.
   * Without `ownKey` only a copy in the cached Archive list is asked for (a library episode's
   * guess at its copy). `ownKey`: the caller holds the copy's own key (a restored copy, an
   * archive stream), so the server is asked even when the cached list misses it.
   * `stale` when the recovery key changed before the answer came.
   */
  getArchivedMediaUrl: (episodeKey: string, options?: { ownKey?: boolean }) => Promise<ArchiveLinkResult>;

  /**
   * Called automatically when a user listens to / finishes an episode.
   * - Automatic notes on + active credits: dedup cache lookup, then a transcription job.
   * - Automatic notes off, or zero credits: nothing is queued (ZERO server traffic).
   * - Excluded shows, and private feeds while Skip Private Feeds is on (off by default): nothing is queued.
   */
  onEpisodeListened: (
    input: EpisodeCaptureInput,
    options?: { onTransientDefer?: (retryAfterMs: number) => void }
  ) => Promise<EpisodeNote | null>;

  /**
   * Called non-blockingly when a podcast download completes:
   *  1. Computes fast O(1) `audioHash` from `localFilePath` (at most 192 KiB read).
   *  2. Checks free global hashed ad-timestamps DB (`POST /api/notes/ad-timestamps/lookup`)
   *     and hands downloaded files to DAI alignment (public feeds with Smart Skip enabled).
   *  Never starts a paid Notes job: Automatic Notes runs exclusively through `onEpisodeListened`
   *  (ADR-056, amending ADR-012).
   */
  onEpisodeDownloaded: (
    input: EpisodeCaptureInput & { skipAdLookup?: boolean },
    options?: { skipAdLookup?: boolean }
  ) => Promise<{ audioHash?: string; adSegments: NoteAdSegment[]; queued: boolean }>;

  /**
   * Non-blocking free ad-timestamps lookup for Smart Skip (called at playback start so
   * streamed or previously downloaded episodes immediately benefit from hashed ad timestamps).
   */
  ensureAdTimestampsForEpisode: (input: EpisodeCaptureInput) => Promise<NoteAdSegment[]>;

  /**
   * Asks the server to find a public episode's ads, free, as its download is queued or starts
   * or as it plays with none; then polls the job while someone is about to hear the episode.
   * Smart Skip off, private feeds and imported media never ask (`adTimesAsk.ts`).
   */
  askForAdTimes: (input: EpisodeCaptureInput & { smartSkipMode: SmartSkipMode; hasLocalFile?: boolean }) => Promise<void>;
  /** What plays, the queue, a download or a setting changed: stops and starts ad-time polls. */
  refreshAdTimesAudience: () => void;
  /** Runs ad-time polls that are due; status ticks call it where JS timers sleep. */
  pumpAdTimesPolling: () => void;
  /** The app went to the background: stops every ad-time poll but the playing episode's. */
  pauseAdTimesPolling: () => void;
  /** The app is back: polls again every pending job someone is about to hear. */
  resumeAdTimesPolling: () => void;

  /** Retries loading settled DAI alignment rows if startup hydration failed (Round 2, Astra F7). */
  retryLoadDaiAlignments: () => Promise<void>;

  /**
   * Explicit user action to generate/fetch notes for an episode immediately.
   */
  captureEpisodeNow: (
    input: EpisodeCaptureInput,
    options?: { allowPrivateOverride?: boolean; isAutoCapture?: boolean }
  ) => Promise<EpisodeNote>;

  pollPendingJobs: (options?: {
    silent?: boolean;
    reconcileTopups?: boolean;
  }) => Promise<{ completed: number; failed: number }>;
  pauseJobPolling: () => void;
  resumeJobPollingIfNeeded: () => void;
  retryNote: (episodeKey: string) => Promise<EpisodeNote>;
  deleteNote: (episodeKey: string) => Promise<void>;
  savePersonalNote: (
    input: Omit<PersonalNote, 'createdAt' | 'updatedAt'>
  ) => Promise<PersonalNote | null>;

  estimateBackfillForPending: () => Promise<BackfillEstimateResult>;
  runBackfillForPending: (episodeKeys?: string[]) => Promise<{
    readyCount: number;
    queuedCount: number;
    stoppedForCredits: boolean;
    /** The server was briefly unavailable; the remaining episodes stay queued. */
    stoppedForOutage: boolean;
    failedCount: number;
  }>;
  dismissPendingBackfill: () => Promise<number>;

  searchNotes: (
    query: string,
    options?: { forceLocalOnly?: boolean; nowMs?: number }
  ) => Promise<HybridSearchResult>;
}

let initNotesPromise: Promise<void> | null = null;
let jobPollTimer: ReturnType<typeof setTimeout> | null = null;
let jobPollInFlight = false;
let jobPollNoProgressStreak = 0;
/** The reconcile of pending top-ups running now, if any: one at a time. */
let reconcileTopupsRun: Promise<TopupReconcile> | null = null;
const NO_TOPUPS: TopupReconcile = { settledCount: 0, processingIds: [] };
/** Paid top-ups settled for a key not in use: a restore that saw one read its balance again. */
let topupsSettledOffKey = 0;
let ensureWalletInFlight: Promise<string> | null = null;
/** Archive uploads in flight, by wallet epoch and episode key: an old key's never blocks a new key's. */
const archiveInFlight = new Set<string>();
const archiveFailureCooldown = new Map<string, number>();
const ARCHIVE_FAILURE_COOLDOWN_MS = 6 * 60 * 60_000;
// Monotonic wallet mutation sequence: prevents stale in-flight balance/health fetches
// from overwriting a newly restored, topped-up, created, or disconnected wallet!
let walletMutationSeq = 0;
/**
 * A key restore saves the new key before it shows it. Meanwhile memory still holds the old
 * wallet, so a save of that wallet would pass every key check and bring the old key back at
 * the next launch: no other wallet save may land while this is set.
 */
let keySaveInFlight: Promise<void> | null = null;

/** A restored recovery key could not be saved on this device: it was not put in use either. */
export class WalletSaveError extends Error {
  constructor(cause: unknown) {
    super("Couldn't save the recovery key on this device. Please try again.");
    this.name = 'WalletSaveError';
    this.cause = cause;
  }
}

/** A device backup's key is no longer wanted: the wallet changed, or its key may not be replaced. */
class AdoptionSupersededError extends Error {}

/** Whether adopting a backup's key ends here, rather than going on without the server. */
function isAdoptionStop(err: unknown): boolean {
  return (
    err instanceof AdoptionSupersededError || err instanceof WalletSaveError || err instanceof WalletUnreadError
  );
}

/** A restore stopped before it replaced the key in use: the listener has not agreed to `risk`. */
export class KeyReplacementError extends Error {
  constructor(readonly risk: ReplacementRisk) {
    super('Restoring this key would replace the credits on this device.');
    this.name = 'KeyReplacementError';
  }
}

/** A manual capture was aborted before any billable request because the credits wallet changed. */
export class WalletChangedCaptureError extends Error {
  constructor() {
    super('Your credits wallet changed before this request was sent. Please try again.');
    this.name = 'WalletChangedCaptureError';
  }
}

/**
 * What became of a device backup's recovery key: put in use after the server knew it
 * (`verified`) or, offline, without that check (`unverified`); refused by the server
 * (`unrecognized`); not saved, or this device's own key could not be read, so nothing changed
 * (`not_saved`); or left alone because the wallet changed meanwhile, or its key may not be
 * replaced (`superseded`: a key the listener restored or this device read late, credits or a
 * pending top-up on the key in use).
 */
export type BackupKeyOutcome = 'verified' | 'unverified' | 'unrecognized' | 'not_saved' | 'superseded';

/**
 * What became of a top-up's credits: credited to the key in use (`applied`), or left on a key
 * that is no longer in use (removed or replaced), where restoring it finds them.
 */
export type TopupOutcome = { applied: true; wallet: NotesWalletState } | { applied: false; wallet: NotesWalletState };

/** The wallet a server request was sent for, and the wallet change count when it was sent. */
export interface WalletRequest {
  creditKey: string | null | undefined;
  seq: number;
}

function walletRequest(creditKey: string | null | undefined): WalletRequest {
  return { creditKey, seq: walletMutationSeq };
}

/** A top-up's status, with the wallet change count when it was asked for. */
export type AskedTopupStatus = TopupStatusResult & { askedAtSeq?: number };

/** Polls one invoice. Its answer knows whether the wallet changed meanwhile (`applyTopupResult`). */
export async function pollTopupStatus(params: { invoiceId: string; creditKey?: string }): Promise<AskedTopupStatus> {
  const askedAtSeq = walletMutationSeq;
  return { ...(await pollTopupInvoiceStatusApi(params)), askedAtSeq };
}

/**
 * Whether a top-up for `creditKey` (the key in use when absent) is the key in use's. A key is
 * saved before any top-up for it exists: one for no key in use, or for another key, is for a
 * key the listener removed or replaced, and saving it would bring that key back.
 */
function isTopupForKeyInUse(wallet: NotesWalletState, creditKey: string | undefined): boolean {
  const topupKey = creditKey ? normalizeCreditKey(creditKey) : wallet.creditKey;
  return wallet.creditKey !== null && topupKey === wallet.creditKey;
}

/**
 * Drops a pending top-up whose invoice can no longer be paid (`isFinalUnpaidTopup`): Invalid,
 * or Expired past its settle grace. Inside the grace a payment sent just before expiry may still
 * settle, and the server credits it only when polled: the record stays. True once it went.
 * The launch check and the credits sheet both use it, so neither drops a record the other keeps.
 */
export async function dropUnpaidTopup(
  record: Pick<PendingTopupRecord, 'invoiceId' | 'expiresAtMs'>,
  status: string
): Promise<boolean> {
  if (!isFinalUnpaidTopup(status, record.expiresAtMs, Date.now())) return false;
  await NotesStorage.removePendingTopup(record.invoiceId);
  return true;
}

/** Writes a credited top-up to the history, and tells the screens that show it. */
async function logTopup(topup: CreditTopupRecord): Promise<void> {
  await NotesStorage.recordTopup(topup);
  usePineNotesStore.setState((s) => ({ topupsLogged: s.topupsLogged + 1 }));
}

/** The top-up log's entry for a paid Lightning invoice; best effort. */
function recordLightningTopup(
  invoice: Pick<PendingTopupRecord, 'invoiceId' | 'amountUsd'>,
  status: TopupStatusResult
): Promise<void> {
  return logTopup({
    id: `ln:${invoice.invoiceId}`,
    amountMicros: Math.round((status.amountUsd ?? invoice.amountUsd) * 1_000_000),
    method: 'lightning',
    createdAt: Date.now(),
  }).catch(() => {});
}

/**
 * A backup's key put in use with no server check. The key in use keeps its wallet; another key
 * starts at zero and unchecked (`lastSyncedAt` null), never with the old key's balance or sync
 * time, so replacing it before a refresh still asks first. Pricing is the server's, any key's.
 */
function unverifiedWallet(current: NotesWalletState, creditKey: string): NotesWalletState {
  if (current.creditKey === creditKey) return current;
  return { ...EMPTY_NOTES_WALLET, pricing: current.pricing, creditKey };
}

/**
 * Whether a wallet save from an operation that began at `seq` may still write: no wallet
 * change came after it began (a key restore counts as one before it saves), and no key
 * restore is saving its key now.
 */
function mayStillSaveWallet(seq: number): boolean {
  return walletMutationSeq === seq && keySaveInFlight === null;
}
const AD_LOOKUP_MISS_TTL_MS = 15 * 60_000;
const MAX_AD_LOOKUP_MISS_ENTRIES = 500;
const adLookupMissTimestampByKey = new Map<string, number>();
const adLookupInFlight = new Set<string>();
interface InFlightCapture {
  joinKey: string;
  promise: Promise<EpisodeNote>;
  manualJoined: boolean;
  allowPrivateOverride: boolean;
  joinable: boolean;
}
const captureInFlightByKey = new Map<string, InFlightCapture>();
const noteDeleteGenByKey = new Map<string, number>();

const DEFAULT_AUTO_CAPTURE_HOLD_MS = 15_000;
const MIN_AUTO_CAPTURE_HOLD_MS = 1_000;
const MAX_AUTO_CAPTURE_HOLD_MS = 3_600_000;
const MAX_AUTO_CAPTURE_EPISODE_HOLDS = 200;
let autoCaptureHoldUntilMs = 0;
const autoCaptureEpisodeHoldUntilMs = new Map<string, number>();

function clearAutoCaptureHolds(): void {
  autoCaptureHoldUntilMs = 0;
  autoCaptureEpisodeHoldUntilMs.clear();
}

function getAutoCaptureHoldUntilMs(episodeKey: string, nowMs = Date.now()): number {
  let until = nowMs < autoCaptureHoldUntilMs ? autoCaptureHoldUntilMs : 0;
  const epUntil = autoCaptureEpisodeHoldUntilMs.get(episodeKey);
  if (epUntil !== undefined) {
    if (nowMs < epUntil) {
      until = Math.max(until, epUntil);
    } else {
      autoCaptureEpisodeHoldUntilMs.delete(episodeKey);
    }
  }
  return until;
}

function autoCaptureHoldWaitMs(retryAfterSec: number | undefined): number {
  if (retryAfterSec === undefined || !Number.isFinite(retryAfterSec) || retryAfterSec <= 0) {
    return DEFAULT_AUTO_CAPTURE_HOLD_MS;
  }
  return Math.min(
    MAX_AUTO_CAPTURE_HOLD_MS,
    Math.max(MIN_AUTO_CAPTURE_HOLD_MS, Math.ceil(retryAfterSec * 1000))
  );
}

function recordAutoCaptureTransientHold(episodeKey: string, err: unknown, nowMs = Date.now()): void {
  if (!(err instanceof NotesApiError)) return;
  const isServiceHold =
    err.code === 'RATE_LIMITED' || err.statusCode === 429 || err.statusCode === 503;
  if (isServiceHold) {
    autoCaptureHoldUntilMs = Math.max(
      autoCaptureHoldUntilMs,
      nowMs + autoCaptureHoldWaitMs(err.retryAfterSec)
    );
    return;
  }
  const isEpisodeHold =
    err.code === 'NETWORK' ||
    err.retryAfterSec !== undefined ||
    err.statusCode === 408 ||
    (err.code === 'SERVER_ERROR' && (err.statusCode === undefined || err.statusCode >= 500)) ||
    (err.statusCode !== undefined && err.statusCode >= 500);
  if (!isEpisodeHold) return;
  const until = Math.max(
    autoCaptureEpisodeHoldUntilMs.get(episodeKey) ?? 0,
    nowMs + autoCaptureHoldWaitMs(err.retryAfterSec)
  );
  autoCaptureEpisodeHoldUntilMs.delete(episodeKey);
  autoCaptureEpisodeHoldUntilMs.set(episodeKey, until);
  while (autoCaptureEpisodeHoldUntilMs.size > MAX_AUTO_CAPTURE_EPISODE_HOLDS) {
    const oldest = autoCaptureEpisodeHoldUntilMs.keys().next().value;
    if (oldest === undefined) break;
    autoCaptureEpisodeHoldUntilMs.delete(oldest);
  }
}

function effectiveCaptureCandidate(
  note: Pick<
    EpisodeNote,
    'podcastId' | 'feedUrl' | 'episodeGuid' | 'mediaUrl' | 'isPrivateFeed' | 'privateSourceHash'
  >,
  input: EpisodeCaptureInput
): NotesCaptureCandidate {
  return {
    podcastId: note.podcastId ?? input.podcastId,
    feedUrl: note.feedUrl,
    episodeGuid: note.episodeGuid,
    mediaUrl: note.mediaUrl,
    username: input.username,
    hasPassword: input.hasPassword,
    isImportedMedia: input.isImportedMedia,
    isPrivateFeed: Boolean(note.isPrivateFeed || note.privateSourceHash || input.isPrivateFeed),
  };
}

function notesCaptureBlockError(block: NotesCaptureBlock): NotesApiError {
  if (block === 'archived_copy') {
    return new NotesApiError('INVALID_INPUT', ARCHIVED_COPY_CAPTURE_NOTICE.message);
  }
  if (block === 'local_media') {
    return new NotesApiError(
      'INVALID_INPUT',
      'Local or imported media files cannot be sent to the remote transcription server.'
    );
  }
  return new NotesApiError('INVALID_INPUT', PRIVATE_FEED_CAPTURE_NOTICE.message);
}

function hasFreshAdLookupMiss(key: string): boolean {
  const ts = adLookupMissTimestampByKey.get(key);
  if (ts === undefined) return false;
  if (Date.now() - ts >= AD_LOOKUP_MISS_TTL_MS) {
    adLookupMissTimestampByKey.delete(key);
    return false;
  }
  return true;
}

function recordAdLookupMiss(key: string): void {
  if (adLookupMissTimestampByKey.has(key)) {
    adLookupMissTimestampByKey.delete(key);
  }
  adLookupMissTimestampByKey.set(key, Date.now());
  while (adLookupMissTimestampByKey.size > MAX_AD_LOOKUP_MISS_ENTRIES) {
    const oldestKey = adLookupMissTimestampByKey.keys().next().value;
    if (oldestKey === undefined) break;
    adLookupMissTimestampByKey.delete(oldestKey);
  }
}

/**
 * An episode's lookups are no longer misses: its final came another way (a paid note), and the
 * next lookup brings it with its anchors for a downloaded file (DAI alignment, ADR-049).
 */
function clearAdLookupMisses(episodeKey: string): void {
  for (const key of [...adLookupMissTimestampByKey.keys()]) {
    if (key.startsWith(`${episodeKey}|`)) adLookupMissTimestampByKey.delete(key);
  }
}

/** How often a paid link for an item listed in grace may reload the Archive list. */
const STALE_GRACE_REFRESH_MS = 60_000;

/** The grace period to show: the Archive list's, else the server's pricing (else its default). */
export const selectArchiveGraceDays = (s: PineNotesStoreState): number =>
  s.archiveGraceDays ?? s.wallet.pricing.archiveGraceDays;

export const usePineNotesStore = create<PineNotesStoreState>((set, get) => {
  const syncPersonalMarkdown = async (note: EpisodeNote, personal: PersonalNote | null) => {
    const safeNote = withLibraryPrivacy(note);
    const written = await writeNoteMarkdownFile(
      safeNote, getBookmarksForNote(safeNote), get().notes, personal
    ).catch(() => null);
    if (!written || written.filename === note.localMdFilename) return;
    await NotesStorage.updateNoteLocalFilename(note.episodeKey, written.filename).catch(() => {});
    set((s) => notesSlice(s.notes.map((item) =>
      item.episodeKey === note.episodeKey ? { ...item, localMdFilename: written.filename } : item
    )));
  };

  /**
   * Saves a note unless the user deleted it after `startDeleteGen` was read. A delete
   * that lands during the write is replayed, so a deleted note never comes back.
   */
  const persistNoteUnlessDeleted = async (
    note: EpisodeNote,
    startDeleteGen: number
  ): Promise<EpisodeNote | null> => {
    const wasDeleted = () => (noteDeleteGenByKey.get(note.episodeKey) ?? 0) !== startDeleteGen;
    if (wasDeleted()) return null;
    const saved = await persistNote(note);
    if (wasDeleted()) {
      await NotesStorage.deleteNote(note.episodeKey).catch(() => {});
      return null;
    }
    set((s) => notesSlice(upsertInList(s.notes, saved)));
    return saved;
  };

  const requeueForBackfill = async (episodeKey: string) => {
    // Re-read so the requeue keeps any change made while the capture ran.
    const current = get().notes.find((n) => n.episodeKey === episodeKey);
    if (!current) return;
    await persistNoteUnlessDeleted(
      { ...current, status: 'pending_backfill', errorMessage: undefined, updatedAt: Date.now() },
      noteDeleteGenByKey.get(episodeKey) ?? 0
    );
  };

  const recordResolvedAudioHash = (
    episodeKey: string,
    episodeId: string | undefined,
    audioHash: string | undefined
  ) => {
    if (!isValidAudioHash(audioHash)) return;
    set((s) => {
      const nextByKey =
        s.episodeAudioHashByKey[episodeKey] === audioHash
          ? s.episodeAudioHashByKey
          : { ...s.episodeAudioHashByKey, [episodeKey]: audioHash };
      const nextById =
        episodeId && s.episodeAudioHashById[episodeId] !== audioHash
          ? { ...s.episodeAudioHashById, [episodeId]: audioHash }
          : s.episodeAudioHashById;
      if (nextByKey === s.episodeAudioHashByKey && nextById === s.episodeAudioHashById) {
        return s;
      }
      return {
        episodeAudioHashByKey: nextByKey,
        episodeAudioHashById: nextById,
      };
    });
  };

  /**
   * Drops the hashes recorded for an episode before its downloaded file is hashed again: a file
   * replaced at the same address must not meet the times of the one before meanwhile.
   */
  const forgetResolvedAudioHash = (episodeKey: string, episodeId: string | undefined) => {
    set((s) => {
      const byId = episodeId !== undefined && episodeId in s.episodeAudioHashById;
      const byKey = episodeKey in s.episodeAudioHashByKey;
      if (!byId && !byKey) return s;
      const nextById = { ...s.episodeAudioHashById };
      const nextByKey = { ...s.episodeAudioHashByKey };
      if (episodeId !== undefined) delete nextById[episodeId];
      delete nextByKey[episodeKey];
      return { episodeAudioHashById: nextById, episodeAudioHashByKey: nextByKey };
    });
  };

  /** A downloaded file about to be used (download end, or play): its sampled hash, found again. */
  const hashLocalFile = async (input: EpisodeCaptureInput, episodeKey: string): Promise<string | undefined> => {
    if (isValidAudioHash(input.audioHash)) return input.audioHash;
    if (!input.localFilePath) return undefined;
    forgetResolvedAudioHash(episodeKey, input.episodeId);
    return computeLocalFileAudioHash(input.localFilePath);
  };

  // DAI alignment (ADR-049): an episode final's anchors meet the downloaded file a lookup hashed.
  const daiAlign = createDaiAlignStore(get, (patch) => set(patch));
  const adTimes = createAdTimesStore(get, (patch) => set(patch), adTimesEpisodeFor, daiAlign);
  let daiAlignmentsRetryInFlight: Promise<void> | null = null;
  let daiAlignmentsRetryAfterMs = 0;

  /**
   * A ready note's ad times, kept for its episode with the length the server measured on its cut.
   * Its episode's lookups are no longer misses, ad-free or not: the server now has its final (with
   * anchors / full track for a downloaded file, review Carbon F8, Revision 2 F15). Every way a
   * note becomes ready comes here.
   */
  const putNoteAdTimes = async (saved: EpisodeNote): Promise<void> => {
    clearAdLookupMisses(saved.episodeKey);
    if (saved.adSegments?.length || saved.possibleAdSegments?.length) {
      await adTimes.put({
        episodeKey: saved.episodeKey,
        adSegments: saved.adSegments ?? [],
        possibleAdSegments: saved.possibleAdSegments ?? [],
        durationSec: saved.measuredDurationSec,
        partial: false,
      });
    }
    if (!isPrivateSourceForSharing(saved)) {
      const { episode } = findLibraryEpisodeForNote(saved);
      if (episode && episode.downloadStatus === 'downloaded' && episode.localFileUri) {
        const adEp = adTimesEpisodeFor(episode.id);
        if (adEp && adEp.smartSkipMode !== 'off') {
          void daiAlign.noteLocalFile({
            episodeKey: saved.episodeKey,
            episodeId: episode.id,
            localFilePath: episode.localFileUri,
          });
          adTimes.service.fetchAnchorsOnce(saved.episodeKey);
        }
      }
    }
  };

  /**
   * Puts a lookup's answer in the maps as both lookups always did, with the free job's status
   * first: while it runs, its first minutes stay in memory, its job is polled and nothing counts
   * as a miss; when none will run, no ask until the server's time. `hit`: the server has the
   * episode's ad times or is finding them.
   */
  const takeLookupAnswer = async (
    res: AdTimestampsLookupResult,
    ctx: { episodeKey: string; audioHash?: string; attemptKey: string; episodeId?: string; includeAnchors?: boolean }
  ): Promise<{ hit: boolean; adSegments: NoteAdSegment[] }> => {
    const reading = classifyLookup(ctx.episodeKey, res, ctx.audioHash);
    const { update } = reading;
    if (reading.job === 'pending') {
      const adSegments = update ? await adTimes.put(update, res.updatedAt) : [];
      if (ctx.episodeId) adTimes.service.watch(ctx.episodeKey, ctx.episodeId, reading.retryAfterSec);
      return { hit: true, adSegments };
    }
    // An exact match is final and fits this file alone (`lookupUpdate` gives a partial no hash).
    // Its sampled bytes may be another cut's: a download is aligned to the episode's anchors all
    // the same (final check, Carbon F2).
    if (update?.audioHash) {
      adLookupMissTimestampByKey.delete(ctx.attemptKey);
      if (ctx.includeAnchors) adTimes.service.fetchAnchorsOnce(ctx.episodeKey);
      return { hit: true, adSegments: await adTimes.put(update, res.updatedAt) };
    }
    if (reading.job === 'unavailable') adTimes.service.hold(ctx.episodeKey, reading.reason ?? 'unknown', reading.retryAfterSec);
    // A partial no job stands behind: its ads now, and no miss, so the next lookup sees more.
    if (update?.partial) return { hit: false, adSegments: await adTimes.put(update) };
    // The episode's times (or none) are a miss for this exact file, kept for 15 minutes.
    recordAdLookupMiss(ctx.attemptKey);
    if (!update) return { hit: false, adSegments: [] };
    // An ad-free final keeps nothing, yet it is final: no ask follows.
    const adSegments = await adTimes.put(update, res.updatedAt);
    if (reading.job === 'redoable') adTimes.service.rest(ctx.episodeKey, reading.retryAfterSec);
    return { hit: update.adSegments.length > 0 || update.possibleAdSegments.length > 0, adSegments };
  };

  const isNotesPollingEnvironmentActive = (): boolean => {
    if ((AppState?.currentState ?? 'active') !== 'active') return false;
    if (usePineStore.getState().networkBlockKind === 'offline') return false;
    return true;
  };

  const clearJobPollTimer = () => {
    if (jobPollTimer !== null) {
      clearTimeout(jobPollTimer);
      jobPollTimer = null;
    }
  };

  const syncJobPollingTimer = (resetBackoff = false) => {
    if (resetBackoff) {
      jobPollNoProgressStreak = 0;
    }
    clearJobPollTimer();
    if (jobPollInFlight) return;
    const state = get();
    const hasActiveJobs = state.notes.some(hasJobInFlight);
    if (!hasActiveJobs || !state.wallet.creditKey || !isNotesPollingEnvironmentActive()) {
      return;
    }
    const delayMs = nextNotesJobPollDelayMs(jobPollNoProgressStreak);
    jobPollTimer = setTimeout(() => {
      jobPollTimer = null;
      if (!isNotesPollingEnvironmentActive()) return;
      get()
        .pollPendingJobs({ silent: true })
        .catch(() => {});
    }, delayMs);
  };

  /** Saves a note the server answered ready, with its episode-level ad timestamps. */
  const saveServerReadyNote = async (note: EpisodeNote, server: ServerNoteContent): Promise<EpisodeNote> => {
    const saved = await persistNote(applyServerNoteToLocal(note, server));
    set((s) => ({ ...notesSlice(upsertInList(s.notes, saved)), lastError: null }));
    // A note's ad times are episode-level only (never an exact audio match), with the length
    // the server measured on their cut: never the feed's.
    await putNoteAdTimes(saved);
    return saved;
  };

  /** Saves a note whose job runs on the server, and polls it until it settles. */
  const saveInFlightNote = async (
    note: EpisodeNote,
    job: Pick<EpisodeNote, 'jobId' | 'provider' | 'etaSeconds'> & { status: 'queued' | 'processing' }
  ): Promise<EpisodeNote> => {
    const saved = await persistNote({
      ...note,
      status: job.status,
      jobId: job.jobId,
      provider: job.provider,
      etaSeconds: job.etaSeconds,
      errorMessage: undefined,
      updatedAt: Date.now(),
    });
    set((s) => ({ ...notesSlice(upsertInList(s.notes, saved)), lastError: null }));
    syncJobPollingTimer(true);
    return saved;
  };

  /**
   * Whether a top-up for `creditKey` is the key in use's, once any key change saving now has
   * finished: until it is saved, memory still shows the old key.
   */
  const topupKeyOutcome = async (creditKey: string | undefined): Promise<TopupOutcome> => {
    while (keySaveInFlight) await keySaveInFlight.catch(() => {});
    const wallet = get().wallet;
    return isTopupForKeyInUse(wallet, creditKey) ? { applied: true, wallet } : { applied: false, wallet };
  };

  /** Polls every pending top-up once. */
  const reconcileAllPendingTopups = async (): Promise<TopupReconcile> => {
    const pending: PendingTopupRecord[] = await NotesStorage.loadPendingTopups();
    let settledCount = 0;
    const processingIds: string[] = [];
    for (const rec of pending) {
      const found = await reconcilePendingTopup(rec);
      if (found === 'credited') settledCount++;
      if (found === 'processing') processingIds.push(rec.invoiceId);
    }
    return { settledCount, processingIds };
  };

  /**
   * Polls one pending top-up, always with the key it was created for (one that names no key,
   * with the key in use, and credited only to it): `credited` is to the key in use.
   */
  const reconcilePendingTopup = async (rec: PendingTopupRecord): Promise<'credited' | 'processing' | null> => {
    const key = rec.creditKey ?? get().wallet.creditKey;
    if (!key) return dropUnanswered(rec);
    try {
      const res = await pollTopupStatus({ invoiceId: rec.invoiceId, creditKey: key });
      // Final for any key: one no longer in use keeps the credits on the server.
      if (res.settled || res.credited) {
        const { applied } = await get().settleTopupInvoice({ ...rec, creditKey: key }, res);
        return applied ? 'credited' : null;
      }
      if (res.status === 'Processing') return 'processing';
      await dropUnpaidTopup(rec, res.status);
    } catch (err) {
      // A refunded top-up never credits: stop asking.
      if (isRefundedTopupError(err)) await NotesStorage.removePendingTopup(rec.invoiceId).catch(() => {});
      else await dropUnanswered(rec);
    }
    return null;
  };

  /** Not answered: asked again at the next foreground or launch, until it may stop (`mayStopPolling`). */
  const dropUnanswered = async (rec: PendingTopupRecord): Promise<null> => {
    if (mayStopPolling(rec, get().wallet.creditKey, Date.now())) {
      await NotesStorage.removePendingTopup(rec.invoiceId).catch(() => {});
    }
    return null;
  };

  /** Throws `KeyReplacementError` when putting `nextKey` in use needs an answer from the listener. */
  const checkKeyReplacement = async (nextKey: string, accepted: ReplacementRisk | null): Promise<void> => {
    const pending = await NotesStorage.loadPendingTopups().catch(() => null);
    const risk = replacementRiskToConfirm(get().wallet, nextKey, pending, accepted);
    if (risk) throw new KeyReplacementError(risk);
  };

  /**
   * Resolves once memory shows the wallet this device holds; every key made, restored or removed
   * waits for it, and so does every top-up check. Throws `WalletUnreadError` when it can't be read:
   * a failed startup (each call tries it again), or a key that may be saved but can't be loaded.
   */
  const requireReadWallet = async (): Promise<void> => {
    if (!get().initialized) await get().initializeNotes();
    if (!get().initialized) throw new WalletUnreadError();
    while (keySaveInFlight) await keySaveInFlight.catch(() => {});
    if (get().wallet.creditKey) return;
    const seq = walletMutationSeq;
    const missed = await findMissedCreditKey().catch(() => 'unread' as const);
    if (missed === 'unread') throw new WalletUnreadError();
    if (!missed) return;
    const wallet = await NotesStorage.loadWalletState().catch(() => null);
    if (!mayStillSaveWallet(seq)) return requireReadWallet();
    if (wallet?.creditKey !== missed) throw new WalletUnreadError();
    walletMutationSeq += 1;
    set({ wallet });
    // A backup written meanwhile may lack this key.
    notifyWalletBackupChanged();
  };

  /**
   * A restored key's top-ups, once it is in use: the server credits one paid while the key was
   * away only when it is polled. A reconcile that began before the restore is waited out, never
   * taken for this one: it loaded its records, and may have settled one, before the key was in
   * use. A top-up settled for a key not in use meanwhile may have reached the server after the
   * restore read the balance, so the balance is read again.
   */
  const reconcileRestoredKey = async (settledOffKeyBefore: number): Promise<NotesWalletState> => {
    while (reconcileTopupsRun) await reconcileTopupsRun;
    const settledMeanwhile = topupsSettledOffKey !== settledOffKeyBefore;
    await get()
      .reconcilePendingTopups()
      .catch(() => {});
    return settledMeanwhile ? get().refreshWalletBalance() : get().wallet;
  };

  /**
   * Puts a restored key in use, saved first: a failed save changes nothing and throws
   * `WalletSaveError`, so the key-change hooks (the old Archive and progress cleared, the new
   * list fetched and cached) never run for a key the next launch would not load. No save of
   * the old wallet lands meanwhile (`keySaveInFlight`), and one that answers later is dropped.
   */
  const putRestoredWalletInUse = async (wallet: NotesWalletState): Promise<void> => {
    walletMutationSeq += 1;
    const saving = NotesStorage.saveWalletState(wallet);
    keySaveInFlight = saving;
    try {
      await saving;
    } catch (err) {
      throw new WalletSaveError(err);
    } finally {
      if (keySaveInFlight === saving) keySaveInFlight = null;
    }
    set({ wallet, walletInvalid: false, lastError: null });
    syncJobPollingTimer();
    notifyWalletBackupChanged();
  };

  /**
   * Shows a balance the server sent for `request`, and saves it unless another wallet change
   * came after the request was sent (`mayStillSaveWallet`): the change saves its own state.
   */
  const persistBalanceUpdate = async (
    request: WalletRequest,
    balanceMicros?: number,
    balanceUsd?: number
  ): Promise<void> => {
    if (balanceMicros === undefined || !request.creditKey) return;
    const current = get().wallet;
    // Discard stale responses from a previously active wallet after key restore/disconnect!
    if (current.creditKey !== request.creditKey) return;
    const save = mayStillSaveWallet(request.seq);
    walletMutationSeq += 1;
    const nextWallet: NotesWalletState = {
      ...current,
      balanceMicros: Math.max(0, Math.round(balanceMicros)),
      balanceUsd:
        balanceUsd !== undefined ? Math.max(0, balanceUsd) : microsToUsd(balanceMicros),
      lastSyncedAt: Date.now(),
    };
    set({
      wallet: nextWallet,
      ...(nextWallet.balanceMicros <= 0 ? { lastDepletedAt: Date.now() } : {}),
    });
    if (save) await NotesStorage.saveWalletState(nextWallet).catch(() => {});
  };

  /**
   * Puts `valid` in use once the server knows it. `check` throws when the switch may not happen;
   * it runs before the server is asked, and again right before the switch.
   */
  const switchToVerifiedKey = async (valid: string, check: () => Promise<void>): Promise<NotesWalletState> => {
    const settledOffKeyBefore = topupsSettledOffKey;
    // Never switches keys under a store credit in progress, nor before a Lightning invoice
    // being made for the key in use is saved (see appStoreService.ts).
    const verified = await appStoreCredits.afterCredits(async () => {
      await requireReadWallet();
      await check();
      const fresh = await getNotesWalletBalanceApi(valid);
      // Again: a payment may have settled on the key in use while the server answered.
      await requireReadWallet();
      await check();
      await putRestoredWalletInUse(fresh);
      return fresh;
    });
    const wallet = await reconcileRestoredKey(settledOffKeyBefore);
    get()
      .refreshArchiveList()
      .catch(() => {});
    return wallet.creditKey === valid ? wallet : verified;
  };

  /** The wallet epoch whose Archive list is being fetched, if any. */
  let archiveRefreshEpoch: number | null = null;
  /** A refresh was asked for while one ran: that one runs once more when it ends. */
  let archiveRefreshAgain = false;
  /**
   * Counts the Archive changes this device made (a delete, a stored copy, a link). A list
   * asked for before one is older than the change and is not applied.
   */
  let archiveChangeSeq = 0;

  /**
   * One request for the wallet's Archive list. Applied only while the wallet of `epoch` is
   * current and nothing changed since it was asked; an outdated answer asks once more.
   */
  const fetchArchiveList = async (creditKey: string, epoch: number): Promise<void> => {
    const askedAtChange = archiveChangeSeq;
    try {
      const res = await listArchivedEpisodesApi({ creditKey });
      if (!walletEpoch.isCurrent(epoch)) return;
      if (archiveChangeSeq !== askedAtChange) {
        archiveRefreshAgain = true;
        return;
      }
      applyArchiveSnapshot(keepLocalArchiveDetails(res.items, get().archivedEpisodes), {
        totalBytes: res.totalBytes,
        monthlyCostMicros: res.monthlyCostMicros,
        inGraceCount: res.inGraceCount,
        earliestGraceUntilMs: res.earliestGraceUntilMs,
        configured: res.configured,
        graceDays: res.graceDays,
      });
    } catch (err) {
      if (!walletEpoch.isCurrent(epoch) || !(err instanceof NotesApiError)) return; // Offline: keep the cached list.
      if (err.code === 'NOT_CONFIGURED') set({ archiveConfigured: false });
      if (err.code === 'UNAUTHORIZED') set({ walletInvalid: true, lastError: WALLET_INVALID_MESSAGE });
    }
  };
  let lastStaleGraceRefreshAt = 0;

  /**
   * A link came for an item the cached list shows in grace: credits were added (perhaps on
   * another device), so reload the list and stop asking for them. At most once a minute.
   */
  const refreshStaleGraceList = () => {
    const now = Date.now();
    if (now - lastStaleGraceRefreshAt < STALE_GRACE_REFRESH_MS) return;
    lastStaleGraceRefreshAt = now;
    get().refreshArchiveList().catch(() => {});
  };

  const applyArchiveSnapshot = (
    items: ArchivedEpisodeItem[],
    extras?: Partial<Pick<ArchiveListResponse, 'totalBytes' | 'monthlyCostMicros' | 'inGraceCount' | 'earliestGraceUntilMs' | 'configured' | 'graceDays'>>
  ) => {
    const grace = items.filter((it) => it.status === 'grace');
    const graceTimes = grace
      .map((it) => it.graceUntilMs)
      .filter((v): v is number => typeof v === 'number')
      .sort((a, b) => a - b);
    set({
      archivedEpisodes: items,
      archiveTotalBytes: extras?.totalBytes ?? items.reduce((n, it) => n + it.bytes, 0),
      archiveMonthlyCostMicros:
        extras?.monthlyCostMicros ?? items.reduce((n, it) => n + it.monthlyCostMicros, 0),
      archiveInGraceCount: extras?.inGraceCount ?? grace.length,
      archiveEarliestGraceUntilMs:
        extras?.earliestGraceUntilMs !== undefined
          ? extras.earliestGraceUntilMs
          : (graceTimes[0] ?? null),
      ...(extras?.configured !== undefined ? { archiveConfigured: extras.configured } : {}),
      // A list without a grace period clears the last one: it may be another server's or key's.
      ...(extras?.graceDays !== undefined ? { archiveGraceDays: extras.graceDays } : {}),
    });
    // Written only for a loaded key, tagged with its wallet: a relaunch under another key never
    // shows this list. With no key (one that could not be read yet, as in an iOS launch before
    // the first unlock, or a disconnect) the stored list stays as it is, private feeds and all.
    const { creditKey } = get().wallet;
    if (creditKey) NotesStorage.saveArchivedEpisodes(items, archiveWalletTag(creditKey)).catch(() => {});
  };

  const isPolledItemStillLive = (
    episodeKey: string,
    expectedJobId: string,
    startDeleteGen: number
  ): boolean => {
    if ((noteDeleteGenByKey.get(episodeKey) ?? 0) !== startDeleteGen) {
      return false;
    }
    const live = get().notesByKey[episodeKey];
    return Boolean(
      live &&
        live.jobId === expectedJobId &&
        (live.status === 'queued' || live.status === 'processing')
    );
  };

  return {
    initialized: false,
    notes: [],
    notesByKey: {},
    personalNotes: {},
    personalNotesLoadFailed: false,
    exactAdSegmentsByAudioHash: {},
    exactPossibleAdSegmentsByAudioHash: {},
    episodeAudioHashById: {},
    episodeAudioHashByKey: {},
    alignedAdSegmentsByFile: {},
    alignedPossibleAdSegmentsByFile: {},
    divergentFiles: {},
    alignedShowRunsByFile: {},
    alignedVersionByFile: {},
    daiAlignmentsLoaded: false,
    episodeContentHashById: {},
    adSegmentsByKey: {},
    possibleAdSegmentsByKey: {},
    adDurationSecByKey: {},
    wallet: { ...EMPTY_NOTES_WALLET },
    walletInvalid: false,
    preferences: { ...DEFAULT_NOTES_PREFERENCES },
    archivePreferences: { ...DEFAULT_ARCHIVE_PREFERENCES, excludedFeedUrls: [] },
    archivedEpisodes: [],
    archiveTotalBytes: 0,
    archiveMonthlyCostMicros: 0,
    archiveInGraceCount: 0,
    archiveEarliestGraceUntilMs: null,
    archiveGraceDays: null,
    archiveConfigured: true,
    isRefreshingArchive: false,
    isRefreshingBalance: false,
    isPollingJobs: false,
    lastError: null,
    lastDepletedAt: null,
    topupsLogged: 0,

    async initializeNotes() {
      watchNetworkRecovery();
      watchAdTimesAudience();
      if (get().initialized) return;
      if (!initNotesPromise) {
        initNotesPromise = (async () => {
          const [
            notes,
            personalNotesList,
            wallet,
            storedPreferences,
            archivePreferences,
            storedArchive,
            cachedSplit,
            alignedRecords,
          ] = await Promise.all([
            NotesStorage.loadAllNotes(),
            NotesStorage.loadPersonalNotes().catch(() => null),
            NotesStorage.loadWalletState(),
            NotesStorage.loadStoredPreferences(),
            NotesStorage.loadArchivePreferences().catch(() => ({
              ...DEFAULT_ARCHIVE_PREFERENCES,
              excludedFeedUrls: [] as string[],
            })),
            NotesStorage.loadArchivedEpisodes().catch(() => ({ wallet: null, items: [] as ArchivedEpisodeItem[] })),
            NotesStorage.loadCachedAdTimestampsSplit().catch(() => ({
              byEpisodeKey: {} as Record<string, NoteAdSegment[]>,
              byAudioHash: {} as Record<string, NoteAdSegment[]>,
              possibleByEpisodeKey: {} as Record<string, NoteAdSegment[]>,
              possibleByAudioHash: {} as Record<string, NoteAdSegment[]>,
              durationSecByEpisodeKey: {} as Record<string, number>,
              renewEpisodeKeys: [] as string[],
            })),
            // Kept alignments of downloaded files, before the store counts as ready (no
            // alignment runs at launch): a play right after launch finds them. Track load
            // failure explicitly so a failed v2 query never authorizes unsafe fallback skips (Astra F7).
            NotesStorage.loadSettledDaiAlignments().then(
              (records) => ({ ok: true as const, records }),
              () => ({ ok: false as const, records: [] as AnyDaiAlignmentRecord[] })
            ),
          ]);
          // Another wallet's cached list (a key restore whose save failed) shows nothing.
          const archivedCache = itemsForWallet(storedArchive, wallet.creditKey);
          const personalNotesLoadFailed = personalNotesList === null;
          const personalNotesByKey: Record<string, PersonalNote> = {};
          for (const pn of personalNotesList ?? []) {
            personalNotesByKey[pn.episodeKey] = pn;
          }
          const sorted = sortNotesList(notes);
          // Notes on disk, not the key alone: an iOS reinstall finds the key in the keychain.
          const preferences = resolveStoredNotesPreferences(
            storedPreferences,
            isOlderPaidInstall({
              hasCreditKey: Boolean(wallet.creditKey),
              storedNoteCount: notes.length,
            })
          );
          if (!storedPreferences) {
            // Settle the default once, so a later top-up never turns Automatic Notes on.
            await NotesStorage.savePreferences(preferences).catch(() => {});
          }
          walletMutationSeq += 1;
          adTimes.renew(cachedSplit.renewEpisodeKeys);
          set({
            initialized: true,
            ...notesSlice(sorted),
            personalNotes: personalNotesByKey,
            personalNotesLoadFailed,
            exactAdSegmentsByAudioHash: cachedSplit.byAudioHash,
            exactPossibleAdSegmentsByAudioHash: cachedSplit.possibleByAudioHash,
            // Each cached row's ad times with its own length. A note's ad times stay on the
            // note, with the note's length: playback resolves the two apart, never one cut's
            // times with another cut's length.
            adSegmentsByKey: cachedSplit.byEpisodeKey,
            possibleAdSegmentsByKey: cachedSplit.possibleByEpisodeKey,
            adDurationSecByKey: cachedSplit.durationSecByEpisodeKey,
            ...withAlignedRecords(get(), alignedRecords.records),
            daiAlignmentsLoaded: alignedRecords.ok,
            wallet,
            preferences,
            archivePreferences,
          });
          applyArchiveSnapshot(archivedCache);
          syncJobPollingTimer();
          // One-time background move of flat legacy `.md` files into per-show folders.
          moveLegacyNoteFiles(sorted, async (moved, fromFilename) => {
            if (!moved.localMdFilename) return false;
            const updated = await NotesStorage.updateNoteLocalFilename(
              moved.episodeKey,
              moved.localMdFilename,
              fromFilename
            );
            if (!updated) return false;
            set((s) =>
              notesSlice(
                s.notes.map((item) =>
                  item.episodeKey === moved.episodeKey && item.localMdFilename === fromFilename
                    ? { ...item, localMdFilename: moved.localMdFilename }
                    : item
                )
              )
            );
            return true;
          }).catch(() => {});
          if (wallet.creditKey && (archivePreferences.enabled || archivedCache.length > 0)) {
            get()
              .refreshArchiveList()
              .catch(() => {});
          }

          // Reconcile any persisted pending Lightning top-ups from before an app restart
          get()
            .reconcilePendingTopups()
            .catch(() => {});
          // Credit any App Store / Google Play purchases left unfinished, and listen for new ones
          appStoreCredits.start();

          // Quiet background sync of live balance & pricing (never blocks startup offline)
          get()
            .refreshWalletBalance()
            .catch(() => {});
          if (notes.some(hasJobInFlight) && isNotesPollingEnvironmentActive()) {
            get()
              .pollPendingJobs({ silent: true })
              .catch(() => {});
          }
        })().catch((err) => {
          // Keep `initialized: false` so a transient startup read error remains retryable!
          initNotesPromise = null;
          set({
            initialized: false,
            lastError: err instanceof Error ? err.message : String(err),
          });
        });
      }
      await initNotesPromise;
    },

    async reconcilePendingTopups() {
      // Before startup has read the wallet, every invoice looks like a removed key's, and its record
      // would go. Startup's own call comes once `initialized` is set, so it never waits on itself.
      if (!get().initialized) await get().initializeNotes();
      if (!get().initialized) return NO_TOPUPS;
      if (reconcileTopupsRun) return reconcileTopupsRun;
      if (NotesStorage.hasPendingTopupsHint() === false) return NO_TOPUPS;
      try {
        // The same goes for a key that is saved but could not be loaded.
        await requireReadWallet();
      } catch {
        return NO_TOPUPS;
      }
      // Another call may have begun its run meanwhile.
      if (reconcileTopupsRun) return reconcileTopupsRun;
      const run = reconcileAllPendingTopups().catch(() => NO_TOPUPS);
      reconcileTopupsRun = run;
      try {
        return await run;
      } finally {
        reconcileTopupsRun = null;
      }
    },

    async refreshWalletBalance() {
      // Never hit `/health` or persist wallet metadata before startup hydration finishes;
      // otherwise a pre-hydration refresh could race with SecureStore/disk key loading.
      if (!get().initialized) {
        return get().wallet;
      }
      if (appStoreCredits.enabled) {
        appStoreCredits.replay().catch(() => {});
      }
      if (!get().wallet.creditKey) {
        try {
          await requireReadWallet();
        } catch {
          // A row saved now would name no key, over the saved key's cached balance.
          return get().wallet;
        }
      }
      // Unknown (null) after a launch that could not read the key: startup's check stopped early.
      if (NotesStorage.hasPendingTopupsHint() !== false) {
        get()
          .reconcilePendingTopups()
          .catch(() => {});
      }
      const startSeq = walletMutationSeq;
      const current = get().wallet;
      const startKey = current.creditKey;
      set({ isRefreshingBalance: true, lastError: get().walletInvalid ? get().lastError : null });
      try {
        if (startKey) {
          const fresh = await getNotesWalletBalanceApi(startKey);
          // Discard stale response if wallet was restored, topped up, or disconnected mid-flight!
          if (!mayStillSaveWallet(startSeq) || get().wallet.creditKey !== startKey) {
            return get().wallet;
          }
          set({ wallet: fresh, walletInvalid: false });
          await NotesStorage.saveWalletState(fresh);
          syncJobPollingTimer();
          return fresh;
        }
        // No wallet yet: still fetch live pricing from `/health` without creating an account
        const health = await checkNotesHealthApi();
        if (!mayStillSaveWallet(startSeq) || get().wallet.creditKey !== startKey) {
          return get().wallet;
        }
        const updated: NotesWalletState = {
          ...get().wallet,
          pricing: health.pricing,
          lastSyncedAt: Date.now(),
        };
        set({ wallet: updated });
        await NotesStorage.saveWalletState(updated).catch(() => {});
        return updated;
      } catch (err) {
        // Offline / transient network errors keep cached wallet & notes untouched
        if (
          err instanceof NotesApiError &&
          err.code === 'UNAUTHORIZED' &&
          walletMutationSeq === startSeq &&
          get().wallet.creditKey === startKey
        ) {
          set({ walletInvalid: true, lastError: WALLET_INVALID_MESSAGE });
        }
        return get().wallet;
      } finally {
        set({ isRefreshingBalance: false });
      }
    },

    requireReadWallet,

    async ensureWalletCreated() {
      // Never over a key that could not be read: saving the new one would lose it.
      await requireReadWallet();
      const existingKey = get().wallet.creditKey;
      if (existingKey) return existingKey;
      // In-flight lock: concurrent callers share one creation so we never mint duplicate wallets.
      if (ensureWalletInFlight) return ensureWalletInFlight;
      ensureWalletInFlight = (async () => {
        const created = await createNotesWalletApi();
        // A key may have been restored while we were creating; never overwrite it, also while
        // the restore is still saving it (it shows the key only once saved).
        while (keySaveInFlight) await keySaveInFlight.catch(() => {});
        const concurrentKey = get().wallet.creditKey;
        if (concurrentKey) return concurrentKey;
        // Persist BEFORE exposing/returning so a payment can never outlive its key.
        await NotesStorage.saveWalletState(created);
        walletMutationSeq += 1;
        set({ wallet: created, walletInvalid: false, lastError: null });
        notifyWalletBackupChanged();
        return created.creditKey!;
      })();
      try {
        return await ensureWalletInFlight;
      } finally {
        ensureWalletInFlight = null;
      }
    },

    async applyTopupResult(params) {
      // A key change saving now is newer than this result, and memory still shows the old key.
      while (keySaveInFlight) await keySaveInFlight.catch(() => {});
      const prev = get().wallet;
      if (!isTopupForKeyInUse(prev, params.creditKey)) return { applied: false, wallet: prev };
      const overlapped = params.askedAtSeq !== undefined && params.askedAtSeq !== walletMutationSeq;
      walletMutationSeq += 1;
      const answerMicros = Math.max(0, Math.round(params.balanceMicros));
      const keepShown = overlapped && prev.balanceMicros > answerMicros;
      const safeMicros = keepShown ? prev.balanceMicros : answerMicros;
      const nextWallet: NotesWalletState = {
        ...prev,
        balanceMicros: safeMicros,
        balanceUsd:
          params.balanceUsd !== undefined && !keepShown
            ? Math.max(0, params.balanceUsd)
            : microsToUsd(safeMicros),
        lastSyncedAt: Date.now(),
      };
      set({ wallet: nextWallet, walletInvalid: false, lastError: null });
      // Not waited for: a store credit applies its balance on the chain that key changes wait on.
      if (overlapped) get().refreshWalletBalance().catch(() => {});
      await NotesStorage.saveWalletState(nextWallet);
      syncJobPollingTimer();
      return { applied: true, wallet: nextWallet };
    },

    async settleTopupInvoice(invoice, status) {
      const { balanceMicros, balanceUsd, askedAtSeq } = status;
      const outcome =
        balanceMicros === undefined
          ? await topupKeyOutcome(invoice.creditKey)
          : await get().applyTopupResult({ creditKey: invoice.creditKey, balanceMicros, balanceUsd, askedAtSeq });
      if (outcome.applied) await recordLightningTopup(invoice, status);
      // A record left by a failed delete is polled again: the server credits an invoice once.
      await NotesStorage.removePendingTopup(invoice.invoiceId).catch(() => {});
      // Without the server's balance nothing is added here: two polls of one invoice would count
      // it twice. The server's balance has it, for the invoice's key if still in use once read.
      const settled =
        outcome.applied && balanceMicros === undefined
          ? await get()
              .refreshWalletBalance()
              .then(() => topupKeyOutcome(invoice.creditKey))
          : outcome;
      if (!settled.applied) topupsSettledOffKey += 1;
      return settled;
    },

    applyRequestBalance: (request, balanceMicros, balanceUsd) =>
      persistBalanceUpdate(request, balanceMicros, balanceUsd),

    async restoreCreditKey(rawKey, acceptedRisk) {
      const valid = normalizeCreditKey(rawKey);
      if (!valid) {
        throw new NotesApiError(
          'INVALID_INPUT',
          "That doesn't look like a valid recovery key. Please paste the full key."
        );
      }
      return switchToVerifiedKey(valid, async () => {
        if (acceptedRisk !== undefined) await checkKeyReplacement(valid, acceptedRisk);
      });
    },

    async adoptBackupCreditKey(rawKey, mayReplace = () => true) {
      const valid = normalizeCreditKey(rawKey);
      if (!valid) return 'unrecognized';
      // On the credit chain, right before each switch: any wallet change since the adoption
      // began wins over the backup, and so does a key it may not replace. So do credits on the
      // key in use, also ones a balance refresh showed meanwhile (that is no counted change), and
      // a top-up still pending on it: nobody is asked here.
      let startSeq = -1;
      const checkStillWanted = async () => {
        await requireReadWallet();
        const pending = await NotesStorage.loadPendingTopups().catch(() => null);
        const { wallet } = get();
        if (walletMutationSeq !== startSeq || !mayReplace(wallet.creditKey)) throw new AdoptionSupersededError();
        const risk = replacementRiskToConfirm(wallet, valid, pending, null);
        if (!risk) return;
        if (risk.balanceMicros > 0 || risk.pendingIds?.length) throw new AdoptionSupersededError();
        if (risk.pendingIds === null) throw new WalletUnreadError();
      };
      try {
        // Loading sets the wallet and moves `walletMutationSeq`: an adoption begun before it
        // ends would answer `superseded`. Nothing is adopted over an unread wallet.
        await requireReadWallet();
        startSeq = walletMutationSeq;
        try {
          await switchToVerifiedKey(valid, checkStillWanted);
          return 'verified';
        } catch (err) {
          if (err instanceof NotesApiError && err.code === 'UNAUTHORIZED') return 'unrecognized';
          if (isAdoptionStop(err)) throw err;
        }
        // Offline (or the server failed): the key alone, its balance unknown until a refresh.
        return await appStoreCredits.afterCredits<BackupKeyOutcome>(async () => {
          await checkStillWanted();
          await putRestoredWalletInUse(unverifiedWallet(get().wallet, valid));
          return 'unverified';
        });
      } catch (err) {
        if (err instanceof AdoptionSupersededError) return 'superseded';
        // This device could not save the key, or could not read its own: nothing changed.
        if (isAdoptionStop(err)) return 'not_saved';
        throw err;
      }
    },

    async disconnectCreditKey() {
      // NEVER deletes or locks any stored notes, transcripts, or `.md` files!
      clearAutoCaptureHolds();
      await appStoreCredits.afterCredits(async () => {
        await requireReadWallet();
        walletMutationSeq += 1;
        const nextWallet: NotesWalletState = {
          ...EMPTY_NOTES_WALLET,
          pricing: get().wallet.pricing,
        };
        const saving = NotesStorage.saveWalletState(nextWallet, { clearKey: true });
        keySaveInFlight = saving;
        try {
          await saving;
        } finally {
          if (keySaveInFlight === saving) keySaveInFlight = null;
        }
        set({ wallet: nextWallet, walletInvalid: false, lastError: null });
        syncJobPollingTimer();
        notifyWalletBackupChanged();
      });
    },

    async updatePreferences(patch) {
      if (!get().initialized) {
        await get().initializeNotes();
      }
      const prev = get().preferences;
      const next: NotesPreferences = {
        ...prev,
        ...patch,
        excludedFeedUrls:
          patch.excludedFeedUrls !== undefined
            ? normalizeExcludedFeedUrls(patch.excludedFeedUrls)
            : prev.excludedFeedUrls,
      };
      set({ preferences: next });
      await NotesStorage.savePreferences(next);
    },

    async setPodcastExcluded(feedUrl, excluded) {
      if (!get().initialized) {
        await get().initializeNotes();
      }
      const target = canonicalizeUrlWithoutQuery(feedUrl, true);
      if (!target) return;

      const prev = get().preferences;
      const nextExcluded = toggleExcludedFeedUrl(prev.excludedFeedUrls, target, excluded);
      const nextPrefs: NotesPreferences = {
        ...prev,
        excludedFeedUrls: nextExcluded,
      };
      set({ preferences: nextPrefs });
      await NotesStorage.savePreferences(nextPrefs);

      if (excluded) {
        await NotesStorage.clearPendingBackfillNotesForFeed(target);
        set((s) =>
          notesSlice(
            s.notes.filter(
              (n) =>
                !(
                  n.status === 'pending_backfill' &&
                  canonicalizeUrlWithoutQuery(n.feedUrl, true) === target
                )
            )
          )
        );
      }
    },

    async setArchiveEnabled(enabled) {
      if (!get().initialized) await get().initializeNotes();
      const next: ArchivePreferences = { ...get().archivePreferences, enabled };
      set({ archivePreferences: next });
      await NotesStorage.saveArchivePreferences(next);
      if (enabled && get().wallet.creditKey) {
        get()
          .refreshArchiveList()
          .catch(() => {});
      }
    },

    async setArchivePodcastExcluded(feedUrl, excluded) {
      if (!get().initialized) await get().initializeNotes();
      const target = canonicalizeUrlWithoutQuery(feedUrl, true);
      if (!target) return;
      const prev = get().archivePreferences;
      const next: ArchivePreferences = {
        ...prev,
        excludedFeedUrls: toggleExcludedFeedUrl(prev.excludedFeedUrls, target, excluded),
      };
      set({ archivePreferences: next });
      await NotesStorage.saveArchivePreferences(next);
    },

    async setAllArchivePodcastsEnabled() {
      if (!get().initialized) await get().initializeNotes();
      const next: ArchivePreferences = { ...get().archivePreferences, excludedFeedUrls: [] };
      set({ archivePreferences: next });
      await NotesStorage.saveArchivePreferences(next);
    },

    async setAllArchivePodcastsDisabled(feedUrls) {
      if (!get().initialized) await get().initializeNotes();
      const prev = get().archivePreferences;
      const next: ArchivePreferences = {
        ...prev,
        excludedFeedUrls: normalizeExcludedFeedUrls([...prev.excludedFeedUrls, ...feedUrls]),
      };
      set({ archivePreferences: next });
      await NotesStorage.saveArchivePreferences(next);
    },

    async refreshArchiveList() {
      const creditKey = get().wallet.creditKey;
      if (!creditKey) return;
      const epoch = walletEpoch.current();
      // One refresh per epoch (an older key's must not hold back the new key's). Asks made
      // while it runs become one more run after it: they may follow a change it predates.
      if (get().isRefreshingArchive && archiveRefreshEpoch === epoch) {
        archiveRefreshAgain = true;
        return;
      }
      archiveRefreshEpoch = epoch;
      set({ isRefreshingArchive: true });
      try {
        do {
          archiveRefreshAgain = false;
          // An answer for an older epoch is dropped, even when the key is that one again.
          await fetchArchiveList(creditKey, epoch);
        } while (archiveRefreshAgain && walletEpoch.isCurrent(epoch));
      } finally {
        if (archiveRefreshEpoch === epoch) {
          archiveRefreshEpoch = null;
          set({ isRefreshingArchive: false });
        }
      }
    },

    resetArchiveForNewKey() {
      archiveRefreshEpoch = null;
      archiveRefreshAgain = false;
      // The old key's failures say nothing about the new key's Archive.
      archiveFailureCooldown.clear();
      applyArchiveSnapshot([], {
        totalBytes: 0,
        monthlyCostMicros: 0,
        inGraceCount: 0,
        earliestGraceUntilMs: null,
        graceDays: null,
      });
      set({ isRefreshingArchive: false });
      if (get().wallet.creditKey) get().refreshArchiveList().catch(() => {});
    },

    async archiveEpisodeNow(input, runEpoch) {
      if (!get().initialized) await get().initializeNotes();
      // Asked for under a replaced key (a bulk run): never bill the new one.
      if (runEpoch !== undefined && !walletEpoch.isCurrent(runEpoch)) return null;
      const epoch = walletEpoch.current();
      const creditKey = get().wallet.creditKey;
      if (!creditKey || get().wallet.balanceMicros <= 0) {
        throw new NotesApiError('INSUFFICIENT_CREDITS', 'Add credits to continue.');
      }
      const mediaUrl = (input.mediaUrl ?? '').trim();
      if (input.isImportedMedia || !/^https?:\/\//i.test(mediaUrl)) return null;
      if (
        get().preferences.skipPrivateFeeds &&
        isPrivateEpisodeForNotes({
          feedUrl: input.feedUrl,
          mediaUrl,
          username: input.username,
          hasPassword: input.hasPassword,
          isImportedMedia: input.isImportedMedia,
        })
      ) {
        return null;
      }
      // Under any key it may have been archived with, by the library's own rule for its episodes.
      const already = findCopyBeforeArchiving({ ...input, mediaUrl }, get().archivedEpisodes, libraryCaptureOf(input));
      if (already) return already;
      // A private feed sends no feed, guid or artwork: it is keyed by audio address and guid hash.
      const body = buildArchiveStoreInput({ ...input, mediaUrl });
      // By the episode, not its server key: a listing answer between two asks changes the key, and
      // both would buy a copy (ADR-047, review: Astra F3).
      const inFlightKey = `${epoch}:${captureEpisodeKey({ feedUrl: input.feedUrl, episodeGuid: input.episodeGuid, mediaUrl })}`;
      if (archiveInFlight.has(inFlightKey)) return null;
      archiveInFlight.add(inFlightKey);
      const sent = walletRequest(creditKey);
      try {
        const res = await archiveEpisodeApi({ creditKey, input: body });
        // The key changed meanwhile: the copy went to an Archive this device no longer shows.
        if (!walletEpoch.isCurrent(epoch)) return null;
        const item: ArchivedEpisodeItem | null = res.item
          ? {
              ...res.item,
              podcastTitle: res.item.podcastTitle ?? input.podcastTitle,
              episodeTitle: res.item.episodeTitle ?? input.episodeTitle,
              feedUrl: res.item.feedUrl ?? (input.feedUrl || undefined),
              // Trimmed, as the copy index and every lookup read a guid.
              guid: res.item.guid ?? (input.episodeGuid?.trim() || undefined),
              artworkUrl: res.item.artworkUrl ?? input.artworkUrl,
              // Also kept on this device: an older server or a private feed lists fewer details.
              publishedAtMs: res.item.publishedAtMs ?? (input.publishedAt || undefined),
              durationSec: res.item.durationSec ?? (input.durationSec || undefined),
            }
          : null;
        // List first, balance second: no wait may come between the epoch check and the list.
        archiveChangeSeq += 1;
        if (item) {
          const rest = get().archivedEpisodes.filter((it) => it.episodeKey !== item.episodeKey);
          applyArchiveSnapshot([item, ...rest]);
        }
        get()
          .refreshArchiveList()
          .catch(() => {});
        await persistBalanceUpdate(sent, res.balanceMicros);
        return item;
      } catch (err) {
        if (!walletEpoch.isCurrent(epoch)) return null;
        if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
          await persistBalanceUpdate(sent, 0);
        } else {
          // The copy may exist though the answer was lost: the list shows it, under either key,
          // before another ask could buy a second (`findCopyBeforeArchiving`).
          get()
            .refreshArchiveList()
            .catch(() => {});
        }
        throw err;
      } finally {
        archiveInFlight.delete(inFlightKey);
      }
    },

    async maybeAutoArchiveEpisode(input) {
      try {
        if (!get().initialized) await get().initializeNotes();
        const state = get();
        if (!state.archivePreferences.enabled || !state.archiveConfigured) return;
        if (!state.wallet.creditKey || state.wallet.balanceMicros <= 0) return;
        if (isPodcastExcludedFromNotes(input.feedUrl, state.archivePreferences.excludedFeedUrls)) {
          return;
        }
        const mediaUrl = (input.mediaUrl ?? '').trim();
        if (input.isImportedMedia || !/^https?:\/\//i.test(mediaUrl)) return;
        if (
          state.preferences.skipPrivateFeeds &&
          isPrivateEpisodeForNotes({
            feedUrl: input.feedUrl,
            mediaUrl,
            username: input.username,
            hasPassword: input.hasPassword,
            isImportedMedia: input.isImportedMedia,
          })
        ) {
          return;
        }
        if (findCopyBeforeArchiving({ ...input, mediaUrl }, state.archivedEpisodes, libraryCaptureOf(input))) return;
        const episodeKey = captureEpisodeKey({ ...input, mediaUrl });
        const failedAt = archiveFailureCooldown.get(episodeKey);
        if (failedAt !== undefined && Date.now() - failedAt < ARCHIVE_FAILURE_COOLDOWN_MS) return;
        try {
          await get().archiveEpisodeNow(input);
          archiveFailureCooldown.delete(episodeKey);
        } catch {
          archiveFailureCooldown.set(episodeKey, Date.now());
        }
      } catch {
        // Silent by design.
      }
    },

    async removeArchivedEpisode(episodeKey, epoch = walletEpoch.current()) {
      if (!walletEpoch.isCurrent(epoch)) return false;
      const creditKey = get().wallet.creditKey;
      if (!creditKey) {
        throw new NotesApiError('UNAUTHORIZED', "That recovery key wasn't recognized.");
      }
      try {
        await removeArchivedEpisodeApi({ creditKey, episodeKey });
      } catch (err) {
        if (!walletEpoch.isCurrent(epoch)) return false;
        throw err;
      }
      if (!walletEpoch.isCurrent(epoch)) return false;
      archiveChangeSeq += 1;
      applyArchiveSnapshot(get().archivedEpisodes.filter((it) => it.episodeKey !== episodeKey));
      get()
        .refreshArchiveList()
        .catch(() => {});
      return true;
    },

    async getArchivedMediaUrl(episodeKey, options) {
      try {
        if (!get().initialized) await get().initializeNotes();
        const creditKey = get().wallet.creditKey;
        if (!creditKey) return { kind: 'failed' };
        const listed = get().archivedEpisodes.find((it) => it.episodeKey === episodeKey);
        if (!listed && !options?.ownKey) return { kind: 'failed' };
        const epoch = walletEpoch.current();
        // Grace status and balance here may be stale (a top-up on another device): the server decides.
        let url: string;
        try {
          ({ url } = await getArchiveDownloadUrlApi({ creditKey, episodeKey }));
        } catch (err) {
          // A refusal for a replaced key is not this wallet's to report.
          return walletEpoch.isCurrent(epoch) ? archiveLinkFailure(err, epoch) : { kind: 'stale' };
        }
        if (!walletEpoch.isCurrent(epoch)) return { kind: 'stale' };
        // The copy may have left grace: a list asked for before this link is out of date.
        archiveChangeSeq += 1;
        if (listed?.status === 'grace') refreshStaleGraceList();
        return { kind: 'ok', url, epoch };
      } catch {
        return { kind: 'failed' };
      }
    },

    async ensureAdTimestampsForEpisode(input) {
      if (!get().initialized) {
        await get().initializeNotes();
      }
      const episodeKey = captureEpisodeKey(input);

      const resolvedAudioHash = await hashLocalFile(input, episodeKey);

      if (resolvedAudioHash) {
        recordResolvedAudioHash(episodeKey, input.episodeId, resolvedAudioHash);
      }

      // The playing download, for its alignment, before any early answer: its content hash beats
      // a sampled-hash exact match (review round 2, DeepSeek F1). Anchors may be known already.
      const hashedFile = !isValidAudioHash(input.audioHash) && Boolean(input.localFilePath);
      const isPrivate = isPrivateEpisodeForNotes({
        feedUrl: input.feedUrl,
        mediaUrl: input.mediaUrl,
        username: input.username,
        hasPassword: input.hasPassword,
        isImportedMedia: input.isImportedMedia,
      });

      if (hashedFile && !isPrivate) {
        void daiAlign.noteLocalFile({ episodeKey, episodeId: input.episodeId, localFilePath: input.localFilePath });
      }

      const state = get();

      // Authoritative exact DAI audioHash cache hit (even `[]` for verified ad-free cut!), with
      // the episode's anchors for a download all the same (final check, Carbon F2).
      if (
        resolvedAudioHash &&
        Object.prototype.hasOwnProperty.call(
          state.exactAdSegmentsByAudioHash,
          resolvedAudioHash
        )
      ) {
        if (hashedFile && !isPrivate) adTimes.service.fetchAnchorsOnce(episodeKey);
        return state.exactAdSegmentsByAudioHash[resolvedAudioHash];
      }

      // Read at each return: the lookup may clear what was there before it.
      const localFallback = () =>
        get().adSegmentsByKey[episodeKey] ??
        get().notesByKey[episodeKey]?.adSegments ??
        [];

      // Respect privacy: never query public ad-timestamps DB for private/authenticated/local feeds
      if (isPrivate) {
        return localFallback();
      }

      const attemptKey = `${episodeKey}|${resolvedAudioHash ?? ''}`;
      if (adLookupInFlight.has(attemptKey) || hasFreshAdLookupMiss(attemptKey)) {
        return localFallback();
      }
      adLookupInFlight.add(attemptKey);

      try {
        const res = await lookupAdTimestampsApi({
          audioHash: resolvedAudioHash,
          episodeKey,
          includeAnchors: hashedFile,
          ...(hashedFile && DAI_TRACK_V2_ENABLED ? { includeTrack: true } : {}),
          ...(hashedFile && DAI_TIER_B_ENABLED ? { includeAdLibrary: true } : {}),
        });
        const taken = await takeLookupAnswer(res, {
          episodeKey,
          audioHash: resolvedAudioHash,
          attemptKey,
          episodeId: input.episodeId,
          includeAnchors: hashedFile,
        });
        if (taken.hit) return taken.adSegments;
      } catch {
        // Offline / transient network error -> do NOT cache as miss so next play retries
      } finally {
        adLookupInFlight.delete(attemptKey);
      }

      return localFallback();
    },

    async askForAdTimes(input) {
      if (!get().initialized) {
        await get().initializeNotes();
      }
      await adTimes.service.ask({ ...input, episodeId: input.episodeId ?? '' });
    },

    pumpAdTimesPolling() {
      adTimes.service.pump();
    },

    pauseAdTimesPolling() {
      adTimes.service.stopUnheard();
    },

    resumeAdTimesPolling() {
      adTimes.service.resume();
    },

    refreshAdTimesAudience() {
      adTimes.service.refresh();
    },

    async retryLoadDaiAlignments() {
      if (get().daiAlignmentsLoaded) return;
      if (daiAlignmentsRetryInFlight) return daiAlignmentsRetryInFlight;
      if (Date.now() < daiAlignmentsRetryAfterMs) return;
      const run = (async () => {
        try {
          const records = await NotesStorage.loadSettledDaiAlignments();
          set({
            ...withAlignedRecords(get(), records),
            daiAlignmentsLoaded: true,
          });
          daiAlignmentsRetryAfterMs = 0;
        } catch {
          // Back off 5 s while keeping `daiAlignmentsLoaded` false so downloads stay fail-closed.
          daiAlignmentsRetryAfterMs = Date.now() + 5_000;
        } finally {
          daiAlignmentsRetryInFlight = null;
        }
      })();
      daiAlignmentsRetryInFlight = run;
      return run;
    },

    async onEpisodeDownloaded(input, options) {
      if (!get().initialized) {
        await get().initializeNotes();
      }

      const skipAdLookup = Boolean(input.skipAdLookup ?? options?.skipAdLookup);
      const isLocalOrImported =
        Boolean(input.isImportedMedia) ||
        !input.mediaUrl?.trim() ||
        !/^https?:\/\//i.test(input.mediaUrl.trim());
      if (isLocalOrImported) {
        return { adSegments: [], queued: false };
      }

      const isPrivate = isPrivateEpisodeForNotes({
        feedUrl: input.feedUrl,
        mediaUrl: input.mediaUrl,
        username: input.username,
        hasPassword: input.hasPassword,
        isImportedMedia: input.isImportedMedia,
      });
      // Free ad-timestamps lookup and DAI alignment run ONLY for public feeds when Smart Skip is enabled.
      // A download never starts a paid Notes job: Automatic Notes runs only through `onEpisodeListened`
      // (ADR-056, amending ADR-012).
      if (isPrivate || skipAdLookup) {
        return { adSegments: [], queued: false };
      }

      const episodeKey = captureEpisodeKey(input);
      const resolvedAudioHash = await hashLocalFile(input, episodeKey);

      if (resolvedAudioHash) {
        recordResolvedAudioHash(episodeKey, input.episodeId, resolvedAudioHash);
      }

      let adSegments: NoteAdSegment[] = [];
      const hashedFile = !isValidAudioHash(input.audioHash) && Boolean(input.localFilePath);
      if (hashedFile) {
        void daiAlign.noteLocalFile({ episodeKey, episodeId: input.episodeId, localFilePath: input.localFilePath });
      }
      const attemptKey = `${episodeKey}|${resolvedAudioHash ?? ''}`;
      if (
        resolvedAudioHash &&
        Object.prototype.hasOwnProperty.call(
          get().exactAdSegmentsByAudioHash,
          resolvedAudioHash
        )
      ) {
        adSegments = get().exactAdSegmentsByAudioHash[resolvedAudioHash];
        if (hashedFile) adTimes.service.fetchAnchorsOnce(episodeKey);
      } else if (!adLookupInFlight.has(attemptKey)) {
        adLookupInFlight.add(attemptKey);
        try {
          const lookup = await lookupAdTimestampsApi({
            audioHash: resolvedAudioHash,
            episodeKey,
            includeAnchors: hashedFile,
            ...(hashedFile && DAI_TRACK_V2_ENABLED ? { includeTrack: true } : {}),
            ...(hashedFile && DAI_TIER_B_ENABLED ? { includeAdLibrary: true } : {}),
          });
          ({ adSegments } = await takeLookupAnswer(lookup, {
            episodeKey,
            audioHash: resolvedAudioHash,
            attemptKey,
            episodeId: input.episodeId,
            includeAnchors: hashedFile,
          }));
        } catch {
          // Non-fatal: continue offline cleanly without poisoning miss cache.
        } finally {
          adLookupInFlight.delete(attemptKey);
        }
      }

      return { audioHash: resolvedAudioHash, adSegments, queued: false };
    },

    async onEpisodeListened(input, options) {
      if (!get().initialized) {
        await get().initializeNotes();
      }
      const episodeKey = captureEpisodeKey(input);
      const existing = get().notes.find((n) => n.episodeKey === episodeKey);

      const decision = shouldAutoQueueEpisodeForNotes({
        wallet: get().wallet,
        preferences: get().preferences,
        feedUrl: input.feedUrl,
        mediaUrl: input.mediaUrl,
        username: input.username,
        hasPassword: input.hasPassword,
        isImportedMedia: input.isImportedMedia,
        existingNoteStatus: existing?.status,
      });

      if (decision.action === 'skip') {
        if (decision.reason === 'podcast_excluded') {
          return existing ?? null;
        }
        // If already ready, just refresh `listenedAt` locally so temporal search ("last year") stays accurate
        if (existing && existing.status === 'ready' && input.listenedAt) {
          const refreshed: EpisodeNote = {
            ...existing,
            listenedAt: Math.max(existing.listenedAt, input.listenedAt),
            // An Archive copy played is not where this note came from.
            episodeId: fromArchive({ ...input, episodeKey }) ? existing.episodeId : input.episodeId ?? existing.episodeId,
            updatedAt: Date.now(),
          };
          const saved = await persistNote(refreshed);
          set((s) => notesSlice(upsertInList(s.notes, saved)));
          return saved;
        }
        return existing ?? null;
      }

      // Automatic Notes runs only while listening online: when offline, store nothing and send
      // nothing; the next time the listener plays this episode online, `onEpisodeListened` tries again (ADR-056).
      if (usePineStore.getState().networkBlockKind === 'offline') {
        options?.onTransientDefer?.(0);
        return existing ?? null;
      }

      const holdUntilMs = getAutoCaptureHoldUntilMs(episodeKey);
      if (holdUntilMs > 0) {
        options?.onTransientDefer?.(holdUntilMs);
        return existing ?? null;
      }

      try {
        const captured = await get().captureEpisodeNow(input, { isAutoCapture: true });
        return get().notes.some((n) => n.episodeKey === captured.episodeKey) ? captured : null;
      } catch (err) {
        const latest = get().notes.find((n) => n.episodeKey === episodeKey) ?? null;
        if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
          return latest;
        }
        if (isTransientAutoCaptureError(err) && (!latest || latest.status === 'pending_backfill')) {
          options?.onTransientDefer?.(getAutoCaptureHoldUntilMs(episodeKey));
        }
        return latest;
      }
    },

    async captureEpisodeNow(input, options) {
      const episodeKey = captureEpisodeKey(input);
      let entry: InFlightCapture;
      let startWalletEpoch = 0;
      let startCreditKey: string | null = null;

      while (true) {
        if (!get().initialized) {
          await get().initializeNotes();
        }
        if (keySaveInFlight) {
          await keySaveInFlight.catch(() => {});
          continue;
        }

        const liveExisting = get().notes.find((n) => n.episodeKey === episodeKey);
        // A ready note, or one whose job still runs, opens as it is: nothing is sent, so no
        // capture rule applies, and a running job is never started again under another key.
        if (liveExisting && opensNoteAsIs(liveExisting)) {
          return liveExisting;
        }

        const captureBlock = getNotesCaptureBlock(input, {
          skipPrivateFeeds: get().preferences.skipPrivateFeeds,
          allowPrivateOverride: options?.allowPrivateOverride,
        });
        if (captureBlock) {
          throw notesCaptureBlockError(captureBlock);
        }

        // Compute the effective server identity, pinned subscription, and wallet generation
        // BEFORE deciding whether an in-flight capture may be joined (Astra F1).
        const previewKept = liveExisting && recapturedNote(liveExisting, input);
        const previewNote: EpisodeNote = previewKept
          ? previewKept
          : withPrivateSource(
              {
                ...createLocalEpisodeNoteStub({
                  ...input,
                  status: 'pending_backfill',
                }),
                isPrivateFeed: isPrivateEpisodeCapture(input),
                privateSourceHash: input.privateSourceHash,
              },
              input
            );
        // Validate privacy/block rules against the effective note after `recapturedNote` so a
        // public caller cannot inherit a failed member note's private media when Skip Private Feeds
        // is enabled (Round 2 Astra F5).
        const effectivePreviewBlock = getNotesCaptureBlock(
          effectiveCaptureCandidate(previewNote, input),
          {
            skipPrivateFeeds: get().preferences.skipPrivateFeeds,
            allowPrivateOverride: options?.allowPrivateOverride,
          }
        );
        if (effectivePreviewBlock) {
          throw notesCaptureBlockError(effectivePreviewBlock);
        }
        const previewQueueKeys = queueNoteKeys(previewNote, input);
        const previewFallbackUrl =
          previewKept &&
          fallbackNoteMediaUrl(previewKept, {
            ...input,
            mediaUrl: input.fallbackMediaUrl ?? input.mediaUrl,
          });
        startWalletEpoch = walletEpoch.current();
        startCreditKey = get().wallet.creditKey;
        const joinKey = JSON.stringify([
          episodeKey,
          startWalletEpoch,
          walletMutationSeq,
          startCreditKey ?? '',
          Boolean(options?.allowPrivateOverride),
          feedSubscriptionIdentity(input.feedUrl ?? ''),
          input.username?.trim().toLowerCase() ?? '',
          Boolean(input.hasPassword),
          Boolean(input.isImportedMedia),
          Boolean(input.isPrivateFeed),
          previewNote.isPrivateFeed ?? null,
          previewNote.privateSourceHash ?? '',
          previewQueueKeys.serverEpisodeKey,
          previewQueueKeys.publicFeedUrl ?? '',
          previewQueueKeys.sourceHash ?? '',
          previewQueueKeys.episodeIdHash ?? '',
          previewNote.mediaUrl.trim(),
          previewFallbackUrl ?? '',
        ]);

        const existingInFlight = captureInFlightByKey.get(episodeKey);
        if (existingInFlight) {
          if (existingInFlight.joinable && keySaveInFlight === null && existingInFlight.joinKey === joinKey) {
            if (!options?.isAutoCapture) existingInFlight.manualJoined = true;
            return existingInFlight.promise;
          }
          // Conflicting subscription, privacy/server key, media, or wallet generation on the same
          // local episodeKey (or an entry already settling/failing): never join or upgrade —
          // serialize behind it and re-evaluate live notes, wallet, and preferences once it settles.
          await existingInFlight.promise.catch(() => {});
          continue;
        }

        entry = {
          joinKey,
          promise: null as unknown as Promise<EpisodeNote>,
          manualJoined: !options?.isAutoCapture,
          allowPrivateOverride: Boolean(options?.allowPrivateOverride),
          joinable: true,
        };
        break;
      }

      const isEffectiveAuto = (): boolean => Boolean(options?.isAutoCapture) && !entry.manualJoined;

      const run = (async (): Promise<EpisodeNote> => {
        const existing = get().notes.find((n) => n.episodeKey === episodeKey);
        if (existing && opensNoteAsIs(existing)) {
          return existing;
        }

        const startDeleteGen = noteDeleteGenByKey.get(episodeKey) ?? 0;

        const resolvedAudioHash = isValidAudioHash(input.audioHash)
          ? input.audioHash
          : input.localFilePath
            ? await computeLocalFileAudioHash(input.localFilePath)
            : undefined;

        if (resolvedAudioHash) {
          recordResolvedAudioHash(episodeKey, input.episodeId, resolvedAudioHash);
        }

        // The private record and first private source are kept on the note, so a Retry keeps the
        // feed private and under the same key after its show's login changes or the show is gone.
        // A note this capture turns private takes its feed and audio link, and the IDs come only
        // from the note's own subscription (`recapturedNote`).
        const kept = existing && recapturedNote(existing, input);
        const baseNote: EpisodeNote = kept
          ? {
              ...kept,
              audioHash: resolvedAudioHash ?? kept.audioHash,
              listenedAt: input.listenedAt ?? kept.listenedAt ?? Date.now(),
              updatedAt: Date.now(),
            }
          : withPrivateSource(
              {
                ...createLocalEpisodeNoteStub({
                  ...input,
                  status: 'pending_backfill',
                }),
                // Recorded now, the key is pinned: a listing that comes or goes later never re-keys it (ADR-047).
                isPrivateFeed: isPrivateEpisodeCapture(input),
                privateSourceHash: input.privateSourceHash,
                audioHash: resolvedAudioHash,
              },
              input
            );

        // The note as sent, so a failure after a switch is saved with the new link and every
        // pre-dispatch privacy/exclusion check inspects the active note (switched or unswitched).
        let sentNote = baseNote;

        const effectiveBlockFor = (note: EpisodeNote): NotesCaptureBlock | null =>
          getNotesCaptureBlock(effectiveCaptureCandidate(note, input), {
            skipPrivateFeeds: get().preferences.skipPrivateFeeds,
            allowPrivateOverride: entry.allowPrivateOverride,
          });

        // Wait for any in-flight wallet save that began during local audio hashing, then bind
        // `requestWalletEpoch` and `requestCreditKey` atomically (Final-check Neon F2).
        const pendingKeySave = (): Promise<void> | null => keySaveInFlight;
        for (let save = pendingKeySave(); save; save = pendingKeySave()) {
          await save.catch(() => {});
        }
        const startWalletChanged =
          !walletEpoch.isCurrent(startWalletEpoch) || get().wallet.creditKey !== startCreditKey;
        if (isEffectiveAuto() && startWalletChanged) {
          entry.joinable = false;
          return existing ?? baseNote;
        }

        const requestWalletEpoch = walletEpoch.current();
        const wallet = get().wallet;
        const requestCreditKey = wallet.creditKey;

        const hasWalletChanged = (): boolean =>
          pendingKeySave() !== null ||
          !walletEpoch.isCurrent(requestWalletEpoch) ||
          get().wallet.creditKey !== requestCreditKey;

        const isAutoCaptureAborted = (): boolean => {
          if (!isEffectiveAuto()) return false;
          if (hasWalletChanged()) return true;
          const livePrefs = get().preferences;
          if (!livePrefs.autoCaptureListened) return true;
          if (isPodcastExcludedFromNotes(sentNote.feedUrl, livePrefs.excludedFeedUrls)) {
            return true;
          }
          if (effectiveBlockFor(sentNote) !== null) return true;
          return false;
        };

        // Wallet switches/disconnects abort any unbilled `/lookup` (initial or fallback) or `/queue`
        // regardless of whether the capture is automatic, manual, or manual-joined (Final-check Neon F1).
        const isCaptureAborted = (): boolean => hasWalletChanged() || isAutoCaptureAborted();

        if (isCaptureAborted()) {
          entry.joinable = false;
          if (isEffectiveAuto()) return existing ?? baseNote;
          throw new WalletChangedCaptureError();
        }
        const initialEffectiveBlock = effectiveBlockFor(baseNote);
        if (initialEffectiveBlock) {
          entry.joinable = false;
          throw notesCaptureBlockError(initialEffectiveBlock);
        }

        if (!hasUsableCredits(wallet) || !requestCreditKey) {
          entry.joinable = false;
          // Automatic Notes never leave a silent "waiting" item at $0; a manual tap does.
          if (isEffectiveAuto()) {
            set({ lastDepletedAt: Date.now() });
          } else {
            const savedStub = await persistNote({
              ...baseNote,
              status: 'pending_backfill',
            });
            set((s) => ({
              ...notesSlice(upsertInList(s.notes, savedStub)),
              lastDepletedAt: Date.now(),
            }));
          }
          throw new NotesApiError(
            'INSUFFICIENT_CREDITS',
            'Add Notes & Transcripts credits to generate transcripts & notes for new episodes.'
          );
        }

        // A stored note's fresh link that changes the key `/queue` sends is tried only after a
        // definite `/lookup` miss under its current key (`runCaptureServerStep`): the link Retry
        // and backfill found (`captureInputForStoredNote`), else this capture's own.
        const fallbackMediaUrl =
          kept && fallbackNoteMediaUrl(kept, { ...input, mediaUrl: input.fallbackMediaUrl ?? input.mediaUrl });
        const sent = walletRequest(requestCreditKey);
        let queueDispatched = false;
        let blockedBeforeDispatch: NotesCaptureBlock | null = null;

        try {
          // `/lookup` sends only the episode key; `/queue` starts a paid job on a miss.
          const result = await runCaptureServerStep(
            { note: baseNote, fallbackMediaUrl },
            {
              lookup: (key) => {
                const block = effectiveBlockFor(sentNote);
                if (block) {
                  blockedBeforeDispatch = block;
                  throw notesCaptureBlockError(block);
                }
                return lookupEpisodeNoteApi({ episodeKey: key, creditKey: requestCreditKey });
              },
              queue: (payload) => {
                const block = effectiveBlockFor(sentNote);
                if (block) {
                  blockedBeforeDispatch = block;
                  throw notesCaptureBlockError(block);
                }
                queueDispatched = true;
                return queueEpisodeNoteApi({ creditKey: requestCreditKey, payload });
              },
              // A show saved with a login is private even when its feed URL looks public.
              keys: (note) => queueNoteKeys(note, input),
              isAborted: isCaptureAborted,
              onSwitch: (note) => {
                sentNote = note;
              },
            }
          );
          if (result.via === 'aborted') {
            entry.joinable = false;
            if (isEffectiveAuto()) return existing ?? baseNote;
            throw new WalletChangedCaptureError();
          }
          const { answer, note } = result;
          if (answer.status === 'ready') {
            await persistBalanceUpdate(sent, answer.balanceMicros, answer.balanceUsd);
            return await saveServerReadyNote(note, answer.note);
          }
          // Never store an old wallet's `jobId` under a newly active/disconnected wallet:
          // `pollPendingJobs` would poll it with the new key and could bill the new wallet
          // half-price on completion. Preserve the pinned key/source as `pending_backfill`
          // for `/queue` (or manual `/lookup`) without polling (Round 2 Carbon Phase 2).
          if (hasWalletChanged()) {
            entry.joinable = false;
            if (result.via === 'queue' || !isEffectiveAuto()) {
              const saved = await persistNoteUnlessDeleted(
                {
                  ...note,
                  status: 'pending_backfill',
                  jobId: undefined,
                  provider: undefined,
                  etaSeconds: undefined,
                  errorMessage: undefined,
                  updatedAt: Date.now(),
                },
                startDeleteGen
              );
              return saved ?? existing ?? note;
            }
            return existing ?? baseNote;
          }
          // Re-check mid-flight exclusion / auto-capture / privacy changes for unbilled
          // in-flight job adoption only.
          if (result.via === 'lookup' && isAutoCaptureAborted()) {
            entry.joinable = false;
            return existing ?? baseNote;
          }
          return await saveInFlightNote(note, answer);
        } catch (err) {
          // Stop admitting concurrent joiners before any await in error persistence (Carbon F2).
          entry.joinable = false;
          if (err instanceof WalletChangedCaptureError) {
            if (isEffectiveAuto()) return existing ?? baseNote;
            throw err;
          }
          if (blockedBeforeDispatch !== null) {
            if (isEffectiveAuto()) return existing ?? baseNote;
            throw err;
          }

          if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
            await persistBalanceUpdate(sent, err.balanceMicros ?? 0, 0);
            if (!isEffectiveAuto()) {
              await persistNoteUnlessDeleted(
                { ...sentNote, status: 'pending_backfill', errorMessage: undefined, updatedAt: Date.now() },
                startDeleteGen
              );
            }
            set({ lastDepletedAt: Date.now() });
            throw err;
          }

          if (isEffectiveAuto() && isTransientAutoCaptureError(err)) {
            // Honor server Retry-After / bounded transient cooldown on Automatic Notes (Round 2 Astra F11).
            recordAutoCaptureTransientHold(episodeKey, err);
            const isDefinitePreAdmissionRefusal =
              err instanceof NotesApiError &&
              (err.code === 'RATE_LIMITED' || err.statusCode === 429 || err.statusCode === 503);
            if (queueDispatched && !isDefinitePreAdmissionRefusal) {
              // `/queue` was dispatched and may have started a paid job under `sentNote`'s pinned
              // key/source. Persist as `pending_backfill` so ADR-034 probes the original key
              // first on the next online listen instead of double-charging after a URL rotation (Round 2 Astra F1).
              await persistNoteUnlessDeleted(
                { ...sentNote, status: 'pending_backfill', errorMessage: undefined, updatedAt: Date.now() },
                startDeleteGen
              );
            }
            throw err;
          }

          const msg = err instanceof Error ? err.message : String(err);
          await persistNoteUnlessDeleted(
            { ...sentNote, status: 'failed', errorMessage: msg, updatedAt: Date.now() },
            startDeleteGen
          );
          set({ lastError: msg });
          throw err;
        }
      })();

      entry.promise = run;
      captureInFlightByKey.set(episodeKey, entry);
      try {
        return await run;
      } finally {
        if (captureInFlightByKey.get(episodeKey) === entry) {
          captureInFlightByKey.delete(episodeKey);
        }
      }
    },

    pauseJobPolling() {
      clearJobPollTimer();
    },

    resumeJobPollingIfNeeded() {
      syncJobPollingTimer(false);
    },

    async pollPendingJobs(options) {
      const silent = Boolean(options?.silent);
      if (options?.reconcileTopups) {
        get()
          .reconcilePendingTopups()
          .catch(() => {});
        if (appStoreCredits.enabled && get().initialized) {
          appStoreCredits.replay().catch(() => {});
        }
      }

      if (silent && !isNotesPollingEnvironmentActive()) {
        clearJobPollTimer();
        return { completed: 0, failed: 0 };
      }

      const creditKey = get().wallet.creditKey;
      if (!creditKey || jobPollInFlight) return { completed: 0, failed: 0 };

      const active = get().notes.filter(hasJobInFlight);
      if (active.length === 0) {
        syncJobPollingTimer(false);
        return { completed: 0, failed: 0 };
      }

      if (!silent) {
        jobPollNoProgressStreak = 0;
      }
      clearJobPollTimer();
      jobPollInFlight = true;
      if (!silent) {
        set({ isPollingJobs: true });
      }
      let completed = 0;
      let failed = 0;
      let anyProgress = false;
      let anyTransientError = false;

      try {
        for (const item of active) {
          if (!item.jobId) continue;
          const expectedJobId = item.jobId;
          const startDeleteGen = noteDeleteGenByKey.get(item.episodeKey) ?? 0;
          if (!isPolledItemStillLive(item.episodeKey, expectedJobId, startDeleteGen)) {
            continue;
          }
          const sent = walletRequest(creditKey);
          try {
            const poll = await pollNoteJobApi({
              jobId: expectedJobId,
              creditKey,
            });

            if (poll.status === 'ready' && !poll.note) {
              // The job is done but the server could not load its note this time. Keep
              // polling with backoff; saving now would store an empty "ready" note.
              anyTransientError = true;
              continue;
            }
            if (poll.status === 'ready' && poll.note) {
              await persistBalanceUpdate(sent, poll.balanceMicros, poll.balanceUsd);
              if (!isPolledItemStillLive(item.episodeKey, expectedJobId, startDeleteGen)) {
                continue;
              }
              const merged = applyServerNoteToLocal(item, poll.note);
              const saved = await persistNote(merged);
              if (!isPolledItemStillLive(item.episodeKey, expectedJobId, startDeleteGen)) {
                await NotesStorage.deleteNote(item.episodeKey).catch(() => {});
                continue;
              }
              set((s) => notesSlice(upsertInList(s.notes, saved)));
              await putNoteAdTimes(saved);
              completed++;
              anyProgress = true;
            } else if (poll.status === 'failed') {
              if (!isPolledItemStillLive(item.episodeKey, expectedJobId, startDeleteGen)) {
                continue;
              }
              const failedNote: EpisodeNote = {
                ...item,
                status: 'failed',
                errorMessage: poll.error || 'Transcription job failed. Tap Retry to try again.',
                jobId: undefined,
                updatedAt: Date.now(),
              };
              const saved = await persistNote(failedNote);
              if (!isPolledItemStillLive(item.episodeKey, expectedJobId, startDeleteGen)) {
                await NotesStorage.deleteNote(item.episodeKey).catch(() => {});
                continue;
              }
              set((s) => notesSlice(upsertInList(s.notes, saved)));
              failed++;
              anyProgress = true;
            } else if (
              poll.status !== item.status ||
              poll.provider !== item.provider ||
              poll.etaSeconds !== item.etaSeconds
            ) {
              if (!isPolledItemStillLive(item.episodeKey, expectedJobId, startDeleteGen)) {
                continue;
              }
              const updated: EpisodeNote = {
                ...item,
                status: poll.status,
                provider: poll.provider ?? item.provider,
                etaSeconds: poll.etaSeconds,
                updatedAt: Date.now(),
              };
              const saved = await persistNote(updated);
              if (!isPolledItemStillLive(item.episodeKey, expectedJobId, startDeleteGen)) {
                await NotesStorage.deleteNote(item.episodeKey).catch(() => {});
                continue;
              }
              set((s) => notesSlice(upsertInList(s.notes, saved)));
              anyProgress = true;
            }
          } catch (err) {
            if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
              await persistBalanceUpdate(sent, err.balanceMicros ?? 0, 0);
              if (!isPolledItemStillLive(item.episodeKey, expectedJobId, startDeleteGen)) {
                continue;
              }
              const pausedForCredits: EpisodeNote = {
                ...item,
                status: 'pending_backfill',
                jobId: undefined,
                errorMessage: undefined,
                updatedAt: Date.now(),
              };
              const saved = await persistNote(pausedForCredits);
              if (!isPolledItemStillLive(item.episodeKey, expectedJobId, startDeleteGen)) {
                await NotesStorage.deleteNote(item.episodeKey).catch(() => {});
                continue;
              }
              set((s) => ({
                ...notesSlice(upsertInList(s.notes, saved)),
                lastDepletedAt: Date.now(),
              }));
              anyProgress = true;
            } else if (err instanceof NotesApiError && err.code === 'NOT_FOUND') {
              if (!isPolledItemStillLive(item.episodeKey, expectedJobId, startDeleteGen)) {
                continue;
              }
              const reset: EpisodeNote = {
                ...item,
                status: 'failed',
                jobId: undefined,
                errorMessage: 'Job expired on server. Tap Retry to fetch or re-run.',
                updatedAt: Date.now(),
              };
              const saved = await persistNote(reset);
              if (!isPolledItemStillLive(item.episodeKey, expectedJobId, startDeleteGen)) {
                await NotesStorage.deleteNote(item.episodeKey).catch(() => {});
                continue;
              }
              set((s) => notesSlice(upsertInList(s.notes, saved)));
              failed++;
              anyProgress = true;
            } else {
              // Network errors and 503s (server storage briefly unavailable) are retryable:
              // back off so we don't pin the cellular radio in RRC_CONNECTED.
              anyTransientError = true;
            }
          }
        }
      } finally {
        jobPollInFlight = false;
        if (!silent) {
          set({ isPollingJobs: false });
        }
        if (anyProgress && !anyTransientError) {
          jobPollNoProgressStreak = 0;
        } else {
          jobPollNoProgressStreak = Math.min(
            jobPollNoProgressStreak + 1,
            NOTES_JOB_POLL_BACKOFF_MS.length - 1
          );
        }
        syncJobPollingTimer(false);
      }

      return { completed, failed };
    },

    async retryNote(episodeKey) {
      const target = get().notes.find((n) => n.episodeKey === episodeKey);
      if (!target) {
        throw new Error('Note not found.');
      }
      return get().captureEpisodeNow(captureInputFromNote(target));
    },

    async deleteNote(episodeKey) {
      noteDeleteGenByKey.set(episodeKey, (noteDeleteGenByKey.get(episodeKey) ?? 0) + 1);
      set((s) => notesSlice(s.notes.filter((n) => n.episodeKey !== episodeKey)));
      await NotesStorage.deleteNote(episodeKey);
      noteDeleteGenByKey.set(episodeKey, (noteDeleteGenByKey.get(episodeKey) ?? 0) + 1);
      syncJobPollingTimer();
    },

    async savePersonalNote(input) {
      if (get().personalNotesLoadFailed) {
        throw new Error('Personal notes did not finish loading. Restart the app and try again.');
      }
      const trimmed = input.markdown.trim();
      const existingSpruce = get().notesByKey[input.episodeKey];
      const isPrivateFeed = personalSourceIsPrivate(input);
      if (!trimmed) {
        // Keep the last privacy fact on the episode before removing the personal row.
        const rememberPrivate = existingSpruce
          ? withNotePrivacy(withLibraryPrivacy(existingSpruce), { ...input, isPrivateFeed }).isPrivateFeed === true
          : isPrivateFeed;
        await NotesStorage.deletePersonalNote(input.episodeKey, rememberPrivate);
        set((s) => {
          const next = { ...s.personalNotes };
          delete next[input.episodeKey];
          const updated = rememberPrivate && existingSpruce
            ? notesSlice(s.notes.map((n) => n.episodeKey === input.episodeKey ? { ...n, isPrivateFeed: true } : n))
            : {};
          return { ...updated, personalNotes: next };
        });
        if (existingSpruce?.status === 'ready') await syncPersonalMarkdown(existingSpruce, null);
        return null;
      }
      const now = Date.now();
      const existing = get().personalNotes[input.episodeKey];
      const updatedAt = existing ? Math.max(now, existing.updatedAt) : now;
      const record: PersonalNote = {
        ...input,
        isPrivateFeed: isPrivateFeed || undefined,
        createdAt: existing?.createdAt ?? now,
        updatedAt,
      };
      // Persist to SQLite FIRST, then commit Zustand state.
      await NotesStorage.savePersonalNote(record);
      set((s) => ({
        personalNotes: { ...s.personalNotes, [record.episodeKey]: record },
      }));
      if (existingSpruce?.status === 'ready') await syncPersonalMarkdown(existingSpruce, record);
      return record;
    },

    async estimateBackfillForPending() {
      const excludedFeeds = get().preferences.excludedFeedUrls;
      const pending = get().notes.filter(
        (n) =>
          n.status === 'pending_backfill' &&
          !isPodcastExcludedFromNotes(n.feedUrl, excludedFeeds)
      );
      // Quoted as `runBackfillForPending` sends each one: a private note under its private key.
      // A quote is an estimate, so it stays on each note's current key; a capture that switches
      // to a fresh link after a miss there (`runCaptureServerStep`) is a fresh job either way.
      // Every input is built in one synchronous pass, so one library serves the whole quote.
      const resolve = currentLibraryResolver();
      const inputs: BackfillEpisodeInput[] = pending.map((n) => {
        const { episode, podcast } = resolve.ownSubscription(n);
        return backfillEstimateInput(n, podcast, episode);
      });
      if (inputs.length === 0) {
        return {
          totalEstimatedMicros: 0,
          totalEstimatedUsd: 0,
          cachedCount: 0,
          freshCount: 0,
          source: 'local_estimate',
          perEpisode: [],
        };
      }

      try {
        // Asked in the largest batches the server quotes for this key, and summed.
        return await estimateBackfillApi({ episodes: inputs, creditKey: get().wallet.creditKey });
      } catch (err) {
        // Offline or server unavailable -> on-device estimate, and say why so the user can retry
        return {
          ...estimateBackfillLocally(inputs, get().wallet.pricing),
          fallbackError:
            err instanceof Error ? err.message : "Couldn't reach Notes for an exact quote.",
        };
      }
    },

    async runBackfillForPending(episodeKeys) {
      const keyFilter = episodeKeys ? new Set(episodeKeys) : null;
      const excludedFeeds = get().preferences.excludedFeedUrls;
      const pending = get().notes.filter(
        (n) =>
          n.status === 'pending_backfill' &&
          !isPodcastExcludedFromNotes(n.feedUrl, excludedFeeds) &&
          (!keyFilter || keyFilter.has(n.episodeKey))
      );

      let readyCount = 0;
      let queuedCount = 0;
      let failedCount = 0;
      let stoppedForCredits = false;
      let stoppedForOutage = false;
      for (const item of pending) {
        try {
          // The library as it is at this note: a run may outlast a feed refresh or a login edit.
          const result = await get().captureEpisodeNow(captureInputFromNote(item, currentLibraryResolver()));
          if (result.status === 'ready') {
            readyCount++;
          } else if (result.status === 'queued' || result.status === 'processing') {
            queuedCount++;
          }
        } catch (err) {
          if (err instanceof WalletChangedCaptureError) {
            break;
          }
          if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
            stoppedForCredits = true;
            break;
          }
          if (isRetryableNotesError(err)) {
            // Nothing was charged; keep this episode queued instead of failed.
            await requeueForBackfill(item.episodeKey);
            stoppedForOutage = true;
            break;
          }
          failedCount++;
        }
      }

      return { readyCount, queuedCount, stoppedForCredits, stoppedForOutage, failedCount };
    },

    async dismissPendingBackfill() {
      const removed = await NotesStorage.clearPendingBackfillNotes();
      set((s) =>
        notesSlice(s.notes.filter((n) => n.status !== 'pending_backfill'))
      );
      return removed;
    },

    async searchNotes(query, options) {
      const state = get();
      const requestCreditKey = state.wallet.creditKey;
      const sent = walletRequest(requestCreditKey);
      const readyNotes = state.notes.filter((n) => n.status === 'ready');
      const bookmarksByEpisodeKey = collectEpisodeBookmarksMap();
      const useAi =
        !options?.forceLocalOnly &&
        state.preferences.aiSearchEnabled &&
        hasUsableCredits(state.wallet);

      const res = await searchNotesHybridPure({
        notes: readyNotes,
        query,
        nowMs: options?.nowMs,
        useAi,
        creditKey: requestCreditKey,
        hasCredits: hasUsableCredits(state.wallet),
        bookmarksByEpisodeKey,
      });

      if (res.updatedBalanceMicros !== undefined) {
        await persistBalanceUpdate(
          sent,
          res.updatedBalanceMicros,
          res.updatedBalanceUsd
        );
      }
      if (typeof res.totalCostMicros === 'number' && res.totalCostMicros > 0) {
        await NotesStorage.recordAskNotesCharge({
          costMicros: res.totalCostMicros,
          at: Date.now(),
        }).catch(() => {});
      }
      return res;
    },
  };
});

const isIos = Platform.OS === 'ios';
const isAndroid = Platform.OS === 'android';
// Memoized once at module init to avoid sync PackageManager IPC on every render.
const IS_GOOGLE_PLAY_INSTALL = isAndroid && PlayBilling.isInstalledFromGooglePlay();

const playBillingKit: AppStoreKit = {
  isStoreKitAvailable: PlayBilling.isPlayBillingAvailable,
  loadProducts: PlayBilling.loadProducts,
  purchase: PlayBilling.purchase,
  finishTransaction: PlayBilling.finishTransaction,
  unfinishedTransactions: PlayBilling.unfinishedTransactions,
  addTransactionUpdateListener: PlayBilling.addTransactionUpdateListener,
};

const storeProvider: StoreProvider = isAndroid ? 'google_play' : 'app_store';
const storePlatform: 'ios' | 'android' = isAndroid ? 'android' : 'ios';
const storeTopupMethod = isAndroid ? 'google_play' : 'app_store';
// On Android, enable Play Billing ONLY on Google Play installs (`com.android.vending`):
// sideloaded / GitHub / Zapstore APKs do not carry Play App Signing keys and offer Lightning only.
const storeBillingEnabled = isIos ? true : isAndroid ? IS_GOOGLE_PLAY_INSTALL : false;

/** True only when this Android build was installed from Google Play (`com.android.vending`). */
export function isGooglePlayInstall(): boolean {
  return IS_GOOGLE_PLAY_INSTALL;
}

/** Store credit packs (App Store on iOS, Google Play on Android): same wallet as Lightning. */
export const appStoreCredits = createAppStoreService({
  enabled: storeBillingEnabled,
  provider: storeProvider,
  storeKit: isAndroid ? playBillingKit : StoreKit,
  wallet: {
    ready: () => usePineNotesStore.getState().requireReadWallet(),
    ensureWalletKey: () => usePineNotesStore.getState().ensureWalletCreated(),
    activeWalletKey: () => usePineNotesStore.getState().wallet.creditKey,
    applyBalance: (creditKey, balance) =>
      usePineNotesStore.getState().applyTopupResult({ creditKey, ...balance }),
  },
  exchange: async (creditKey, transaction) => {
    const askedAtSeq = walletMutationSeq;
    const balance = await exchangeIapTopupApi({
      creditKey,
      platform: storePlatform,
      productId: transaction.productId,
      receipt: transaction.jws,
      amountUsd: nominalCreditUsd(transaction.productId),
    });
    return { ...balance, askedAtSeq };
  },
  announce: (text) => AccessibilityInfo.announceForAccessibility(text),
  finishedIds: {
    load: () => NotesStorage.loadReportedAppStoreFinishes(),
    save: (ids) => NotesStorage.saveReportedAppStoreFinishes(ids),
  },
  onCredited: (transaction, balance) => {
    const serverMicros =
      typeof balance?.creditedMicros === 'number' &&
      Number.isFinite(balance.creditedMicros) &&
      balance.creditedMicros > 0
        ? Math.round(balance.creditedMicros)
        : typeof balance?.amountMicros === 'number' &&
            Number.isFinite(balance.amountMicros) &&
            balance.amountMicros > 0
          ? Math.round(balance.amountMicros)
          : Math.round(nominalCreditUsd(transaction.productId) * 1_000_000);
    return logTopup({
      id: `iap:${storePlatform}:${transaction.transactionId}`,
      amountMicros: serverMicros,
      method: storeTopupMethod,
      createdAt: Date.now(),
    });
  },
});

/**
 * A Lightning invoice for `amountUsd` on the key in use, saved before anyone can pay it: closing
 * or restarting the app after paying never strands the credits. Made and saved on the credit
 * chain (`prepareOtherPayment`), so a key change waits for it, then sees it and warns. The chain
 * is held for two requests at most, each limited by `NOTES_FETCH_TIMEOUT_MS`. The payment is null
 * when `stillWanted` turned false before the invoice was asked for.
 */
export function quoteLightningTopup(
  amountUsd: number,
  stillWanted: () => boolean
): Promise<OtherPayment<TopupInvoice | null>> {
  return appStoreCredits.prepareOtherPayment(async (creditKey) => {
    if (!stillWanted()) return null;
    const { pricing } = usePineNotesStore.getState().wallet;
    const created = await createTopupInvoiceApi({ creditKey, amountUsd, pricing });
    const invoice: TopupInvoice = { ...created, creditKey };
    try {
      await NotesStorage.upsertPendingTopup(pendingTopupOf(invoice, creditKey));
    } catch {
      throw new Error(TOPUP_NOT_SAVED_MESSAGE);
    }
    return invoice;
  });
}

const TOPUP_NOT_SAVED_MESSAGE =
  "We couldn't safely save this payment on your device, so nothing was charged. Please try again.";

function pendingTopupOf(invoice: TopupInvoice, creditKey: string): PendingTopupRecord {
  const { invoiceId, amountUsd, amountSats, bolt11, checkoutLink, expiresAtMs } = invoice;
  return { invoiceId, creditKey, amountUsd, amountSats, bolt11, checkoutLink, expiresAtMs, createdAt: Date.now() };
}

/** A saved invoice as the credits sheet shows it. */
export function invoiceOfPendingTopup(record: PendingTopupRecord): TopupInvoice {
  const { invoiceId, creditKey, amountUsd, amountSats, bolt11, checkoutLink, expiresAtMs } = record;
  const expiresAt = new Date(expiresAtMs).toISOString();
  return { invoiceId, creditKey, amountUsd, amountSats, bolt11, checkoutLink, expiresAtMs, expiresAt };
}

export function useAppStoreCredits<T>(selector: (state: AppStoreCreditsState) => T): T {
  return useStore(appStoreCredits.state, selector);
}

// A key that appears (created, restored, loaded) gets the purchases waiting for one. A key
// that is disconnected or replaced takes its Archive along: its grace period and its resume
// points go too. This lives here, not in either store's initializer: the stores import each
// other, so neither may touch the other while it is being created.
usePineNotesStore.subscribe((next, prev) => {
  if (next.wallet.creditKey === prev.wallet.creditKey) return;
  // First: every archive answer still on its way belongs to the old key now.
  walletEpoch.advance();
  clearAutoCaptureHolds();
  appStoreCredits.onKeyChanged();
  // Saved progress knows its wallet: another wallet's goes even when the old key was never read.
  usePineStore.getState().setArchiveProgressWallet(next.wallet.creditKey);
  if (!prev.wallet.creditKey) return;
  usePineNotesStore.getState().resetArchiveForNewKey();
  usePineStore.getState().clearArchiveProgress().catch(() => {});
});

// A copy deleted this session and archived again (the list shows its key again) saves its
// progress again. Lists of an older key are never applied, so this is always this wallet's.
usePineNotesStore.subscribe((next, prev) => {
  if (next.archivedEpisodes === prev.archivedEpisodes || next.archivedEpisodes.length === 0) return;
  usePineStore.getState().archiveListChanged(next.archivedEpisodes.map((item) => item.episodeKey));
});

let adTimesAudienceWatched = false;

/**
 * The one hook that starts and stops ad-time polls: any player-store change that can move the
 * audience (play, pause, Play Next and queue edits, a stream switching to its file, a clip, a
 * download, Smart Skip or a show's privacy). Wired by `initializeNotes`, as below.
 */
function watchAdTimesAudience(): void {
  if (adTimesAudienceWatched) return;
  adTimesAudienceWatched = true;
  usePineStore.subscribe((next, prev) => {
    if (adAudienceChanged(prev, next)) usePineNotesStore.getState().refreshAdTimesAudience();
  });
}

let networkRecoveryWatched = false;

/**
 * Network recovery: replay any unfinished App Store / Google Play purchases once back online.
 * Wired by `initializeNotes`, not at import: when the playback store loads first, it is not
 * built yet while this module runs. Replays need an initialized store anyway.
 */
function watchNetworkRecovery(): void {
  if (networkRecoveryWatched) return;
  networkRecoveryWatched = true;
  usePineStore.subscribe((next, prev) => {
    if (
      prev?.networkBlockKind === 'offline' &&
      next?.networkBlockKind !== 'offline' &&
      appStoreCredits.enabled &&
      usePineNotesStore.getState().initialized
    ) {
      appStoreCredits.replay().catch(() => {});
    }
  });
}

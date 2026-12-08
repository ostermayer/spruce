/**
 * Capture rules shared by the Notes screens and the notes service: which episodes may
 * be sent for notes, and the exact `/queue` and `/archive/store` request bodies.
 */

import type { Episode, Podcast } from '../../models/types';
import { ArchiveCopyIndex, archiveCopyIndex, guidlessFeedCopies, pairKey } from './archiveCopyIndex';
import {
  audioKeyCopies,
  AudioKeyKind,
  captureEpisodeKey,
  exactCaptureKey,
  findArchivedCopy,
  isRestoredCopy,
  MatchedEpisode,
  MatchedShow,
} from './archiveIdentity';
import { ArchiveLibrary, feedIdentity } from './archiveLibrary';
import { isArchivePlaybackEpisode } from './archivePlayback';
import {
  ArchivedEpisodeItem,
  ArchiveStoreInput,
  BackfillEpisodeInput,
  canonicalizeUrlWithoutQuery,
  computeEpisodeKey,
  computePrivateEpisodeKey,
  computePrivateSourceHash,
  EpisodeNote,
  isPrivateEpisodeForNotes,
  isSameFeedSubscription,
  isValidAudioHash,
  PrivateEpisodeKey,
  privateSourceUrl,
  QueueNoteRequestPayload,
} from './notesModel';

export type NotesCaptureBlock = 'archived_copy' | 'local_media' | 'private_feed';

export interface NotesCaptureCandidate {
  podcastId?: string;
  feedUrl?: string;
  episodeGuid?: string;
  mediaUrl?: string;
  username?: string;
  hasPassword?: boolean;
  isImportedMedia?: boolean;
  /** A stored note's record that its feed was private when the note was made. */
  isPrivateFeed?: boolean;
}

const WEB_URL_RE = /^https?:\/\//i;
const MS_PER_SECOND = 1000;

type FeedAccess = Pick<
  NotesCaptureCandidate,
  'feedUrl' | 'username' | 'hasPassword' | 'isImportedMedia' | 'isPrivateFeed'
>;
/** A capture's access to its feed besides the address: the show's saved login, the note's record. */
type CaptureAccess = Omit<FeedAccess, 'feedUrl'>;

/**
 * The feed's address and guid may not leave the device: a stored note recorded the feed as
 * private, or the show is saved with a login, is imported media, or has a token or private
 * host in its address. The audio address does not count: it is sent either way.
 */
export function isPrivateFeedCapture(input: FeedAccess): boolean {
  if (input.isPrivateFeed) return true;
  return isPrivateEpisodeForNotes({
    feedUrl: input.feedUrl,
    username: input.username,
    hasPassword: input.hasPassword,
    isImportedMedia: input.isImportedMedia,
  });
}

/** The note fields a capture of a note already on this device (Retry, backfill) sends. */
type StoredNoteCaptureFields = Pick<
  EpisodeNote,
  | 'episodeId'
  | 'podcastId'
  | 'podcastTitle'
  | 'episodeTitle'
  | 'artworkUrl'
  | 'feedUrl'
  | 'episodeGuid'
  | 'mediaUrl'
  | 'transcriptUrl'
  | 'publishedAt'
  | 'listenedAt'
  | 'durationSec'
  | 'isPrivateFeed'
  | 'privateSourceHash'
>;

/** A stored note's library show: its saved login, and what ties its episodes to the note's show. */
export type LibraryShowAccess = Pick<Podcast, 'id' | 'feedUrl' | 'isImportedMedia'> & {
  settings: Pick<Podcast['settings'], 'username' | 'hasPassword'>;
};

/** A stored note's library episode, whose ID and current audio link its capture may send. */
export type LibraryEpisodeLink = Pick<Episode, 'id' | 'podcastId' | 'guid' | 'mediaUrl'>;

/** What a note's keys are made from (`captureEpisodeKey`, `queueNoteKeys`). */
type KeyedNote = Pick<EpisodeNote, 'feedUrl' | 'episodeGuid' | 'mediaUrl' | 'isPrivateFeed' | 'privateSourceHash'>;

/** `/queue` sends the note as a private feed's: by the note's own record, or its show's login and address. */
function isPrivateNote(note: KeyedNote, access: CaptureAccess): boolean {
  return Boolean(note.isPrivateFeed) || isPrivateFeedCapture({ ...access, feedUrl: note.feedUrl });
}

/**
 * The note with the private source it is sent with from now on (`privateSourceHash`): the one
 * it recorded at its first private capture, else, for a private note, the one this capture uses
 * (`privateSourceUrl`: its feed with the show's saved username, else its audio link).
 * `captureEpisodeNow` records it, so a login edited or a show removed never re-keys the note.
 */
export function withPrivateSource<T extends KeyedNote>(note: T, access: CaptureAccess): T {
  if (note.privateSourceHash || !isPrivateNote(note, access)) return note;
  const sourceUrl = privateSourceUrl(note.feedUrl, note.mediaUrl, access.username);
  return { ...note, privateSourceHash: computePrivateSourceHash(sourceUrl) };
}

/** Whether the note reached through this audio link keeps its own key and the key `/queue` sends. */
function keepsNoteKeys(note: KeyedNote, mediaUrl: string, access: CaptureAccess): boolean {
  const moved = { ...note, mediaUrl };
  return (
    captureEpisodeKey(moved) === captureEpisodeKey(note) &&
    queueNoteKeys(moved, access).serverEpisodeKey === queueNoteKeys(note, access).serverEpisodeKey
  );
}

/**
 * The audio link a capture of a stored note sends. A private feed's signed links expire, so a
 * fresh web link is taken when it keeps both the note's own key and the key `/queue` sends:
 * Retry then reaches the same note and the same server job, never a new full-price one. A new
 * token in the query keeps both; a new path may change either. Else the note's own link. Give
 * the note its source first (`withPrivateSource`), as the source may be its audio link.
 */
export function refreshedNoteMediaUrl(note: KeyedNote, fresh: string | undefined, access: CaptureAccess): string {
  const link = fresh?.trim() ?? '';
  if (link === note.mediaUrl || !WEB_URL_RE.test(link)) return note.mediaUrl;
  return keepsNoteKeys(note, link, access) ? link : note.mediaUrl;
}

/** What a capture tells of its library episode: the note takes it only from its own subscription. */
type CaptureDetails = Pick<EpisodeNote, 'episodeId' | 'podcastId' | 'artworkUrl' | 'transcriptUrl'>;

/** A live capture of a note already on this device: its feed, audio link, access and source. */
type LiveCapture = FeedAccess &
  Partial<CaptureDetails> &
  Pick<NotesCaptureCandidate, 'mediaUrl'> &
  Pick<EpisodeNote, 'privateSourceHash'>;

/** The note was private before this capture: by its record, its recorded source, or its own address. */
function wasPrivateNote(note: KeyedNote): boolean {
  return Boolean(note.isPrivateFeed || note.privateSourceHash) || isPrivateFeedCapture({ feedUrl: note.feedUrl });
}

/**
 * A public note a private capture reached (a login, or a token feed at its address without the
 * query) turns private. Its server key changes now anyway, so it takes the capture's feed,
 * audio link and source together; its own key stays, as the capture was found by that key.
 */
function turnedPrivate<T extends KeyedNote>(note: T, input: LiveCapture): T {
  const link = input.mediaUrl?.trim() ?? '';
  const live = {
    ...note,
    isPrivateFeed: true,
    feedUrl: input.feedUrl || note.feedUrl,
    mediaUrl: WEB_URL_RE.test(link) ? link : note.mediaUrl,
    privateSourceHash: input.privateSourceHash,
  };
  return withPrivateSource(live, input);
}

/**
 * The note's feed, private record, source and audio link after a capture of it. A public note
 * a private capture reaches turns private (`turnedPrivate`). Else the note keeps its own feed,
 * and a note once private stays private: an older token-feed note without the record too. Its
 * first source is the capture's feed only when the capture is private: a public capture at its
 * address without the query would record the public address anyone can hash. Its audio link is
 * refreshed only when that keeps both its keys (`refreshedNoteMediaUrl`).
 */
function recapturedFeed<T extends KeyedNote>(note: T, input: LiveCapture): T {
  const wasPrivate = wasPrivateNote(note);
  const isPrivateCapture = isPrivateFeedCapture(input);
  if (!wasPrivate && isPrivateCapture) return turnedPrivate(note, input);
  const sourceFeed = isPrivateCapture ? input.feedUrl || note.feedUrl : note.feedUrl;
  const sourced = withPrivateSource({ ...note, isPrivateFeed: wasPrivate, feedUrl: sourceFeed }, input);
  const kept = { ...sourced, feedUrl: note.feedUrl };
  return { ...kept, mediaUrl: refreshedNoteMediaUrl(kept, input.mediaUrl, input) };
}

/**
 * A note already on this device as a new capture of it keeps it (`captureEpisodeNow`, Retry):
 * its feed, record, source and link by `recapturedFeed`. The capture's episode and show IDs,
 * artwork and transcript link come along only when the note is on the capture's subscription,
 * or has just moved there: a capture from the same show's other subscription (its public feed
 * and a member feed at one address) would tie the note to that show's episode, so its Retry
 * would find the other subscription.
 */
export function recapturedNote<T extends KeyedNote & Partial<CaptureDetails>>(note: T, input: LiveCapture): T {
  const kept = recapturedFeed(note, input);
  if (!isSameFeedSubscription(kept.feedUrl, input.feedUrl)) return kept;
  return {
    ...kept,
    episodeId: input.episodeId ?? kept.episodeId,
    podcastId: input.podcastId ?? kept.podcastId,
    artworkUrl: input.artworkUrl ?? kept.artworkUrl,
    transcriptUrl: input.transcriptUrl ?? kept.transcriptUrl,
  };
}

/** The note's job runs on the server: job polling (`pollPendingJobs`) settles it, ready or failed. */
export function hasJobInFlight(note: Pick<EpisodeNote, 'status' | 'jobId'>): boolean {
  return (note.status === 'queued' || note.status === 'processing') && Boolean(note.jobId);
}

/**
 * A capture of a note already on this device opens it as it is: a ready note (nothing is
 * sent), or one whose job still runs. Capturing that one again could re-key it (a public note
 * turned private), miss the running job at `/lookup` and start a second full-price job. A job
 * that never finishes is pruned by the server once its lifetime passes (`NOTES_JOB_TTL_MS`, a
 * day by default, after its last change); polling then gets `404` and marks the note failed,
 * so Retry captures it again.
 */
export function opensNoteAsIs(note: Pick<EpisodeNote, 'status' | 'jobId'>): boolean {
  return note.status === 'ready' || hasJobInFlight(note);
}

/**
 * The library show is the note's own subscription: the show at its feed address, login, path
 * and query (`isSameFeedSubscription`; http and https alike). Another show the note was matched
 * to (by its audio link, or its feed's address without the query) lends neither its login nor
 * its episodes: they would re-key the note or send another subscription's links under its key.
 */
function ownSubscription(
  note: StoredNoteCaptureFields,
  show: LibraryShowAccess | undefined
): LibraryShowAccess | undefined {
  return show && isSameFeedSubscription(note.feedUrl, show.feedUrl) ? show : undefined;
}

/**
 * The library episode is surely the note's: the same episode ID or guid, of the note's own
 * subscription. A show keeps its ID when its feed moves (to a token feed, or another host), so
 * the ID alone never ties a moved feed's links to the note's old address and key.
 */
function isNoteEpisode(
  note: StoredNoteCaptureFields,
  episode: LibraryEpisodeLink,
  ownShow: LibraryShowAccess | undefined
): boolean {
  const guid = note.episodeGuid?.trim();
  const sameId = Boolean(note.episodeId) && note.episodeId === episode.id;
  const sameGuid = Boolean(guid) && (episode.guid || episode.id).trim() === guid;
  return (sameId || sameGuid) && ownShow?.id === episode.podcastId;
}

/** A stored note's access to its feed: its library show's saved login, and its own record. */
function storedNoteAccess(note: StoredNoteCaptureFields, show: LibraryShowAccess | undefined): CaptureAccess {
  return {
    username: show?.settings.username,
    hasPassword: show?.settings.hasPassword,
    isImportedMedia: show?.isImportedMedia,
    isPrivateFeed: note.isPrivateFeed,
  };
}

/**
 * The capture input for a note already on this device (Retry, backfill). A note keeps no
 * login, so the saved username, password and imported-media flag come from its library
 * show, when that is its own subscription (`ownSubscription`). The note's own record that its
 * feed was private (`isPrivateFeed`) also comes along, so the feed stays private after its show
 * leaves the library. A note made before that was recorded, whose show is gone, has only its
 * URLs to decide, as any capture without a login. Its library episode, when surely the note's
 * (`isNoteEpisode`), gives its ID and current audio link, kept as a live capture keeps them
 * (`recapturedNote`), with the private source the note is sent with.
 */
export function captureInputForStoredNote(
  note: StoredNoteCaptureFields,
  show: LibraryShowAccess | undefined,
  episode?: LibraryEpisodeLink
): StoredNoteCaptureFields & Pick<NotesCaptureCandidate, 'username' | 'hasPassword' | 'isImportedMedia'> {
  const ownShow = ownSubscription(note, show);
  const access = storedNoteAccess(note, ownShow);
  const own = episode && isNoteEpisode(note, episode, ownShow) ? episode : undefined;
  const live = recapturedNote(note, { ...access, feedUrl: note.feedUrl, mediaUrl: own?.mediaUrl });
  return {
    episodeId: own?.id ?? note.episodeId,
    podcastId: own?.podcastId ?? note.podcastId,
    podcastTitle: note.podcastTitle,
    episodeTitle: note.episodeTitle,
    artworkUrl: note.artworkUrl,
    feedUrl: live.feedUrl,
    episodeGuid: note.episodeGuid,
    mediaUrl: live.mediaUrl,
    transcriptUrl: note.transcriptUrl,
    publishedAt: note.publishedAt,
    listenedAt: note.listenedAt,
    durationSec: note.durationSec,
    privateSourceHash: live.privateSourceHash,
    ...access,
  };
}

/** What a Generate tap says for an Archive copy: downloaded back, or streamed this session. */
export const ARCHIVED_COPY_CAPTURE_NOTICE = {
  title: 'Notes & Transcripts',
  message: "Notes need the episode from its feed, so they can't be made from your Archive copy.",
};

/**
 * An Archive copy: an episode downloaded back that its feed no longer lists, or a
 * session-only stream whose short-lived private link must never be sent.
 */
export function isArchiveCopyCapture(input: Pick<NotesCaptureCandidate, 'podcastId' | 'episodeGuid'>): boolean {
  return (
    isRestoredCopy({ guid: input.episodeGuid ?? '' }) ||
    isArchivePlaybackEpisode({ podcastId: input.podcastId ?? '' })
  );
}

/**
 * Why an episode cannot be captured, or null when it can. The server makes Notes only from
 * audio its feed lists, so an Archive copy cannot be sent (`isArchiveCopyCapture`). Local
 * and imported media never leave the device. Private feeds are allowed only when the user
 * turned off "Skip Private Feeds" (or the caller confirmed an explicit override).
 */
export function getNotesCaptureBlock(
  input: NotesCaptureCandidate,
  options: { skipPrivateFeeds: boolean; allowPrivateOverride?: boolean }
): NotesCaptureBlock | null {
  if (isArchiveCopyCapture(input)) return 'archived_copy';
  const mediaUrl = input.mediaUrl?.trim() ?? '';
  if (input.isImportedMedia || !WEB_URL_RE.test(mediaUrl)) return 'local_media';
  const allowPrivate = Boolean(options.allowPrivateOverride) || !options.skipPrivateFeeds;
  if (!allowPrivate && (input.isPrivateFeed || isPrivateEpisodeForNotes(input))) return 'private_feed';
  return null;
}

/** The two hashes a private feed sends in place of its feed and guid (`computePrivateEpisodeKey`). */
type PrivateKeyFields = Partial<Pick<PrivateEpisodeKey, 'sourceHash' | 'episodeIdHash'>>;

/** What the server may learn about where an episode comes from. */
export interface QueueNoteKeys extends PrivateKeyFields {
  serverEpisodeKey: string;
  publicFeedUrl?: string;
}

type ArchiveCapture = Pick<NotesCaptureCandidate, 'feedUrl' | 'episodeGuid' | 'username'> & { mediaUrl: string };

/**
 * A private capture's key: from the source a note recorded (`withPrivateSource`), else from the
 * one every capture and library match uses (`privateSourceUrl`).
 */
function privateCaptureKey(input: ArchiveCapture & Pick<EpisodeNote, 'privateSourceHash'>): PrivateEpisodeKey {
  const source = input.privateSourceHash
    ? { sourceHash: input.privateSourceHash }
    : { sourceUrl: privateSourceUrl(input.feedUrl, input.mediaUrl, input.username) };
  return computePrivateEpisodeKey({ mediaUrl: input.mediaUrl, guid: input.episodeGuid, ...source });
}

/** The guid a request may send: trimmed, as the key and the server read it; '' is none. */
function sentGuid(input: { episodeGuid?: string }): string {
  return input.episodeGuid?.trim() ?? '';
}

/**
 * The feed address a public capture may send: the feed as the server reads it
 * (`canonicalizeUrlWithoutQuery`), a web address only. A blank feed or another scheme sends none.
 */
function sendableFeedUrl(feedUrl: string | undefined): string | undefined {
  const canonical = feedUrl ? canonicalizeUrlWithoutQuery(feedUrl, true) : '';
  return WEB_URL_RE.test(canonical) ? canonical : undefined;
}

/**
 * The feed and guid a public capture sends to `/queue` and `/archive/store`: both or neither,
 * as the server takes them. The server verifies the key, so it is made from exactly these
 * (`computeEpisodeKey`), else from the audio address alone.
 */
function sentFeedAndGuid(input: {
  feedUrl?: string;
  episodeGuid?: string;
}): { feedUrl: string; guid: string } | undefined {
  const feedUrl = sendableFeedUrl(input.feedUrl);
  const guid = sentGuid(input);
  return feedUrl && guid ? { feedUrl, guid } : undefined;
}

/** The server rejects an empty or null hash, so a hash the key lacks is left out of the body. */
function privateKeyFields(key: PrivateKeyFields): PrivateKeyFields {
  return {
    ...(key.sourceHash ? { sourceHash: key.sourceHash } : {}),
    ...(key.episodeIdHash ? { episodeIdHash: key.episodeIdHash } : {}),
  };
}

/**
 * The episode key and feed address for `/queue`. A private feed (`isPrivateFeedCapture`, or a
 * note that recorded its feed as private) never sends its address or guid: the server keys the
 * episode by their hashes and its audio address (`computePrivateEpisodeKey`), the source being
 * the one the note recorded, if any. `access` carries the show's saved login, which the feed URL
 * alone does not show. A public feed is keyed by what it sends (`sentFeedAndGuid`).
 */
export function queueNoteKeys(note: KeyedNote, access: CaptureAccess): QueueNoteKeys {
  if (isPrivateNote(note, access)) {
    const key = privateCaptureKey({ ...note, username: access.username });
    return { serverEpisodeKey: key.episodeKey, ...privateKeyFields(key) };
  }
  const serverEpisodeKey = computeEpisodeKey(sentFeedAndGuid(note) ?? { mediaUrl: note.mediaUrl });
  return { serverEpisodeKey, publicFeedUrl: sendableFeedUrl(note.feedUrl) };
}

/** Where an archived episode comes from, as `/archive/store` may learn it. */
export interface ArchiveStoreIdentity extends PrivateKeyFields {
  episodeKey: string;
  feedUrl?: string;
  guid?: string;
  artworkUrl?: string;
}

/**
 * The key and source details for `/archive/store`. A public feed sends its address, guid and
 * artwork, by the rule `/queue` uses (`sentFeedAndGuid`) and keyed by exactly what it sends:
 * the server takes a feed only with a guid, so without one it sends neither and is keyed by its
 * audio. A private feed, by the same rule as `queueNoteKeys` (a saved login included), sends
 * none of them: the server could keep an address it cannot tell is private. It is keyed by its
 * source hash, audio address and guid hash.
 */
export function archiveStoreIdentity(
  input: ArchiveCapture & FeedAccess & { artworkUrl?: string }
): ArchiveStoreIdentity {
  if (isPrivateFeedCapture(input)) {
    const key = privateCaptureKey(input);
    return { episodeKey: key.episodeKey, ...privateKeyFields(key) };
  }
  const sent = sentFeedAndGuid(input);
  return {
    episodeKey: computeEpisodeKey(sent ?? { mediaUrl: input.mediaUrl }),
    ...sent,
    ...(input.artworkUrl ? { artworkUrl: input.artworkUrl } : {}),
  };
}

/** `/archive/store` body: the source details `archiveStoreIdentity` allows, then the titles. */
export function buildArchiveStoreInput(
  input: ArchiveCapture &
    FeedAccess & {
      artworkUrl?: string;
      podcastTitle?: string;
      episodeTitle?: string;
      publishedAt?: number;
      durationSec?: number;
    }
): ArchiveStoreInput {
  return {
    ...archiveStoreIdentity(input),
    mediaUrl: input.mediaUrl,
    podcastTitle: input.podcastTitle,
    episodeTitle: input.episodeTitle,
    // Kept with this listener's copy, so any device restores it under its show and date.
    publishedAtMs: input.publishedAt || undefined,
    durationMs: input.durationSec ? input.durationSec * MS_PER_SECOND : undefined,
  };
}

/**
 * The episode's copy already in the Archive, under any key it may have been archived with:
 * its feed key (or a restored copy's own key; `exactCaptureKey`), then the same feed identity
 * and guid (archived under http, now https, or back), then a copy of the same feed listed
 * without a guid, re-hashed with its address (`guidlessFeedCopies`, as the library matches it),
 * then a private feed's keys (`audioKeyCopy`). The guid is trimmed first, as the library's is.
 * For an episode in the library, `findCopyBeforeArchiving` takes the library's own answer.
 */
export function findArchivedCopyForCapture(
  input: ArchiveCapture,
  archived: readonly ArchivedEpisodeItem[]
): ArchivedEpisodeItem | undefined {
  if (archived.length === 0) return undefined;
  const index = archiveCopyIndex(archived);
  const capture = { ...input, episodeGuid: input.episodeGuid?.trim() };
  const exactKey = exactCaptureKey(capture);
  return (
    (exactKey === undefined ? undefined : index.byKey.get(exactKey)) ??
    feedGuidCopy(capture, index) ??
    guidlessFeedCopy(capture, index) ??
    audioKeyCopy(capture, index)
  );
}

/** A capture's episode as the library holds it, with what the library's own match needs. */
export interface LibraryCapture {
  episode: MatchedEpisode;
  podcast: MatchedShow | undefined;
  /** `archiveLibrary` of every library show, as the rows' "Archived" mark uses it. */
  library: ArchiveLibrary;
}

/**
 * The capture's copy already in the Archive, checked before it is archived and charged. An
 * episode in the library takes the library's own answer (`findArchivedCopy`, its row's
 * "Archived" mark, which also follows a show whose feed moved by its title), so nothing shown
 * as archived is archived again; any other capture is matched by its own keys.
 */
export function findCopyBeforeArchiving(
  input: ArchiveCapture,
  archived: readonly ArchivedEpisodeItem[],
  inLibrary: LibraryCapture | undefined
): ArchivedEpisodeItem | undefined {
  if (!inLibrary) return findArchivedCopyForCapture(input, archived);
  return findArchivedCopy(inLibrary.episode, inLibrary.podcast, archived, inLibrary.library);
}

function feedGuidCopy(input: ArchiveCapture, index: ArchiveCopyIndex): ArchivedEpisodeItem | undefined {
  const feed = feedIdentity(input.feedUrl);
  return feed && input.episodeGuid ? index.byFeedGuid.get(pairKey(feed, input.episodeGuid)) : undefined;
}

function guidlessFeedCopy(
  { feedUrl, episodeGuid: guid, mediaUrl }: ArchiveCapture,
  index: ArchiveCopyIndex
): ArchivedEpisodeItem | undefined {
  const feed = feedIdentity(feedUrl);
  if (!feedUrl || !feed || !guid) return undefined;
  // The exact key already covered the capture's own address.
  const covered = canonicalizeUrlWithoutQuery(feedUrl);
  const keyAt = (archivedFeed: string) => computeEpisodeKey({ feedUrl: archivedFeed, guid, mediaUrl });
  for (const copy of guidlessFeedCopies(index, feed, covered, keyAt)) return copy;
  return undefined;
}

/**
 * A private feed's copy, listed without a feed: by its private key, else by the v1 audio key
 * (`pine-ep-v1|media`) of a copy archived before private keys. The library's rule decides
 * either (`audioKeyCopies`), so capture and library agree on every such copy.
 */
function audioKeyCopy(input: ArchiveCapture, index: ArchiveCopyIndex): ArchivedEpisodeItem | undefined {
  const claim = { guid: input.episodeGuid, mediaUrl: input.mediaUrl };
  const keyOf = (kind: AudioKeyKind) =>
    kind === 'private' ? privateCaptureKey(input).episodeKey : computeEpisodeKey({ mediaUrl: input.mediaUrl });
  for (const copy of audioKeyCopies(index, claim, keyOf)) return copy;
  return undefined;
}

type QueuedNote = Pick<EpisodeNote, 'episodeGuid' | 'transcriptUrl'>;

/** `/queue` gets the feed and guid only for a public feed, and only with a guid (`sentGuid`). */
function sendsPublicFeed(note: QueuedNote, keys: QueueNoteKeys): boolean {
  return Boolean(keys.publicFeedUrl && sentGuid(note));
}

/**
 * The transcript link `/queue` sends, or undefined. Without a public feed the server keys the
 * episode by its audio URL and cannot verify a transcript link on another host, so the link is
 * omitted and the server transcribes the audio instead of rejecting the job.
 */
export function queuedTranscriptUrl(note: QueuedNote, keys: QueueNoteKeys): string | undefined {
  return sendsPublicFeed(note, keys) && note.transcriptUrl ? note.transcriptUrl : undefined;
}

/** `/queue` body: the keys `queueNoteKeys` allows, the transcript link `queuedTranscriptUrl` allows. */
export function buildQueueNotePayload(
  note: Pick<
    EpisodeNote,
    | 'mediaUrl'
    | 'episodeGuid'
    | 'podcastTitle'
    | 'episodeTitle'
    | 'publishedAt'
    | 'durationSec'
    | 'transcriptUrl'
    | 'audioHash'
  >,
  keys: QueueNoteKeys
): QueueNoteRequestPayload {
  const transcriptUrl = queuedTranscriptUrl(note, keys);
  return {
    episodeKey: keys.serverEpisodeKey,
    ...(isValidAudioHash(note.audioHash) ? { audioHash: note.audioHash } : {}),
    mediaUrl: note.mediaUrl,
    ...(sendsPublicFeed(note, keys) ? { feedUrl: keys.publicFeedUrl, guid: sentGuid(note) } : privateKeyFields(keys)),
    podcastTitle: note.podcastTitle,
    episodeTitle: note.episodeTitle,
    publishedAt:
      note.publishedAt > 0 ? new Date(note.publishedAt).toISOString() : undefined,
    durationSec: note.durationSec || undefined,
    ...(transcriptUrl ? { transcriptUrl } : {}),
  };
}

/**
 * A stored note in a backfill quote, as its capture (`runBackfillForPending`) will send it: under
 * the key `queueNoteKeys` gives with its library show's login and its library episode's audio
 * link (`captureInputForStoredNote`), and priced with a transcript link only when `/queue` gets
 * one. `/estimate-backfill` only looks the key up, so the quote needs no other identity.
 */
export function backfillEstimateInput(
  note: EpisodeNote,
  show: LibraryShowAccess | undefined,
  episode?: LibraryEpisodeLink
): BackfillEpisodeInput {
  const input = captureInputForStoredNote(note, show, episode);
  const keys = queueNoteKeys(input, input);
  return {
    episodeKey: keys.serverEpisodeKey,
    durationSec: note.durationSec,
    hasTranscriptUrl: queuedTranscriptUrl(input, keys) !== undefined,
  };
}

/**
 * A capture of a note already on this device (a new capture of its episode, Retry, backfill):
 * the feed, private record, source and audio link it keeps, the library show and episode it
 * may take a login and a fresh link from, and the fresh link it may switch to after a definite
 * `/lookup` miss (`fallbackNoteMediaUrl`, ADR-034).
 */

import type { Episode, Podcast } from '../../models/types';
import { captureEpisodeKey, exactCaptureKey } from './archiveIdentity';
import {
  CaptureAccess,
  FeedAccess,
  isPrivateEpisodeCapture,
  isPrivateFeedCapture,
  isPrivateNote,
  isWebUrl,
  KeyedNote,
  queuedTranscriptUrl,
  queueNoteKeys,
  withPrivateSource,
} from './captureKeys';
import type { NotesCaptureCandidate } from './noteCapture';
import { BackfillEpisodeInput, EpisodeNote, isSameFeedSubscription } from './notesModel';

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

/** A capture's feed, access and audio link, as a fresh link is judged by. */
type FreshLinkCapture = FeedAccess & Pick<NotesCaptureCandidate, 'mediaUrl'>;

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
 * the note its source first (`withPrivateSource`), as the source may be its audio link, and
 * only a link from the note's own subscription (`recapturedFeed`): the keys ignore the query.
 */
export function refreshedNoteMediaUrl(note: KeyedNote, fresh: string | undefined, access: CaptureAccess): string {
  const link = fresh?.trim() ?? '';
  if (link === note.mediaUrl || !isWebUrl(link)) return note.mediaUrl;
  return keepsNoteKeys(note, link, access) ? link : note.mediaUrl;
}

/**
 * The fresh audio link a capture of a stored note refused only because it changes the key
 * `/queue` sends: a web link, not the note's own, that keeps the note's own key
 * (`captureEpisodeKey`), from the note's own subscription (`isSameFeedSubscription`). A private
 * feed whose signed links carry the token in the path, or that moved host, gives such links.
 * The capture's server step (`runCaptureServerStep`) switches to it only after `/lookup`
 * answers a definite miss under the note's current key: no cached note and no job there, so no
 * lost `/queue` answer charged under it. A link from the same show's other subscription never
 * qualifies: a public teaser link must never replace a member note's. Give it the note as the
 * capture keeps it (`recapturedNote`), so a link the note already took is none.
 */
export function fallbackNoteMediaUrl(note: KeyedNote, capture: FreshLinkCapture): string | undefined {
  const link = capture.mediaUrl?.trim() ?? '';
  if (link === note.mediaUrl || !isWebUrl(link)) return undefined;
  if (!isSameFeedSubscription(note.feedUrl, capture.feedUrl)) return undefined;
  if (captureEpisodeKey({ ...note, mediaUrl: link }) !== captureEpisodeKey(note)) return undefined;
  return keepsNoteKeys(note, link, capture) ? undefined : link;
}

/**
 * How a failed note keyed by its audio link recovers once that link moved (ADR-034). Retry
 * comes first: it can still adopt a job running under the note's key or take a new signed
 * query, and deleting first could leave a paid job behind and charge a second capture.
 */
export const FAILED_NOTE_RECAPTURE_HINT =
  "If Retry keeps failing, this episode's audio link may have changed. Delete this note and capture the episode again.";

/**
 * The recovery hint a failed note shows, or none. A note without a feed and a GUID, and not a
 * restored copy (`exactCaptureKey`), is keyed by its audio link, so a new path is another note:
 * neither `refreshedNoteMediaUrl` nor `fallbackNoteMediaUrl` takes it, and Retry fails again on
 * the old one. Only a fresh capture reaches the new link. A file on this device never moves.
 */
export function failedNoteRecaptureHint(
  note: Pick<EpisodeNote, 'status' | 'feedUrl' | 'episodeGuid' | 'mediaUrl'>
): string | undefined {
  if (note.status !== 'failed' || !isWebUrl(note.mediaUrl)) return undefined;
  return exactCaptureKey(note) === undefined ? FAILED_NOTE_RECAPTURE_HINT : undefined;
}

/** What a capture tells of its library episode: the note takes it only from its own subscription. */
type CaptureDetails = Pick<EpisodeNote, 'episodeId' | 'podcastId' | 'artworkUrl' | 'transcriptUrl'>;

/** A live capture of a note already on this device: its feed, audio link, access and source. */
type LiveCapture = FreshLinkCapture & Partial<CaptureDetails> & Pick<EpisodeNote, 'privateSourceHash'>;

/** The note was private before this capture: by its record, its recorded source, or (no record) its own address. */
function wasPrivateNote(note: KeyedNote): boolean {
  return isPrivateNote(note, {});
}

/**
 * Whether this capture of the note is private. A note recorded public keeps its listing
 * (ADR-047): its own subscription is private now only by a login, a query or a membership
 * address, never because a listing went away.
 */
function isPrivateLiveCapture(note: KeyedNote, input: LiveCapture): boolean {
  if (note.isPrivateFeed === false && isSameFeedSubscription(note.feedUrl, input.feedUrl)) {
    return isPrivateFeedCapture(input, { tokenPathListed: true });
  }
  return isPrivateEpisodeCapture({ ...input, episodeGuid: note.episodeGuid, mediaUrl: input.mediaUrl || note.mediaUrl });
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
    mediaUrl: isWebUrl(link) ? link : note.mediaUrl,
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
 * refreshed only from its own subscription (`isSameFeedSubscription`), and only when that keeps
 * both its keys (`refreshedNoteMediaUrl`). Both keys drop the link's query, so they cannot tell
 * a member's signed link from the same show's public or teaser link, or another member's token.
 */
function recapturedFeed<T extends KeyedNote>(note: T, input: LiveCapture): T {
  const wasPrivate = wasPrivateNote(note);
  const isPrivateCapture = isPrivateLiveCapture(note, input);
  if (!wasPrivate && isPrivateCapture) return turnedPrivate(note, input);
  const sourceFeed = isPrivateCapture ? input.feedUrl || note.feedUrl : note.feedUrl;
  const sourced = withPrivateSource({ ...note, isPrivateFeed: wasPrivate, feedUrl: sourceFeed }, input);
  const kept = { ...sourced, feedUrl: note.feedUrl };
  if (!isSameFeedSubscription(note.feedUrl, input.feedUrl)) return kept;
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

/** A stored note's capture input, with the fresh link it may switch to (`fallbackNoteMediaUrl`). */
export type StoredNoteCaptureInput = StoredNoteCaptureFields &
  Pick<NotesCaptureCandidate, 'username' | 'hasPassword' | 'isImportedMedia'> & { fallbackMediaUrl?: string };

/**
 * The capture input for a note already on this device (Retry, backfill). A note keeps no
 * login, so the saved username, password and imported-media flag come from its library
 * show, when that is its own subscription (`ownSubscription`). The note's own record that its
 * feed was private (`isPrivateFeed`) also comes along, so the feed stays private after its show
 * leaves the library. A note made before that was recorded, whose show is gone, has only its
 * URLs to decide, as any capture without a login. Its library episode, when surely the note's
 * (`isNoteEpisode`), gives its ID and current audio link, kept as a live capture keeps them
 * (`recapturedNote`), with the private source the note is sent with. A current link refused
 * only for the key `/queue` sends comes along as `fallbackMediaUrl`.
 */
export function captureInputForStoredNote(
  note: StoredNoteCaptureFields,
  show: LibraryShowAccess | undefined,
  episode?: LibraryEpisodeLink
): StoredNoteCaptureInput {
  const ownShow = ownSubscription(note, show);
  const access = storedNoteAccess(note, ownShow);
  const own = episode && isNoteEpisode(note, episode, ownShow) ? episode : undefined;
  const capture = { ...access, feedUrl: note.feedUrl, mediaUrl: own?.mediaUrl };
  const live = recapturedNote(note, capture);
  const fallbackMediaUrl = fallbackNoteMediaUrl(live, capture);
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
    ...(fallbackMediaUrl ? { fallbackMediaUrl } : {}),
  };
}

/**
 * A stored note in a backfill quote, as its capture (`runBackfillForPending`) will send it: under
 * the key `queueNoteKeys` gives with its library show's login and its library episode's audio
 * link (`captureInputForStoredNote`), and priced with a transcript link only when `/queue` gets
 * one. `/estimate-backfill` only looks the key up, so the quote needs no other identity. A quote
 * is an estimate: it stays on the note's current key, though its capture may switch to the
 * fresh link after a miss there (`fallbackMediaUrl`); a miss is then priced as a fresh job,
 * which the new key almost surely is too.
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

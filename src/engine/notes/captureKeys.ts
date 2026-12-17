/**
 * What a capture tells the server: whether its feed is private, the episode key, and the exact
 * `/queue` and `/archive/store` request bodies. A private feed sends hashes in place of its
 * address and guid (ADR-031, ADR-032).
 */

import { classifyFeedShape } from '../discovery/feedPrivacy';
import { isDerivedGuid } from './adTimesAsk';
import type { NotesCaptureCandidate } from './noteCapture';
import {
  ArchiveStoreInput,
  computeEpisodeKey,
  computePrivateEpisodeKey,
  computePrivateSourceHash,
  EpisodeNote,
  isPrivateEpisodeForNotes,
  isValidAudioHash,
  PrivateEpisodeKey,
  privateSourceUrl,
  QueueNoteRequestPayload,
} from './notesModel';

const WEB_URL_RE = /^https?:\/\//i;
const MS_PER_SECOND = 1000;

/** An http or https address: the only kind of link a capture sends. */
export function isWebUrl(url: string): boolean {
  return WEB_URL_RE.test(url);
}

export type FeedAccess = Pick<
  NotesCaptureCandidate,
  'feedUrl' | 'username' | 'hasPassword' | 'isImportedMedia' | 'isPrivateFeed'
>;
/** A capture's access to its feed besides the address: the show's saved login, the note's record. */
export type CaptureAccess = Omit<FeedAccess, 'feedUrl'>;

/** What a note's keys are made from (`captureEpisodeKey`, `queueNoteKeys`). */
export type KeyedNote = Pick<EpisodeNote, 'feedUrl' | 'episodeGuid' | 'mediaUrl' | 'isPrivateFeed' | 'privateSourceHash'>;

/**
 * The feed's address and guid may not leave the device: a stored note recorded the feed as
 * private, or the show is saved with a login, is imported media, or has a token or private
 * host in its address. The audio address does not count: it is sent either way.
 * `tokenPathListed` reads a token-shaped path as listed: a note keyed while its feed was listed.
 */
export function isPrivateFeedCapture(input: FeedAccess, options: { tokenPathListed?: boolean } = {}): boolean {
  if (input.isPrivateFeed) return true;
  return isPrivateEpisodeForNotes({
    feedUrl: input.feedUrl,
    username: input.username,
    hasPassword: input.hasPassword,
    isImportedMedia: input.isImportedMedia,
    tokenPathListed: options.tokenPathListed,
  });
}

/**
 * A feed public only by a listing (its one private sign a token-shaped path) gives its episodes
 * a feed key only with the publisher's own GUID: a GUID the app made up (`isDerivedGuid`) is in
 * no feed, so the server could never verify it (review: Astra F6). Such an episode keeps the
 * private key it had before the listing.
 */
function hasMadeUpGuidOnListedOnlyFeed(input: FeedAccess & { episodeGuid?: string; mediaUrl?: string }): boolean {
  const guid = input.episodeGuid?.trim() ?? '';
  if (!guid || !input.feedUrl || classifyFeedShape(input.feedUrl) !== 'path-token') return false;
  return isDerivedGuid(guid, input.mediaUrl ?? '');
}

/**
 * Whether a capture with no record yet is private: its feed (`isPrivateFeedCapture`), or a
 * listed-only feed's episode without a publisher GUID. A new note records the answer
 * (`isPrivateFeed`), and from then on the record decides (`isPrivateNote`).
 */
export function isPrivateEpisodeCapture(input: FeedAccess & { episodeGuid?: string; mediaUrl?: string }): boolean {
  return isPrivateFeedCapture(input) || hasMadeUpGuidOnListedOnlyFeed(input);
}

/**
 * `/queue` sends the note as a private feed's: by the note's own record, or its show's login and
 * address. Keys are pinned (ADR-047): a note recorded private stays private; a note recorded
 * public was keyed while its feed was public, so a listing gone since never re-keys it (only a
 * login, a query or a membership address can). An older note with no record follows today's rule.
 */
export function isPrivateNote(note: KeyedNote, access: CaptureAccess): boolean {
  if (note.isPrivateFeed || note.privateSourceHash) return true;
  if (note.isPrivateFeed === false) return isPrivateFeedCapture({ ...access, feedUrl: note.feedUrl }, { tokenPathListed: true });
  return isPrivateEpisodeCapture({ ...access, feedUrl: note.feedUrl, episodeGuid: note.episodeGuid, mediaUrl: note.mediaUrl });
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

/** The two hashes a private feed sends in place of its feed and guid (`computePrivateEpisodeKey`). */
type PrivateKeyFields = Partial<Pick<PrivateEpisodeKey, 'sourceHash' | 'episodeIdHash'>>;

/** What the server may learn about where an episode comes from. */
export interface QueueNoteKeys extends PrivateKeyFields {
  serverEpisodeKey: string;
  publicFeedUrl?: string;
}

export type ArchiveCapture = Pick<NotesCaptureCandidate, 'feedUrl' | 'episodeGuid' | 'username'> & { mediaUrl: string };

/**
 * A private capture's key: from the source a note recorded (`withPrivateSource`), else from the
 * one every capture and library match uses (`privateSourceUrl`).
 */
export function privateCaptureKey(input: ArchiveCapture & Pick<EpisodeNote, 'privateSourceHash'>): PrivateEpisodeKey {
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
 * The feed address a public capture may send: the feed as subscribed, without its fragment, a
 * web address only, so the server verifies the episode at the address the app reads (some hosts
 * answer only with a trailing slash; review: Astra F13) and reads its listing as the app does.
 * The key is the canonical form either way (`computeEpisodeKey`). A blank feed or another
 * scheme sends none.
 */
function sendableFeedUrl(feedUrl: string | undefined): string | undefined {
  const address = feedUrl?.trim().split('#')[0] ?? '';
  return isWebUrl(address) ? address : undefined;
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
  if (isPrivateEpisodeCapture(input)) {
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

/** What `/queue` sends of a note besides its keys. */
export type QueuedNoteFields = Pick<
  EpisodeNote,
  | 'mediaUrl'
  | 'episodeGuid'
  | 'podcastTitle'
  | 'episodeTitle'
  | 'publishedAt'
  | 'durationSec'
  | 'transcriptUrl'
  | 'audioHash'
>;

/** `/queue` body: the keys `queueNoteKeys` allows, the transcript link `queuedTranscriptUrl` allows. */
export function buildQueueNotePayload(note: QueuedNoteFields, keys: QueueNoteKeys): QueueNoteRequestPayload {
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

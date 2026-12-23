/**
 * The privacy facts shared by Markdown, My Notes and clips. An Archive copy can
 * be filed under a public show whose title happened to match on this device.
 */
import { classifyFeedPrivacy, classifyFeedShape, FeedAuthSettings } from '../discovery/feedPrivacy';
import { isRestoredCopyGuid } from './archiveIdentity';
import { archivePlaybackEpisodeId, ARCHIVE_PLAYBACK_PODCAST_ID } from './archivePlayback';
import { restoredEpisodeId } from './archiveRestore';
import { EpisodeNote, isPrivateEpisodeForNotes, isPrivateNoteSource, PersonalNote } from './notesModel';

type PersonalSource = Pick<PersonalNote, 'episodeKey' | 'episodeId' | 'podcastId' | 'feedUrl' | 'isPrivateFeed'>;
type EpisodeSource = Pick<EpisodeNote,
  keyof PersonalSource | 'episodeGuid' | 'mediaUrl' | 'authenticatedFeed' | 'privateSourceHash'>;

interface OwnSubscription {
  podcast?: { feedUrl: string; settings?: FeedAuthSettings; isImportedMedia?: boolean };
  episode?: { guid: string };
}

export function fromArchive(source: Pick<PersonalSource, 'podcastId' | 'episodeId' | 'episodeKey'>): boolean {
  return source.podcastId === ARCHIVE_PLAYBACK_PODCAST_ID ||
    source.episodeId === restoredEpisodeId(source.episodeKey) ||
    source.episodeId === archivePlaybackEpisodeId(source.episodeKey);
}

export function isPrivatePersonalNote(personal: PersonalSource, authenticatedFeed = false): boolean {
  return authenticatedFeed || Boolean(personal.isPrivateFeed) || fromArchive(personal) ||
    isPrivateEpisodeForNotes({ feedUrl: personal.feedUrl });
}

/** Facts that make a feed private whatever the public listings say. */
function hasPrivateRecord(note: EpisodeSource, own?: OwnSubscription, stored?: EpisodeSource): boolean {
  const podcast = own?.podcast;
  return [note, stored].some((n) => n &&
    (n.isPrivateFeed || n.privateSourceHash || fromArchive(n) || isRestoredCopyGuid(n.episodeGuid))) ||
    // A copy in the library says nothing of the feed a note recorded public before it.
    ((note.isPrivateFeed ?? stored?.isPrivateFeed) !== false && isRestoredCopyGuid(own?.episode?.guid)) ||
    Boolean(podcast && (podcast.isImportedMedia ||
      classifyFeedPrivacy(podcast.feedUrl, podcast.settings, { tokenPathListed: true })));
}

/** Signs that also come from a token-shaped address no public listing clears today. */
function hasPrivateSign(note: EpisodeSource, personal?: PersonalSource | null, own?: OwnSubscription): boolean {
  const podcast = own?.podcast;
  return Boolean(personal && isPrivatePersonalNote({ ...personal, feedUrl: personal.feedUrl || note.feedUrl })) ||
    Boolean(podcast && classifyFeedPrivacy(podcast.feedUrl, podcast.settings));
}

/**
 * Keep evidence of a private feed even when a stale result or cached file predates it.
 * Audio-only restrictions still apply at export without reclassifying a public feed.
 * A note recorded public at a token-shaped address was keyed while that address was listed:
 * a listing gone since hides it in exports, but never re-keys the note (ADR-047).
 * So does My Notes written on an Archive copy: the copy is private, the episode's feed is not.
 * `authenticatedFeed` is this function's own export-only answer: it is kept, never read as proof.
 */
export function withNotePrivacy<T extends EpisodeSource>(
  note: T,
  personal?: PersonalSource | null,
  own?: OwnSubscription,
  stored?: EpisodeSource
): T {
  if (note.isPrivateFeed) return note;
  if (hasPrivateRecord(note, own, stored)) return { ...note, isPrivateFeed: true };
  const recordedPublic = (note.isPrivateFeed ?? stored?.isPrivateFeed) === false;
  if (hasPrivateSign(note, personal, own)) {
    return recordedPublic && (classifyFeedShape(note.feedUrl) === 'path-token' || (personal && fromArchive(personal)))
      ? { ...note, isPrivateFeed: false, authenticatedFeed: true }
      : { ...note, isPrivateFeed: true };
  }
  if (stored && stored !== note && isPrivateNoteSource(stored) && !isPrivateNoteSource(note)) {
    return { ...note, authenticatedFeed: true };
  }
  return note;
}

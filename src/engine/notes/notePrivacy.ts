/**
 * The privacy facts shared by Markdown, My Notes and clips. An Archive copy can
 * be filed under a public show whose title happened to match on this device.
 */
import { classifyFeedPrivacy, FeedAuthSettings } from '../discovery/feedPrivacy';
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

function fromArchive(source: PersonalSource): boolean {
  return source.podcastId === ARCHIVE_PLAYBACK_PODCAST_ID ||
    source.episodeId === restoredEpisodeId(source.episodeKey) ||
    source.episodeId === archivePlaybackEpisodeId(source.episodeKey);
}

export function isPrivatePersonalNote(personal: PersonalSource, authenticatedFeed = false): boolean {
  return authenticatedFeed || Boolean(personal.isPrivateFeed) || fromArchive(personal) ||
    isPrivateEpisodeForNotes({ feedUrl: personal.feedUrl });
}

/** Keep evidence of a private feed even when a stale result or cached file predates it.
 * Audio-only restrictions still apply at export without reclassifying a public feed. */
export function withNotePrivacy<T extends EpisodeSource>(
  note: T,
  personal?: PersonalSource | null,
  own?: OwnSubscription,
  stored?: EpisodeSource
): T {
  if (note.isPrivateFeed) return note;
  const podcast = own?.podcast;
  const privateFeed = note.authenticatedFeed || note.privateSourceHash || fromArchive(note) ||
    isRestoredCopyGuid(note.episodeGuid) || isRestoredCopyGuid(own?.episode?.guid) ||
    (stored && (stored.isPrivateFeed || stored.privateSourceHash || stored.authenticatedFeed ||
      fromArchive(stored) || isRestoredCopyGuid(stored.episodeGuid))) ||
    (personal && isPrivatePersonalNote({ ...personal, feedUrl: personal.feedUrl || note.feedUrl })) ||
    (podcast && (podcast.isImportedMedia || classifyFeedPrivacy(podcast.feedUrl, podcast.settings)));
  if (privateFeed) return { ...note, isPrivateFeed: true };
  if (stored && stored !== note && isPrivateNoteSource(stored) && !isPrivateNoteSource(note)) {
    return { ...note, authenticatedFeed: true };
  }
  return note;
}

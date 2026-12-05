/**
 * Capture rules shared by the Notes screens and the notes service: which episodes may
 * be sent for notes, and the exact `/queue` request body.
 */

import { isRestoredCopy } from './archiveIdentity';
import { isArchivePlaybackEpisode } from './archivePlayback';
import {
  EpisodeNote,
  isPrivateEpisodeForNotes,
  isValidAudioHash,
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
}

const WEB_URL_RE = /^https?:\/\//i;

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
  if (!allowPrivate && isPrivateEpisodeForNotes(input)) return 'private_feed';
  return null;
}

/**
 * `/queue` body. Without a public feed the server keys the episode by its audio URL and
 * cannot verify a transcript link on another host, so the transcript link is omitted
 * and the server transcribes the audio instead of rejecting the job.
 */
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
  keys: { serverEpisodeKey: string; publicFeedUrl?: string }
): QueueNoteRequestPayload {
  const sendsFeed = Boolean(keys.publicFeedUrl && note.episodeGuid);
  return {
    episodeKey: keys.serverEpisodeKey,
    ...(isValidAudioHash(note.audioHash) ? { audioHash: note.audioHash } : {}),
    mediaUrl: note.mediaUrl,
    ...(sendsFeed ? { feedUrl: keys.publicFeedUrl, guid: note.episodeGuid } : {}),
    podcastTitle: note.podcastTitle,
    episodeTitle: note.episodeTitle,
    publishedAt:
      note.publishedAt > 0 ? new Date(note.publishedAt).toISOString() : undefined,
    durationSec: note.durationSec || undefined,
    ...(sendsFeed && note.transcriptUrl ? { transcriptUrl: note.transcriptUrl } : {}),
  };
}

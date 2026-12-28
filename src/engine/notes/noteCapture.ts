/**
 * Whether a capture is sent at all, the rule the Notes screens and the notes service share:
 * which episodes may never be sent, and which notes already on this device open as they are.
 * What a capture sends is `captureKeys.ts`; a stored note's recapture, `storedNoteCapture.ts`;
 * its Archive copy, `captureArchiveMatch.ts`; the server step, `captureServerStep.ts`.
 */

import { isRestoredCopy } from './archiveIdentity';
import { isArchivePlaybackEpisode } from './archivePlayback';
import { isWebUrl } from './captureKeys';
import { EpisodeNote, isPrivateEpisodeForNotes } from './notesModel';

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

/** What a Generate tap says for an Archive copy: downloaded back, or streamed this session. */
export const ARCHIVED_COPY_CAPTURE_NOTICE = {
  title: 'Notes & Transcripts',
  message: "Notes need the episode from its feed, so they can't be made from your Archive copy.",
};

/** What a Generate tap says for an episode the Skip Private switch leaves out. */
export const PRIVATE_FEED_CAPTURE_NOTICE = {
  title: 'Private Episode',
  message:
    "Skip Private / Authenticated Feeds is on, so this episode was not sent. To send private episodes, turn that off in Notes & Transcripts settings. Notes still can't be made for files that need a saved password.",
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
  if (input.isImportedMedia || !isWebUrl(mediaUrl)) return 'local_media';
  const allowPrivate = Boolean(options.allowPrivateOverride) || !options.skipPrivateFeeds;
  if (!allowPrivate && (input.isPrivateFeed || isPrivateEpisodeForNotes(input))) return 'private_feed';
  return null;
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

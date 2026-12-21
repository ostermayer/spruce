/**
 * Downloading an archived episode back to the device. The episode returns as if it had just
 * appeared in its feed: unplayed, from the start, under its show, with its original publish
 * date. A downloaded episode is a listener touch, so it counts as unplayed even under
 * "Newest only" (see library/backlog.ts).
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { Episode, Podcast } from '../../models/types';
import { ARCHIVE_LINK_MIN_AGE_MS } from './archivePlayback';
import { sameEpisodeIdentity } from './archiveCopyIndex';
import { findArchivedCopies, isRestoredCopy, restoredEpisodeGuid } from './archiveIdentity';
import { archiveLibrary } from './archiveLibrary';
import { ArchivedEpisodeItem } from './notesModel';

const UNTITLED_ARCHIVED_EPISODE = 'Archived episode';
const RESTORED_ID_PREFIX = 'restored_';
const MS_PER_SEC = 1000;
const MPEG4_AUDIO_FILE = /\.(m4a|mp4|m4b)$/i;

export type ArchiveRestorePlan =
  /** The library still has the episode: put the file on it. */
  | { kind: 'update'; episodeId: string }
  /** The show is in the library but its feed no longer lists the episode. */
  | { kind: 'insert'; podcastId: string }
  /** The show left the library and its feed is known: ask to add it back. */
  | { kind: 'resubscribe'; feedUrl: string }
  /** No show to put it under: it goes to Imported Media. */
  | { kind: 'imported' };

export function planArchiveRestore(input: {
  libraryEpisodeId?: string;
  libraryPodcastId?: string;
  feedUrl?: string;
}): ArchiveRestorePlan {
  if (input.libraryEpisodeId) return { kind: 'update', episodeId: input.libraryEpisodeId };
  if (input.libraryPodcastId) return { kind: 'insert', podcastId: input.libraryPodcastId };
  const feedUrl = input.feedUrl?.trim();
  if (feedUrl && /^https?:\/\//i.test(feedUrl)) return { kind: 'resubscribe', feedUrl };
  return { kind: 'imported' };
}

export interface RestoredFile {
  localFileUri: string;
  fileSizeBytes: number;
}

/** The original publish date when it is known, else when it was archived; never "now". */
export function restoredPublishDate(item: Pick<ArchivedEpisodeItem, 'publishedAtMs' | 'archivedAtMs'>): number {
  return item.publishedAtMs || item.archivedAtMs;
}

export function restoredEpisodeId(episodeKey: string): string {
  return `${RESTORED_ID_PREFIX}${episodeKey}`;
}

export function restoredMimeType(localFileUri: string): string {
  return MPEG4_AUDIO_FILE.test(localFileUri.split('?')[0]) ? 'audio/mp4' : 'audio/mpeg';
}

/** A new library episode for an archived copy its feed no longer lists. */
export function buildRestoredEpisode(params: {
  item: ArchivedEpisodeItem;
  podcastId: string;
  file: RestoredFile;
  description: string;
  nowMs: number;
}): Episode {
  const { item, file, nowMs } = params;
  return {
    id: restoredEpisodeId(item.episodeKey),
    podcastId: params.podcastId,
    guid: restoredEpisodeGuid(item.episodeKey),
    title: item.episodeTitle?.trim() || UNTITLED_ARCHIVED_EPISODE,
    description: params.description,
    pubDate: restoredPublishDate(item),
    durationMs: (item.durationSec ?? 0) * MS_PER_SEC,
    positionMs: 0,
    // The original enclosure is unknown here; the archive stays its fallback when the file goes.
    mediaUrl: file.localFileUri,
    mediaType: 'audio',
    mimeType: restoredMimeType(file.localFileUri),
    fileSizeBytes: file.fileSizeBytes || item.bytes,
    artworkUrl: item.artworkUrl,
    isPlayed: false,
    isStarred: false,
    downloadStatus: 'downloaded',
    downloadProgress: 1,
    downloadedAutomatically: false,
    localFileUri: file.localFileUri,
    downloadedAt: nowMs,
    chapters: [],
    bookmarks: [],
    updatedAt: nowMs,
    addedAt: nowMs,
  };
}

/**
 * Chapters a concurrent chapter read applied to the episode while the restore was between its
 * steps (Carbon F8): the commit must keep them, never write the plain import row's empty list.
 * The source follows whichever chapter list is kept.
 */
export function carryLiveChapters(
  previous: Pick<Episode, 'chapters' | 'chaptersSource'>,
  live: Pick<Episode, 'chapters' | 'chaptersSource'> | undefined
): Pick<Episode, 'chapters' | 'chaptersSource'> {
  return live && live.chapters.length > 0
    ? { chapters: live.chapters, chaptersSource: live.chaptersSource }
    : { chapters: previous.chapters, chaptersSource: previous.chaptersSource };
}

/** A library episode with the archived file attached. The store then marks it unplayed. */
export function withRestoredDownload(episode: Episode, file: RestoredFile, nowMs: number): Episode {
  return {
    ...episode,
    downloadStatus: 'downloaded',
    downloadProgress: 1,
    downloadedAutomatically: false,
    localFileUri: file.localFileUri,
    fileSizeBytes: file.fileSizeBytes || episode.fileSizeBytes,
    downloadedAt: nowMs,
    downloadError: undefined,
  };
}

/** Imported Media has no show, so the show's name is kept in the description. */
export function importedRestoreDescription(showTitle: string): string {
  return `From ${showTitle}. Downloaded from your Archive.`;
}

export const RESTORED_IN_SHOW_DESCRIPTION = 'Downloaded from your Archive.';

/**
 * A failed transfer retries once with a fresh link when its link may have expired (signed
 * links last 15 minutes). A link this new failed for another reason, so it is not retried.
 */
export function shouldRetryWithFreshLink(attempt: number, linkAgeMs: number): boolean {
  return attempt === 0 && linkAgeMs >= ARCHIVE_LINK_MIN_AGE_MS;
}

/**
 * Library episodes by the archive key of their copy, for the shows in `podcastIds`. Only
 * those shows are hashed, so a large library stays fast; restored episodes match anywhere.
 */
export function indexLibraryEpisodesByArchiveKey(
  podcasts: readonly Podcast[],
  episodes: readonly Episode[],
  podcastIds: ReadonlySet<string>,
  archived: readonly ArchivedEpisodeItem[]
): Map<string, Episode> {
  const shows = new Map<string, Podcast>();
  for (const podcast of podcasts) if (podcastIds.has(podcast.id)) shows.set(podcast.id, podcast);
  const library = archiveLibrary(podcasts);
  const index = new Map<string, Episode>();
  for (const episode of episodes) {
    const podcast = shows.get(episode.podcastId);
    if (!podcast && !isRestoredCopy(episode)) continue;
    for (const copy of findArchivedCopies(episode, podcast, archived, library)) {
      index.set(copy.episodeKey, episode);
    }
  }
  addSameEpisodeCopies(index, archived);
  return index;
}

/**
 * A copy archived under http and another under https are one episode: both get its mark, also
 * when the episode was downloaded back from one of them.
 */
function addSameEpisodeCopies(index: Map<string, Episode>, archived: readonly ArchivedEpisodeItem[]): void {
  const byIdentity = new Map<string, Episode>();
  for (const copy of archived) {
    const episode = index.get(copy.episodeKey);
    const identity = sameEpisodeIdentity(copy);
    if (episode && identity) byIdentity.set(identity, episode);
  }
  for (const copy of archived) {
    const episode = byIdentity.get(sameEpisodeIdentity(copy));
    if (episode && !index.has(copy.episodeKey)) index.set(copy.episodeKey, episode);
  }
}

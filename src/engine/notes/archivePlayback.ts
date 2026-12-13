/**
 * Playing episodes from the listener's Archive. An archived episode that is still in the
 * library plays as that library episode (the store falls back to the archived copy when the
 * original fails). One that is not (unsubscribed, new device) plays as a session-only
 * episode under a pseudo show that has no database row, so it is not synced or listed.
 * Its resume point and played state stay on this device only (`archiveProgress.ts`), so a
 * relaunch resumes where the listener stopped.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { Episode, Podcast } from '../../models/types';
import { ArchivedEpisodeItem } from './notesModel';
import type { ArchivePlaybackProgress } from './archiveProgress';
import {
  findArchivedCopy,
  findLibraryEpisodeForArchive,
  libraryEpisodeKey,
  MatchedEpisode,
  MatchedShow,
  restoredCopyArchiveKey,
} from './archiveIdentity';
import { archiveLibrary } from './archiveLibrary';

/** Pseudo show of session-only archive playback. No podcast row exists with this ID. */
export const ARCHIVE_PLAYBACK_PODCAST_ID = 'archive-playback';
const ARCHIVE_PLAYBACK_ID_PREFIX = 'archive:';
const UNTITLED_ARCHIVED_EPISODE = 'Archived episode';
export const ARCHIVE_LINK_UNAVAILABLE_MESSAGE =
  "Couldn't open this archived episode. Check your connection and try again.";

export type ArchivedPlaybackPlan =
  | { kind: 'library'; episodeId: string }
  | { kind: 'archive' };

/**
 * The archive key of any playable episode, library or session-only: the key of its copy when
 * the Archive holds one (also one archived before the show's feed moved), else its own.
 * `library` is every library show, so a shared show title ties no copy.
 */
export function archiveKeyForEpisode(
  episode: MatchedEpisode & Pick<Episode, 'podcastId'>,
  podcast: MatchedShow | undefined,
  archived: readonly ArchivedEpisodeItem[],
  library: readonly Pick<Podcast, 'feedUrl' | 'title'>[]
): string {
  if (isArchivePlaybackEpisode(episode)) return episode.guid;
  const copy = findArchivedCopy(episode, podcast, archived, archiveLibrary(library));
  return copy?.episodeKey ?? libraryEpisodeKey(episode, podcast);
}

/**
 * The key Notes use for any playable episode. A session-only stream's guid is its copy's
 * key, which is also its note's; a restored copy's comes from its guid (`libraryEpisodeKey`).
 */
export function noteKeyForEpisode(
  episode: Pick<Episode, 'id' | 'guid' | 'mediaUrl' | 'podcastId'>,
  podcast: Pick<Podcast, 'feedUrl'> | undefined
): string {
  return isArchivePlaybackEpisode(episode) ? episode.guid : libraryEpisodeKey(episode, podcast);
}

export function archivePlaybackEpisodeId(episodeKey: string): string {
  return `${ARCHIVE_PLAYBACK_ID_PREFIX}${episodeKey}`;
}

export function isArchivePlaybackEpisode(episode: Pick<Episode, 'podcastId'>): boolean {
  return episode.podcastId === ARCHIVE_PLAYBACK_PODCAST_ID;
}

export function planArchivedEpisodePlayback(
  item: ArchivedEpisodeItem,
  podcasts: readonly Podcast[],
  episodes: readonly Episode[],
  archived: readonly ArchivedEpisodeItem[]
): ArchivedPlaybackPlan {
  const match = findLibraryEpisodeForArchive(item, podcasts, episodes, archived);
  return match ? { kind: 'library', episodeId: match.id } : { kind: 'archive' };
}

/**
 * A session-only episode for an archived copy. `isArchived` keeps it out of every list,
 * smart playlist, badge count and auto queue. A replay keeps this session's progress;
 * the first play after a launch resumes from the progress saved on this device.
 */
export function buildArchivePlaybackEpisode(
  item: ArchivedEpisodeItem,
  mediaUrl: string,
  nowMs: number,
  previous?: Episode,
  saved?: ArchivePlaybackProgress
): Episode {
  const progress = previous ?? saved;
  return {
    id: archivePlaybackEpisodeId(item.episodeKey),
    podcastId: ARCHIVE_PLAYBACK_PODCAST_ID,
    guid: item.episodeKey,
    title: item.episodeTitle?.trim() || UNTITLED_ARCHIVED_EPISODE,
    description: '',
    pubDate: 0,
    durationMs: progress?.durationMs ?? 0,
    positionMs: progress?.positionMs ?? 0,
    mediaUrl,
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: item.bytes,
    artworkUrl: item.artworkUrl,
    isPlayed: progress?.isPlayed ?? false,
    playedAt: progress?.playedAt,
    isStarred: false,
    downloadStatus: 'not_downloaded',
    downloadProgress: 0,
    chapters: [],
    bookmarks: [],
    isArchived: true,
    addedAt: previous?.addedAt ?? nowMs,
  };
}

/** Adds or refreshes (new short-lived link) the session-only episode for an archived copy. */
export function withArchivePlaybackEpisode(
  episodes: Episode[],
  item: ArchivedEpisodeItem,
  mediaUrl: string,
  nowMs: number,
  saved?: ArchivePlaybackProgress
): Episode[] {
  const id = archivePlaybackEpisodeId(item.episodeKey);
  const previous = episodes.find((episode) => episode.id === id);
  const next = buildArchivePlaybackEpisode(item, mediaUrl, nowMs, previous, saved);
  return previous
    ? episodes.map((episode) => (episode.id === id ? next : episode))
    : [...episodes, next];
}

/** A link this new is not refreshed again, so a link that fails for another reason cannot loop. */
export const ARCHIVE_LINK_MIN_AGE_MS = 60_000;

export interface ArchiveRecoveryInput {
  episode: MatchedEpisode & Pick<Episode, 'podcastId'>;
  podcast?: MatchedShow & Pick<Podcast, 'isImportedMedia'>;
  /**
   * The listener's Archive, once loaded. A copy archived before the show's feed moved is then
   * found too, and an episode without a copy recovers nothing. Before it loads, the episode's
   * own key is tried.
   */
  archivedEpisodes?: readonly ArchivedEpisodeItem[];
  /** Every library show, so a show title another show shares ties no copy. */
  podcasts: readonly Pick<Podcast, 'feedUrl' | 'title'>[];
  /** This player generation already tried an archive link. */
  triedThisGeneration: boolean;
  /** A library episode already plays its archived copy. */
  playingArchivedCopy: boolean;
  /** How old a session-only stream's link is; Infinity when unknown. */
  linkAgeMs: number;
}

/**
 * The archive key a failed stream recovers from, or null. A library episode switches to its
 * archived copy once. A session-only stream's signed link expires after about 15 minutes,
 * so it fetches a fresh link once per player generation, unless its link is brand new.
 */
export function archiveRecoveryKey(input: ArchiveRecoveryInput): string | null {
  if (input.triedThisGeneration) return null;
  if (isArchivePlaybackEpisode(input.episode)) {
    return input.linkAgeMs >= ARCHIVE_LINK_MIN_AGE_MS ? input.episode.guid : null;
  }
  if (input.playingArchivedCopy || !input.podcast || input.podcast.isImportedMedia) return null;
  if (!input.archivedEpisodes?.length) return libraryEpisodeKey(input.episode, input.podcast);
  const library = archiveLibrary(input.podcasts);
  const copy = findArchivedCopy(input.episode, input.podcast, input.archivedEpisodes, library);
  // A restored copy names its own copy: a cached list that misses it does not stop renewal.
  return copy?.episodeKey ?? restoredCopyArchiveKey(input.episode);
}

/** Points a session-only episode at a fresh archive link; library episodes never change. */
export function withArchivePlaybackLink(
  episodes: Episode[],
  episodeId: string,
  mediaUrl: string
): Episode[] {
  return episodes.map((episode) =>
    episode.id === episodeId && isArchivePlaybackEpisode(episode)
      ? { ...episode, mediaUrl }
      : episode
  );
}

/**
 * A played state read late (storage failed when the stream opened): the open session episode
 * shows it too. The same list when there is nothing to change.
 */
export function withLatePlayedState(
  episodes: Episode[],
  episodeKey: string,
  playedAt: number | undefined
): Episode[] {
  const id = archivePlaybackEpisodeId(episodeKey);
  if (!episodes.some((e) => e.id === id && !e.isPlayed)) return episodes;
  return episodes.map((e) => (e.id === id ? { ...e, isPlayed: true, playedAt } : e));
}

/** The show title the player shows for a session-only archived episode. */
export function archivePlaybackShowTitle(
  episode: Pick<Episode, 'id' | 'podcastId'>,
  archivedEpisodes: readonly ArchivedEpisodeItem[]
): string | undefined {
  if (!isArchivePlaybackEpisode(episode)) return undefined;
  const item = archivedEpisodes.find(
    (it) => archivePlaybackEpisodeId(it.episodeKey) === episode.id
  );
  return item?.podcastTitle?.trim() || undefined;
}

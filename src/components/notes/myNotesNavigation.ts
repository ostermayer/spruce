import { router } from 'expo-router';
import { Episode, Podcast } from '../../models/types';
import { captureEpisodeKey } from '../../engine/notes/archiveIdentity';
import { noteKeyForEpisode } from '../../engine/notes/archivePlayback';
import { EpisodeNote, PersonalNote } from '../../engine/notes/notesModel';
import { resolveEpisodeArtwork, resolvePodcastArtwork } from '../../engine/utils/artwork';

/** Opens the My Notes editor for a stored Spruce or personal note. */
export function openMyNotesForNote(note: Pick<EpisodeNote, 'episodeKey' | 'podcastTitle' | 'episodeTitle' | 'feedUrl' | 'artworkUrl' | 'publishedAt' | 'episodeId' | 'podcastId'> | PersonalNote): void {
  router.push({
    pathname: '/note/[id]/edit',
    params: {
      id: note.episodeKey,
      podcastTitle: note.podcastTitle,
      episodeTitle: note.episodeTitle,
      feedUrl: note.feedUrl ?? '',
      artworkUrl: note.artworkUrl ?? '',
      publishedAt: String(note.publishedAt || 0),
      episodeId: note.episodeId ?? '',
      podcastId: note.podcastId ?? '',
    },
  });
}

/** Opens the My Notes editor directly from any library episode (free, needs no Spruce note). */
export function openMyNotesForEpisode(episode: Episode, podcast?: Podcast): void {
  const episodeKey =
    noteKeyForEpisode(episode, podcast) ||
    captureEpisodeKey({
      feedUrl: podcast?.feedUrl ?? '',
      episodeGuid: episode.guid || episode.id,
      mediaUrl: episode.mediaUrl,
    });
  router.push({
    pathname: '/note/[id]/edit',
    params: {
      id: episodeKey,
      podcastTitle: podcast?.title ?? 'Unknown show',
      episodeTitle: episode.title,
      feedUrl: podcast?.feedUrl ?? '',
      artworkUrl: resolveEpisodeArtwork(episode, podcast) ?? resolvePodcastArtwork(podcast) ?? '',
      publishedAt: String(episode.pubDate || episode.addedAt || 0),
      episodeId: episode.id,
      podcastId: podcast?.id ?? '',
    },
  });
}

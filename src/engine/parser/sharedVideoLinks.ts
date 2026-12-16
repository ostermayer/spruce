/**
 * A video several entries of one feed give as their own (an alternate-enclosure page or the
 * item's link), such as the show's playlist landing page, names no one episode. Watch Video
 * ranks those links above an episode's content links, so a shared one would open the same
 * video for every episode. The parse drops it from each entry that gives it, and each
 * episode's own declared video wins (1.0.4 round 6, Astra F4).
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { Episode } from '../../models/types';
import { extractSpotifyEpisodeId, extractYoutubeVideoId } from '../playback/videoSources';

/** The video a watch page names, as a key: two addresses of one video compare equal. */
function videoKeyOf(url: string | undefined): string | null {
  if (!url) return null;
  const youtubeId = extractYoutubeVideoId(url);
  if (youtubeId) return `yt:${youtubeId}`;
  const spotifyId = extractSpotifyEpisodeId(url);
  return spotifyId ? `sp:${spotifyId}` : null;
}

/** The videos an entry gives as its own: its alternate-enclosure pages and its item link. */
function ownVideoKeys(episode: Episode): Set<string> {
  const alternates = (episode.contentLinks ?? []).filter((link) => link.alternate);
  const keys = [...alternates.map((link) => link.href), episode.link].map(videoKeyOf);
  return new Set(keys.filter((key): key is string => key !== null));
}

function countEntriesPerVideo(episodes: readonly Episode[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const episode of episodes) {
    ownVideoKeys(episode).forEach((key) => counts.set(key, (counts.get(key) ?? 0) + 1));
  }
  return counts;
}

/** The parsed entries without the alternate pages and item links that name a shared video. */
export function withoutSharedVideoLinks(episodes: Episode[]): Episode[] {
  const counts = countEntriesPerVideo(episodes);
  const isShared = (url: string | undefined) => {
    const key = videoKeyOf(url);
    return key !== null && (counts.get(key) ?? 0) > 1;
  };
  return episodes.map((episode) => {
    const links = episode.contentLinks ?? [];
    const kept = links.filter((link) => !(link.alternate && isShared(link.href)));
    const sharedLink = isShared(episode.link);
    if (kept.length === links.length && !sharedLink) return episode;
    return {
      ...episode,
      contentLinks: kept.length > 0 ? kept : undefined,
      link: sharedLink ? undefined : episode.link,
    };
  });
}

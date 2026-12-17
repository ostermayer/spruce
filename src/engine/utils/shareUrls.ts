/**
 * Decides which links are safe to put in a share sheet.
 *
 * Private feeds carry subscriber tokens in their feed and enclosure URLs, and imported media
 * lives only on this device, so neither may leave the app. A public feed can still give one
 * episode a tokenized link, so every link is checked on its own. When no safe link exists
 * the caller shares only the title.
 */

import { classifyFeedPrivacy } from '../discovery/feedPrivacy';

export interface ShareSourcePodcast {
  feedUrl: string;
  isImportedMedia?: boolean;
  settings?: { username?: string; hasPassword?: boolean };
}

export interface ShareSourceEpisode {
  link?: string;
  mediaUrl: string;
}

const WEB_URL_PATTERN = /^https?:\/\//i;

function asWebUrl(url: string | undefined): string | null {
  const trimmed = url?.trim();
  return trimmed && WEB_URL_PATTERN.test(trimmed) ? trimmed : null;
}

/** A web URL with no login, access token or private path of its own, or null. */
function asShareableUrl(url: string | undefined): string | null {
  const web = asWebUrl(url);
  return web && classifyFeedPrivacy(web) === null ? web : null;
}

function isPublicSource(podcast: ShareSourcePodcast | undefined): podcast is ShareSourcePodcast {
  if (!podcast || podcast.isImportedMedia) return false;
  return classifyFeedPrivacy(podcast.feedUrl, podcast.settings) === null;
}

/** The show's public feed URL, or null when the feed is private or local. */
export function shareableFeedUrl(podcast: ShareSourcePodcast | undefined): string | null {
  // The fragment is the listener's own (a bookmark): it never goes into a share (review: Astra F7).
  return isPublicSource(podcast) ? asWebUrl(podcast.feedUrl.split('#')[0]) : null;
}

/** The episode web page (or public enclosure) URL, or null when sharing it would leak access. */
export function shareableEpisodeUrl(
  episode: ShareSourceEpisode,
  podcast: ShareSourcePodcast | undefined
): string | null {
  if (!isPublicSource(podcast)) return null;
  return asShareableUrl(episode.link) ?? asShareableUrl(episode.mediaUrl);
}

/** Puts the link on its own line after the text, or returns the text alone. */
export function appendShareUrl(text: string, url: string | null): string {
  return url ? `${text}\n${url}` : text;
}

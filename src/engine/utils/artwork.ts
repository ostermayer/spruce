/**
 * Pure episode artwork resolver.
 * Priority: Per-podcast Custom Artwork Override -> Episode Artwork -> Podcast Artwork.
 * (In the full-screen player, active chapter artwork takes precedence above this.)
 * Every picture comes back over https (`secureImageUrl`), so artwork saved before that rule
 * shows without a refresh.
 */

const PLAIN_HTTP = /^http:\/\//i;

/**
 * An image address over https. iOS App Transport Security refuses plain http, so a feed's
 * http artwork (Relay FM's `http://files.relay.fm/...`) never loaded, while the same address
 * over https does. Only for pictures: an enclosure or a link keeps the address the feed gives.
 * Relative, protocol-relative and non-web addresses stay as they are.
 */
export function secureImageUrl(url: string): string;
export function secureImageUrl(url: string | undefined): string | undefined;
export function secureImageUrl(url: string | undefined): string | undefined {
  const trimmed = url?.trim();
  return trimmed && PLAIN_HTTP.test(trimmed) ? `https://${trimmed.slice('http://'.length)}` : trimmed;
}

export function resolveEpisodeArtwork(
  episode: { artworkUrl?: string } | null | undefined,
  podcast: { artworkUrl?: string; settings?: { customArtworkUrl?: string } } | null | undefined
): string | undefined {
  const custom = podcast?.settings?.customArtworkUrl?.trim();
  if (custom) return secureImageUrl(custom);
  const epArt = episode?.artworkUrl?.trim();
  if (epArt) return secureImageUrl(epArt);
  return resolvePodcastArtwork(podcast);
}

export function resolvePodcastArtwork(
  podcast: { artworkUrl?: string; settings?: { customArtworkUrl?: string } } | null | undefined
): string | undefined {
  const custom = podcast?.settings?.customArtworkUrl?.trim();
  if (custom) return secureImageUrl(custom);
  const podArt = podcast?.artworkUrl?.trim();
  return podArt ? secureImageUrl(podArt) : undefined;
}

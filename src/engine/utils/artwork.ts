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

export const MAX_RELOADED_ARTWORK_URLS = 4_000;

/**
 * Epoch-scoped bounded FIFO tracker for artwork URLs that have already completed a
 * `cache: 'reload'` pass for the current `artworkCacheEpoch`.
 * Avoids wiping the entire map on overflow (which caused cache-busting refetch loops past 500 URLs).
 */
export class ArtworkReloadTracker {
  private epoch = 0;
  private reloadedUrls = new Set<string>();
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_RELOADED_ARTWORK_URLS) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  hasReloaded(url: string, epoch: number): boolean {
    if (epoch <= 0) return true;
    if (this.epoch !== epoch) return false;
    return this.reloadedUrls.has(url);
  }

  markReloaded(url: string, epoch: number): void {
    if (epoch <= 0 || epoch < this.epoch) return;
    if (epoch > this.epoch) {
      this.epoch = epoch;
      this.reloadedUrls.clear();
    }
    if (this.reloadedUrls.has(url)) {
      this.reloadedUrls.delete(url);
    } else if (this.reloadedUrls.size >= this.maxEntries) {
      const oldest = this.reloadedUrls.values().next().value;
      if (oldest !== undefined) this.reloadedUrls.delete(oldest);
    }
    this.reloadedUrls.add(url);
  }

  get size(): number {
    return this.reloadedUrls.size;
  }
}

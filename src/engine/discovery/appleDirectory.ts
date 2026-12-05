/**
 * Apple Podcasts directory helpers shared by directory search and the Top Podcasts chart.
 *
 * Lives apart from `directoryService.ts` so `topChart.ts` can use it without an import cycle.
 */

import { DirectoryPodcast } from '../../models/types';

/** One item from the iTunes Search or Lookup API. */
export interface ITunesSearchItem {
  collectionId?: number;
  trackId?: number;
  collectionName?: string;
  trackName?: string;
  artistName?: string;
  artworkUrl600?: string;
  artworkUrl100?: string;
  feedUrl?: string;
  genres?: string[];
  trackCount?: number;
  collectionExplicitness?: string;
  kind?: string;
}

/**
 * The title every directory mapper uses when its source names no show. The Top Podcasts
 * merge treats it as missing, so another source's real title can replace it.
 */
export const UNTITLED_PODCAST_TITLE = 'Untitled Podcast';

const DEFAULT_COUNTRY = 'us';
// Apple mzstatic CDN reliably serves 600x600bb; smaller thumbnails look blurry in the app.
const APPLE_MIN_ARTWORK_PX = 600;

/** Returns a lowercase two-letter storefront code, or `us` for anything else. */
export function normalizeCountryCode(country: string): string {
  return /^[a-z]{2}$/i.test(country) ? country.toLowerCase() : DEFAULT_COUNTRY;
}

/**
 * Upgrades Apple CDN 100x100/600x600 artwork thumbnails to crisp high-res artwork when safe.
 */
export function upgradeArtworkResolution(url: string | undefined): string {
  if (!url) return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  const normalized = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  // Only upgrade thumbnails smaller than 600px; never downgrade larger artwork.
  if (/mzstatic\.com/i.test(normalized)) {
    return normalized.replace(
      /\/(\d+)x(\d+)(?:bb)?\.(jpg|jpeg|png|webp)$/i,
      (full, wStr, hStr, ext) => {
        const w = parseInt(wStr, 10);
        const h = parseInt(hStr, 10);
        if (Math.max(w, h) < APPLE_MIN_ARTWORK_PX) {
          return `/${APPLE_MIN_ARTWORK_PX}x${APPLE_MIN_ARTWORK_PX}bb.${ext}`;
        }
        return full;
      }
    );
  }
  return normalized;
}

/** Maps an iTunes Search/Lookup item to a directory row; null when it has no http(s) feed. */
export function mapITunesSearchItem(item: ITunesSearchItem): DirectoryPodcast | null {
  const feedUrl = item.feedUrl;
  if (!feedUrl || !/^https?:\/\//i.test(feedUrl)) return null;
  const title = item.collectionName ?? item.trackName ?? UNTITLED_PODCAST_TITLE;
  const genres = (item.genres ?? []).filter((g) => g !== 'Podcasts');
  const hasVideo =
    /\bvideo\b/i.test(title) || /\bvideo\b/i.test(feedUrl) || genres.some((g) => /video/i.test(g));
  return {
    id: `it_${item.collectionId ?? item.trackId ?? feedUrl}`,
    title,
    author: item.artistName ?? '',
    artworkUrl: upgradeArtworkResolution(item.artworkUrl600 ?? item.artworkUrl100),
    feedUrl,
    genres,
    episodeCount: item.trackCount,
    explicit: item.collectionExplicitness === 'explicit',
    hasVideo,
    source: 'itunes',
  };
}

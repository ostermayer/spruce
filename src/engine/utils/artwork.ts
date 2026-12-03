/**
 * Pure episode artwork resolver.
 * Priority: Per-podcast Custom Artwork Override -> Episode Artwork -> Podcast Artwork.
 * (In the full-screen player, active chapter artwork takes precedence above this.)
 */

export function resolveEpisodeArtwork(
  episode: { artworkUrl?: string } | null | undefined,
  podcast: { artworkUrl?: string; settings?: { customArtworkUrl?: string } } | null | undefined
): string | undefined {
  const custom = podcast?.settings?.customArtworkUrl?.trim();
  if (custom) return custom;
  const epArt = episode?.artworkUrl?.trim();
  if (epArt) return epArt;
  const podArt = podcast?.artworkUrl?.trim();
  return podArt || undefined;
}

export function resolvePodcastArtwork(
  podcast: { artworkUrl?: string; settings?: { customArtworkUrl?: string } } | null | undefined
): string | undefined {
  const custom = podcast?.settings?.customArtworkUrl?.trim();
  if (custom) return custom;
  const podArt = podcast?.artworkUrl?.trim();
  return podArt || undefined;
}

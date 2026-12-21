/**
 * How a feed refresh merges an episode it parsed again over the stored one: the feed-owned
 * fields only. Listener state (position, played, starred, bookmarks) and downloads are the
 * store's (`refreshedDownloadFields`). Pure, so node:test covers it.
 */

import { Episode } from '../../models/types';

export type RefreshedFeedFields = Pick<
  Episode,
  | 'pubDate'
  | 'durationMs'
  | 'alternateMediaUrl'
  | 'alternateMediaType'
  | 'alternateMimeType'
  | 'artworkUrl'
  | 'chapters'
  | 'chaptersSource'
>;

type ChapterFields = Pick<Episode, 'chapters' | 'chaptersSource' | 'chaptersUrl'>;

/** A listed episode with no inline chapters withdraws only the feed's own list.
 * Older rows have no source tag. Their generated ids identify ID3 and JSON.
 * Keep a legacy JSON answer while the feed still names the same chapters URL.
 */
export function keepLegacyChapters(id?: string, savedUrl?: string, incomingUrl?: string): boolean {
  return typeof id === 'string' && (
    id.startsWith('id3:') || (id.startsWith('p20_') && !!savedUrl && savedUrl === incomingUrl)
  );
}

export function refreshedChapters(saved: ChapterFields, incoming: ChapterFields) {
  const keep = !incoming.chapters.length && (
    saved.chaptersSource || keepLegacyChapters(saved.chapters?.[0]?.id, saved.chaptersUrl, incoming.chaptersUrl)
  );
  return keep
    ? { chapters: saved.chapters, chaptersSource: saved.chaptersSource }
    : { chapters: incoming.chapters, chaptersSource: undefined };
}

/**
 * The parse is authoritative for the alternate media: a refresh without one clears it, as when
 * a publisher replaced its MP4 with a YouTube page (the parse makes that a content link), so an
 * old stream never outranks the feed's current video. A missing date or artwork
 * keeps the stored one, and a known duration stays unless the media source changed.
 */
export function refreshedFeedFields(existing: Episode, incoming: Episode): RefreshedFeedFields {
  const sourceChanged =
    existing.mediaUrl !== incoming.mediaUrl || existing.mediaType !== incoming.mediaType;
  return {
    pubDate: incoming.pubDate > 0 ? incoming.pubDate : existing.pubDate,
    durationMs: sourceChanged || existing.durationMs <= 0 ? incoming.durationMs : existing.durationMs,
    alternateMediaUrl: incoming.alternateMediaUrl,
    alternateMediaType: incoming.alternateMediaType,
    alternateMimeType: incoming.alternateMimeType,
    artworkUrl: incoming.artworkUrl || existing.artworkUrl,
    ...refreshedChapters(existing, incoming),
  };
}

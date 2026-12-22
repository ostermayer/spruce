/**
 * How a feed refresh merges an episode it parsed again over the stored one: the feed-owned
 * fields only. Listener state (position, played, starred, bookmarks) and downloads are the
 * store's (`refreshedDownloadFields`). Pure, so node:test covers it.
 */

import type { ChapterSource, Episode } from '../../models/types';
import { isSameMediaSource } from '../downloads/transferPolicy';
import { extractChaptersFromShowNotes } from './chapterTimes';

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

export function refreshedDuration(existing: Pick<Episode, 'mediaUrl' | 'mediaType' | 'durationMs'>, incoming: Episode) {
  return existing.durationMs > 0 && isSameMediaSource(existing, incoming) ? existing.durationMs : incoming.durationMs;
}

// A longer known recording can recover timestamps the feed duration filtered out.
// A shorter (possibly stale) duration must never remove a chapter the parser kept.
export function inlineChaptersForRefresh(ep: Episode, durationMs: number) {
  if (durationMs > ep.durationMs && ep.durationMs > 0 &&
    (!ep.chapters.length || ep.chapters[0].id.startsWith('note_')) && ep.description?.includes(':')) {
    return extractChaptersFromShowNotes(ep.description, durationMs);
  }
  return ep.chapters;
}

/** Only inline chapters can be withdrawn by an empty inline list. A rotated JSON URL
 * triggers another fetch while the previous answer remains available offline. */
export function retainedChapters(
  source: ChapterSource | undefined, firstId: string | undefined, savedUrl?: string, incomingUrl?: string
): { chaptersSource?: ChapterSource } | undefined {
  if (source?.kind === 'file') return { chaptersSource: source };
  const id = typeof firstId === 'string' ? firstId : '';
  if (source?.kind === 'json' || id.startsWith('p20_')) {
    const retry = incomingUrl && (source?.needsRefresh || savedUrl !== incomingUrl);
    return { chaptersSource: retry ? { kind: 'json', needsRefresh: true } : { kind: 'json' } };
  }
  if (id.startsWith('id3:')) return { chaptersSource: undefined };
}

export function refreshedChapters(saved: ChapterFields, incoming: ChapterFields) {
  const keep = !incoming.chapters.length && retainedChapters(
    saved.chaptersSource, saved.chapters?.[0]?.id, saved.chaptersUrl, incoming.chaptersUrl
  );
  return keep
    ? { chapters: saved.chapters, ...keep }
    : { chapters: incoming.chapters, chaptersSource: undefined };
}

/**
 * The parse is authoritative for the alternate media: a refresh without one clears it, as when
 * a publisher replaced its MP4 with a YouTube page (the parse makes that a content link), so an
 * old stream never outranks the feed's current video. A missing date or artwork
 * keeps the stored one, and a known duration stays unless the media source changed.
 */
export function refreshedFeedFields(existing: Episode, incoming: Episode, inlineOnly = false): RefreshedFeedFields {
  const durationMs = refreshedDuration(existing, incoming);
  const chapters = inlineChaptersForRefresh(incoming, durationMs);
  return {
    pubDate: incoming.pubDate > 0 ? incoming.pubDate : existing.pubDate,
    durationMs,
    alternateMediaUrl: incoming.alternateMediaUrl,
    alternateMediaType: incoming.alternateMediaType,
    alternateMimeType: incoming.alternateMimeType,
    artworkUrl: incoming.artworkUrl || existing.artworkUrl,
    ...(inlineOnly ? { chapters, chaptersSource: undefined }
      : refreshedChapters(existing, { chapters, chaptersUrl: incoming.chaptersUrl })),
  };
}

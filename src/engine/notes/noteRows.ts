/**
 * Notes as `episode_notes` rows: the row ↔ note mapping, the upsert and its keep-what-is-known
 * rules, and the reads. Pure over `NotesDatabase` (`notesSchema.ts`), so it runs in Node tests;
 * `notesStorage.ts` adds the Markdown files and the write queue.
 */

import {
  EpisodeNote,
  normalizeAdSegments,
  NoteAdSegment,
  NoteHighlight,
  NoteLink,
  NoteQuote,
  NoteStatus,
  NoteTranscriptSegment,
  PersonalNote,
} from './notesModel';
import { NotesBindValue, NotesDatabase } from './notesSchema';

export interface EpisodeNoteRow {
  id: string;
  episode_key: string;
  episode_id: string | null;
  podcast_id: string | null;
  podcast_title: string;
  episode_title: string;
  artwork_url: string | null;
  feed_url: string;
  episode_guid: string;
  media_url: string;
  transcript_url: string | null;
  published_at: number;
  listened_at: number;
  duration_sec: number;
  status: string;
  job_id: string | null;
  provider: string | null;
  eta_seconds: number | null;
  error_message: string | null;
  summary: string;
  highlights_json: string;
  books_and_tools_json: string;
  people_and_orgs_json: string;
  links_json: string;
  figures_and_quotes_json: string;
  tags_json: string;
  transcript_json: string;
  ad_segments_json?: string | null;
  notes_markdown: string;
  local_md_filename: string | null;
  cost_micros: number | null;
  cached_hit: number;
  is_private_feed?: number | null;
  private_source_hash?: string | null;
  created_at: number;
  updated_at: number;
  measured_duration_sec?: number | null;
  ad_timeline_updated_at?: number | null;
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const NOTE_STATUSES: readonly NoteStatus[] = ['ready', 'queued', 'processing', 'failed', 'pending_backfill'];

/** A stored status the app knows, else `pending_backfill`, which only offers the note again. */
function knownStatus(status: string): NoteStatus {
  return NOTE_STATUSES.find((known) => known === status) ?? 'pending_backfill';
}

/** The note's server content, parsed from its JSON columns; a column that fails to parse is empty. */
function noteContentFromRow(row: EpisodeNoteRow): Pick<
  EpisodeNote,
  'highlights' | 'booksAndTools' | 'peopleAndOrgs' | 'links' | 'figuresAndQuotes' | 'tags' | 'transcript' | 'adSegments'
> {
  return {
    highlights: safeJsonParse<NoteHighlight[]>(row.highlights_json, []),
    booksAndTools: safeJsonParse<string[]>(row.books_and_tools_json, []),
    peopleAndOrgs: safeJsonParse<string[]>(row.people_and_orgs_json, []),
    links: safeJsonParse<NoteLink[]>(row.links_json, []),
    figuresAndQuotes: safeJsonParse<NoteQuote[]>(row.figures_and_quotes_json, []),
    tags: safeJsonParse<string[]>(row.tags_json, []),
    transcript: safeJsonParse<NoteTranscriptSegment[]>(row.transcript_json, []),
    // Bounded by the server's cut when saved; the feed's length (`duration_sec`) may be shorter.
    adSegments: normalizeAdSegments(safeJsonParse<NoteAdSegment[]>(row.ad_segments_json, [])),
  };
}

/**
 * The server-measured length of the note's cut, while it still belongs to the row's ad times:
 * 1.0.2 (after a downgrade) rewrites the row and its `updated_at` without seeing the length.
 */
function measuredLengthFromRow(row: EpisodeNoteRow): Pick<EpisodeNote, 'measuredDurationSec'> {
  const length = row.measured_duration_sec;
  const ownLength = row.ad_timeline_updated_at === row.updated_at;
  return ownLength && typeof length === 'number' && Number.isFinite(length) && length > 0
    ? { measuredDurationSec: length }
    : {};
}

export function noteFromRow(row: EpisodeNoteRow): EpisodeNote {
  return {
    id: row.id,
    episodeKey: row.episode_key,
    episodeId: row.episode_id ?? undefined,
    podcastId: row.podcast_id ?? undefined,
    podcastTitle: row.podcast_title,
    episodeTitle: row.episode_title,
    artworkUrl: row.artwork_url ?? undefined,
    feedUrl: row.feed_url,
    episodeGuid: row.episode_guid,
    mediaUrl: row.media_url,
    transcriptUrl: row.transcript_url ?? undefined,
    publishedAt: row.published_at || 0,
    listenedAt: row.listened_at || 0,
    durationSec: row.duration_sec || 0,
    status: knownStatus(row.status),
    jobId: row.job_id ?? undefined,
    provider: row.provider ?? undefined,
    etaSeconds: row.eta_seconds ?? undefined,
    errorMessage: row.error_message ?? undefined,
    summary: row.summary || '',
    ...noteContentFromRow(row),
    ...measuredLengthFromRow(row),
    notesMarkdown: row.notes_markdown || '',
    localMdFilename: row.local_md_filename ?? undefined,
    costMicros: row.cost_micros ?? undefined,
    cachedHit: Boolean(row.cached_hit),
    isPrivateFeed: row.is_private_feed == null ? undefined : row.is_private_feed === 1,
    privateSourceHash: row.private_source_hash ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Inserts the note, or updates its row. What a capture may not know keeps the stored value:
 * IDs, artwork, transcript link, file name, cost and private record when the note has none,
 * dates and duration when 0. The private source a note was first sent with is never replaced
 * (ADR-032): a re-keyed note would miss its paid transcript.
 */
const UPSERT_NOTE_SQL = `INSERT INTO episode_notes (
  id, episode_key, episode_id, podcast_id, podcast_title, episode_title,
  artwork_url, feed_url, episode_guid, media_url, transcript_url,
  published_at, listened_at, duration_sec, status, job_id, provider,
  eta_seconds, error_message, summary, highlights_json, books_and_tools_json,
  people_and_orgs_json, links_json, figures_and_quotes_json, tags_json,
  transcript_json, ad_segments_json, notes_markdown, local_md_filename, cost_micros,
  cached_hit, is_private_feed, private_source_hash, created_at, updated_at,
  measured_duration_sec, ad_timeline_updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  episode_id = COALESCE(excluded.episode_id, episode_notes.episode_id),
  podcast_id = COALESCE(excluded.podcast_id, episode_notes.podcast_id),
  podcast_title = excluded.podcast_title,
  episode_title = excluded.episode_title,
  artwork_url = COALESCE(excluded.artwork_url, episode_notes.artwork_url),
  feed_url = excluded.feed_url,
  episode_guid = excluded.episode_guid,
  media_url = excluded.media_url,
  transcript_url = COALESCE(excluded.transcript_url, episode_notes.transcript_url),
  published_at = CASE WHEN excluded.published_at > 0 THEN excluded.published_at ELSE episode_notes.published_at END,
  listened_at = CASE WHEN excluded.listened_at > 0 THEN excluded.listened_at ELSE episode_notes.listened_at END,
  duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE episode_notes.duration_sec END,
  status = excluded.status,
  job_id = excluded.job_id,
  provider = excluded.provider,
  eta_seconds = excluded.eta_seconds,
  error_message = excluded.error_message,
  summary = excluded.summary,
  highlights_json = excluded.highlights_json,
  books_and_tools_json = excluded.books_and_tools_json,
  people_and_orgs_json = excluded.people_and_orgs_json,
  links_json = excluded.links_json,
  figures_and_quotes_json = excluded.figures_and_quotes_json,
  tags_json = excluded.tags_json,
  transcript_json = excluded.transcript_json,
  ad_segments_json = excluded.ad_segments_json,
  notes_markdown = excluded.notes_markdown,
  local_md_filename = COALESCE(excluded.local_md_filename, episode_notes.local_md_filename),
  cost_micros = COALESCE(excluded.cost_micros, episode_notes.cost_micros),
  cached_hit = excluded.cached_hit,
  is_private_feed = COALESCE(excluded.is_private_feed, episode_notes.is_private_feed),
  private_source_hash = COALESCE(episode_notes.private_source_hash, excluded.private_source_hash),
  updated_at = excluded.updated_at,
  measured_duration_sec = excluded.measured_duration_sec,
  ad_timeline_updated_at = excluded.ad_timeline_updated_at`;

/** The note's server content as its JSON columns, in `UPSERT_NOTE_SQL` order. */
function noteContentParams(note: EpisodeNote): string[] {
  return [
    JSON.stringify(note.highlights ?? []),
    JSON.stringify(note.booksAndTools ?? []),
    JSON.stringify(note.peopleAndOrgs ?? []),
    JSON.stringify(note.links ?? []),
    JSON.stringify(note.figuresAndQuotes ?? []),
    JSON.stringify(note.tags ?? []),
    JSON.stringify(note.transcript ?? []),
    JSON.stringify(note.adSegments ?? []),
  ];
}

/** Every column of the note's row, in `UPSERT_NOTE_SQL` order. */
function noteRowParams(note: EpisodeNote): NotesBindValue[] {
  return [
    note.id, note.episodeKey, note.episodeId ?? null, note.podcastId ?? null,
    note.podcastTitle, note.episodeTitle, note.artworkUrl ?? null, note.feedUrl,
    note.episodeGuid, note.mediaUrl, note.transcriptUrl ?? null,
    note.publishedAt || 0, note.listenedAt || 0, note.durationSec || 0,
    note.status, note.jobId ?? null, note.provider ?? null, note.etaSeconds ?? null,
    note.errorMessage ?? null, note.summary || '',
    ...noteContentParams(note),
    note.notesMarkdown || '', note.localMdFilename ?? null, note.costMicros ?? null,
    note.cachedHit ? 1 : 0,
    note.isPrivateFeed === undefined ? null : Number(note.isPrivateFeed),
    note.privateSourceHash ?? null,
    note.createdAt, note.updatedAt,
    ...measuredLengthParams(note),
  ];
}

/** The measured length, stamped with the row's `updated_at` it belongs to (`measuredLengthFromRow`). */
function measuredLengthParams(note: EpisodeNote): [number | null, number | null] {
  const length = note.measuredDurationSec;
  return typeof length === 'number' && Number.isFinite(length) && length > 0
    ? [length, note.updatedAt]
    : [null, null];
}

export async function upsertNoteRow(db: NotesDatabase, note: EpisodeNote): Promise<void> {
  await db.runAsync(UPSERT_NOTE_SQL, noteRowParams(note));
}

/** Every note, most recently listened first. */
export async function selectAllNotes(db: NotesDatabase): Promise<EpisodeNote[]> {
  const rows = await db.getAllAsync<EpisodeNoteRow>(
    'SELECT * FROM episode_notes ORDER BY listened_at DESC, published_at DESC, created_at DESC',
    []
  );
  return rows.map(noteFromRow);
}

/** The note with this row ID, episode key or library episode ID. */
export async function selectNote(db: NotesDatabase, idOrKey: string): Promise<EpisodeNote | null> {
  const row = await db.getFirstAsync<EpisodeNoteRow>(
    'SELECT * FROM episode_notes WHERE id = ? OR episode_key = ? OR episode_id = ? LIMIT 1',
    [idOrKey, idOrKey, idOrKey]
  );
  return row ? noteFromRow(row) : null;
}

export interface PersonalNoteRow {
  episode_key: string;
  markdown: string;
  podcast_title: string;
  episode_title: string;
  feed_url: string | null;
  artwork_url: string | null;
  published_at: number;
  episode_id: string | null;
  podcast_id: string | null;
  is_private_feed?: number | null;
  created_at: number;
  updated_at: number;
}

export function personalNoteFromRow(row: PersonalNoteRow): PersonalNote {
  return {
    episodeKey: row.episode_key,
    markdown: row.markdown,
    podcastTitle: row.podcast_title,
    episodeTitle: row.episode_title,
    feedUrl: row.feed_url ?? undefined,
    artworkUrl: row.artwork_url ?? undefined,
    publishedAt: row.published_at || 0,
    episodeId: row.episode_id ?? undefined,
    podcastId: row.podcast_id ?? undefined,
    isPrivateFeed: row.is_private_feed === 1 ? true : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const UPSERT_PERSONAL_NOTE_SQL = `INSERT INTO personal_notes (
  episode_key, markdown, podcast_title, episode_title, feed_url, artwork_url,
  published_at, episode_id, podcast_id, is_private_feed, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(episode_key) DO UPDATE SET
  markdown = excluded.markdown,
  podcast_title = CASE
    WHEN excluded.podcast_title != '' AND excluded.podcast_title != 'Unknown show' THEN excluded.podcast_title
    ELSE personal_notes.podcast_title
  END,
  episode_title = CASE
    WHEN excluded.episode_title != '' AND excluded.episode_title != 'Untitled Episode' THEN excluded.episode_title
    ELSE personal_notes.episode_title
  END,
  feed_url = COALESCE(excluded.feed_url, personal_notes.feed_url),
  artwork_url = COALESCE(excluded.artwork_url, personal_notes.artwork_url),
  published_at = CASE WHEN excluded.published_at > 0 THEN excluded.published_at ELSE personal_notes.published_at END,
  episode_id = COALESCE(excluded.episode_id, personal_notes.episode_id),
  podcast_id = COALESCE(excluded.podcast_id, personal_notes.podcast_id),
  is_private_feed = CASE WHEN personal_notes.is_private_feed = 1 OR excluded.is_private_feed = 1 THEN 1 ELSE 0 END,
  updated_at = MAX(excluded.updated_at, personal_notes.updated_at)`;

export async function selectAllPersonalNotes(db: NotesDatabase): Promise<PersonalNote[]> {
  const rows = await db.getAllAsync<PersonalNoteRow>(
    'SELECT * FROM personal_notes ORDER BY updated_at DESC',
    []
  );
  return rows.map(personalNoteFromRow);
}

export async function selectPersonalNote(
  db: NotesDatabase,
  episodeKey: string
): Promise<PersonalNote | null> {
  const row = await db.getFirstAsync<PersonalNoteRow>(
    'SELECT * FROM personal_notes WHERE episode_key = ? LIMIT 1',
    [episodeKey]
  );
  return row ? personalNoteFromRow(row) : null;
}

export async function upsertPersonalNoteRow(db: NotesDatabase, note: PersonalNote): Promise<void> {
  const res = await db.runAsync(UPSERT_PERSONAL_NOTE_SQL, [
    note.episodeKey,
    note.markdown,
    note.podcastTitle || '',
    note.episodeTitle || '',
    note.feedUrl ?? null,
    note.artworkUrl ?? null,
    note.publishedAt || 0,
    note.episodeId ?? null,
    note.podcastId ?? null,
    note.isPrivateFeed ? 1 : 0,
    note.createdAt,
    note.updatedAt,
  ]);
  if ((res.changes ?? 0) === 0) {
    throw new Error('Failed to persist personal note.');
  }
}

export async function deletePersonalNoteRow(db: NotesDatabase, episodeKey: string): Promise<void> {
  await db.runAsync('DELETE FROM personal_notes WHERE episode_key = ?', [episodeKey]);
}

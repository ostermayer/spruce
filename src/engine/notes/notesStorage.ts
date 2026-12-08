/**
 * Pine Notes — On-Device Permanent Persistence Layer.
 *
 * Uses Expo SDK 58 APIs:
 *  - `expo-sqlite` (`pine_notes.db` — isolated from `pine_podcasts.db` so playback ticks never block notes)
 *  - `expo-file-system` (`Directory`, `File`, `Paths`) storing real Obsidian-ready `.md` files in
 *    `Documents/pine_notes/` (permanently owned by the user & eligible for iOS iCloud / Android Google Backup!)
 *  - `expo-secure-store` + Documents JSON fallback for the anonymous `pine_...` credit key so custom
 *    Android FOSS ROMs without Keystore support never lose remaining top-up credits.
 *
 * Ownership Guarantee:
 *  - Running out of credits ($0.00) NEVER deletes or locks any stored note, transcript, or `.md` file.
 */

import * as SQLite from 'expo-sqlite';
import * as SecureStore from 'expo-secure-store';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import {
  AUDIO_FP_FULL_THRESHOLD,
  ArchivedEpisodeItem,
  ArchivePreferences,
  AUDIO_FP_SLICE_BYTES,
  BookmarkLike,
  buildObsidianFilename,
  canonicalizeUrlWithoutQuery,
  computeAudioFingerprintHash,
  DEFAULT_ARCHIVE_PREFERENCES,
  DEFAULT_NOTES_PREFERENCES,
  DEFAULT_NOTES_PRICING,
  EMPTY_NOTES_WALLET,
  EpisodeNote,
  isPrivateNoteSource,
  isValidAudioHash,
  isValidEpisodeKey,
  microsToUsd,
  normalizeAdSegments,
  normalizeArchivedEpisodeItem,
  normalizeArchivePreferences,
  normalizeCreditKey,
  normalizeExcludedFeedUrls,
  NOTES_CREDIT_KEY_STORAGE_KEY,
  NOTES_PREFS_KEY,
  NOTES_WALLET_META_KEY,
  NoteAdSegment,
  NoteHighlight,
  NoteLink,
  NoteQuote,
  NotesPreferences,
  NotesPricingInfo,
  NoteStatus,
  NotesWalletState,
  NoteTranscriptSegment,
  resolveUniqueObsidianFilename,
} from './notesModel';
import { resolveExportMarkdown } from './noteSharing';
import { mergePendingTopup } from './pendingTopups';

const NOTES_DB_NAME = 'pine_notes.db';
const NOTES_SCHEMA_VERSION = 5;
export const PINE_NOTES_DIR_NAME = 'pine_notes';
const CREDIT_KEY_FALLBACK_FILENAME = `${NOTES_CREDIT_KEY_STORAGE_KEY}.json`;
const NOTES_PENDING_TOPUPS_KEY = 'pine_notes_pending_topups_v1';
const NOTES_ARCHIVE_PREFS_KEY = 'pine_notes_archive_prefs_v1';
const NOTES_ARCHIVE_CACHE_KEY = 'pine_notes_archive_cache_v1';

export interface PendingTopupRecord {
  invoiceId: string;
  creditKey?: string;
  amountUsd: number;
  amountSats: number;
  bolt11: string;
  checkoutLink: string | null;
  expiresAtMs: number;
  createdAt: number;
}

let dbInstance: SQLite.SQLiteDatabase | null = null;
let initPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let writeChain: Promise<unknown> = Promise.resolve();

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeChain.then(fn, fn);
  writeChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function getNotesDb(): Promise<SQLite.SQLiteDatabase> {
  if (dbInstance) return dbInstance;
  if (!initPromise) {
    initPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(NOTES_DB_NAME);
      await db.execAsync('PRAGMA journal_mode = WAL;');
      const verRow = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
      const version = verRow?.user_version ?? 0;

      if (version < 1) {
        await db.execAsync(`
          CREATE TABLE IF NOT EXISTS episode_notes (
            id TEXT PRIMARY KEY NOT NULL,
            episode_key TEXT NOT NULL UNIQUE,
            episode_id TEXT,
            podcast_id TEXT,
            podcast_title TEXT NOT NULL,
            episode_title TEXT NOT NULL,
            artwork_url TEXT,
            feed_url TEXT NOT NULL,
            episode_guid TEXT NOT NULL,
            media_url TEXT NOT NULL,
            transcript_url TEXT,
            published_at INTEGER NOT NULL DEFAULT 0,
            listened_at INTEGER NOT NULL DEFAULT 0,
            duration_sec INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'pending_backfill',
            job_id TEXT,
            provider TEXT,
            eta_seconds INTEGER,
            error_message TEXT,
            summary TEXT NOT NULL DEFAULT '',
            highlights_json TEXT NOT NULL DEFAULT '[]',
            books_and_tools_json TEXT NOT NULL DEFAULT '[]',
            people_and_orgs_json TEXT NOT NULL DEFAULT '[]',
            links_json TEXT NOT NULL DEFAULT '[]',
            figures_and_quotes_json TEXT NOT NULL DEFAULT '[]',
            tags_json TEXT NOT NULL DEFAULT '[]',
            transcript_json TEXT NOT NULL DEFAULT '[]',
            ad_segments_json TEXT NOT NULL DEFAULT '[]',
            notes_markdown TEXT NOT NULL DEFAULT '',
            local_md_filename TEXT,
            cost_micros INTEGER,
            cached_hit INTEGER NOT NULL DEFAULT 0,
            is_private_feed INTEGER,
            private_source_hash TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_episode_notes_status
            ON episode_notes(status, listened_at DESC);

          CREATE INDEX IF NOT EXISTS idx_episode_notes_listened
            ON episode_notes(listened_at DESC, published_at DESC);

          CREATE TABLE IF NOT EXISTS notes_kv (
            key TEXT PRIMARY KEY NOT NULL,
            value TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS ad_timestamps_cache (
            cache_key TEXT PRIMARY KEY NOT NULL,
            key_type TEXT NOT NULL,
            ad_segments_json TEXT NOT NULL DEFAULT '[]',
            updated_at INTEGER NOT NULL
          );

          PRAGMA user_version = ${NOTES_SCHEMA_VERSION};
        `);
      } else {
        if (version < 2) {
          const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(episode_notes)');
          const hasAdSegmentsCol = cols.some((c) => c.name === 'ad_segments_json');
          if (!hasAdSegmentsCol) {
            await db.execAsync(
              "ALTER TABLE episode_notes ADD COLUMN ad_segments_json TEXT NOT NULL DEFAULT '[]';"
            );
          }
        }
        if (version < 3) {
          await db.execAsync(`
            CREATE TABLE IF NOT EXISTS ad_timestamps_cache (
              cache_key TEXT PRIMARY KEY NOT NULL,
              key_type TEXT NOT NULL,
              ad_segments_json TEXT NOT NULL DEFAULT '[]',
              updated_at INTEGER NOT NULL
            );
          `);
        }
        if (version < 4) {
          // NULL: a note made before its feed's privacy was recorded.
          const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(episode_notes)');
          if (!cols.some((c) => c.name === 'is_private_feed')) {
            await db.execAsync('ALTER TABLE episode_notes ADD COLUMN is_private_feed INTEGER;');
          }
        }
        if (version < 5) {
          // NULL: a public note, or one made before its private source was recorded.
          const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(episode_notes)');
          if (!cols.some((c) => c.name === 'private_source_hash')) {
            await db.execAsync('ALTER TABLE episode_notes ADD COLUMN private_source_hash TEXT;');
          }
        }
        if (version < NOTES_SCHEMA_VERSION) {
          await db.execAsync(`PRAGMA user_version = ${NOTES_SCHEMA_VERSION};`);
        }
      }

      dbInstance = db;
      return db;
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

interface EpisodeNoteRow {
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
}

function mapNoteRow(row: EpisodeNoteRow): EpisodeNote {
  const validStatus: NoteStatus =
    row.status === 'ready' ||
    row.status === 'queued' ||
    row.status === 'processing' ||
    row.status === 'failed' ||
    row.status === 'pending_backfill'
      ? row.status
      : 'pending_backfill';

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
    status: validStatus,
    jobId: row.job_id ?? undefined,
    provider: row.provider ?? undefined,
    etaSeconds: row.eta_seconds ?? undefined,
    errorMessage: row.error_message ?? undefined,
    summary: row.summary || '',
    highlights: safeJsonParse<NoteHighlight[]>(row.highlights_json, []),
    booksAndTools: safeJsonParse<string[]>(row.books_and_tools_json, []),
    peopleAndOrgs: safeJsonParse<string[]>(row.people_and_orgs_json, []),
    links: safeJsonParse<NoteLink[]>(row.links_json, []),
    figuresAndQuotes: safeJsonParse<NoteQuote[]>(row.figures_and_quotes_json, []),
    tags: safeJsonParse<string[]>(row.tags_json, []),
    transcript: safeJsonParse<NoteTranscriptSegment[]>(row.transcript_json, []),
    adSegments: normalizeAdSegments(
      safeJsonParse<NoteAdSegment[]>(row.ad_segments_json, []),
      row.duration_sec || undefined
    ),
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

// ---------------------------------------------------------------------------
// Documents/pine_notes/ Obsidian Markdown File Storage
// ---------------------------------------------------------------------------

export function getPineNotesDirectory(): Directory {
  const dir = new Directory(Paths.document, PINE_NOTES_DIR_NAME);
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
}

/**
 * Resolves a collision-free filename inside `Documents/pine_notes/` for a note and
 * atomically writes its complete Obsidian-ready Markdown (`.md`) file.
 */
export async function writeNoteMarkdownFile(
  note: EpisodeNote,
  bookmarks?: BookmarkLike[]
): Promise<{ uri: string; filename: string; markdown: string }> {
  const dir = getPineNotesDirectory();
  const baseFilename = note.localMdFilename || buildObsidianFilename(note);
  const markdown = resolveExportMarkdown(note, bookmarks);

  let filename = baseFilename;
  let targetFile = new File(dir, filename);

  // Always verify episode_key ownership on existing files so two episodes sharing a
  // sanitized title/date can NEVER overwrite each other's Obsidian `.md` file!
  if (targetFile.exists) {
    try {
      const existingContent = await targetFile.text();
      const uniqueName = resolveUniqueObsidianFilename(
        baseFilename,
        note.episodeKey,
        existingContent
      );
      if (uniqueName !== filename) {
        filename = uniqueName;
        targetFile = new File(dir, filename);
      }
    } catch {
      // Proceed with overwrite if unreadable
    }
  }

  const tmpFile = new File(dir, `.${note.episodeKey.slice(0, 12)}.tmp`);
  try {
    if (tmpFile.exists) tmpFile.delete();
  } catch {
    // ignore
  }
  tmpFile.create({ overwrite: true });
  await tmpFile.write(markdown);
  try {
    if (targetFile.exists) targetFile.delete();
  } catch {
    // ignore
  }
  await tmpFile.move(targetFile);

  return { uri: targetFile.uri, filename, markdown };
}

export async function ensureNoteMarkdownFile(
  note: EpisodeNote,
  bookmarks?: BookmarkLike[]
): Promise<{ uri: string; filename: string; markdown: string }> {
  if (bookmarks && bookmarks.length > 0) {
    return writeNoteMarkdownFile(note, bookmarks);
  }
  const dir = getPineNotesDirectory();
  // Private notes are rewritten so files saved by older versions lose their private URLs.
  if (note.localMdFilename && !isPrivateNoteSource(note)) {
    const existing = new File(dir, note.localMdFilename);
    if (existing.exists) {
      const markdown = note.notesMarkdown?.trim()
        ? note.notesMarkdown
        : await existing.text();
      return { uri: existing.uri, filename: note.localMdFilename, markdown };
    }
  }
  return writeNoteMarkdownFile(note);
}

export function deleteNoteMarkdownFile(filename: string | undefined): void {
  if (!filename) return;
  try {
    const dir = getPineNotesDirectory();
    const file = new File(dir, filename);
    if (file.exists) {
      file.delete();
    }
  } catch {
    // Non-fatal cleanup error
  }
}

export async function syncAllReadyNotesToMarkdownFiles(
  notes: EpisodeNote[],
  bookmarksByEpisodeKey?: Record<string, BookmarkLike[]>
): Promise<{ count: number; directoryUri: string }> {
  const dir = getPineNotesDirectory();
  let count = 0;
  for (const note of notes) {
    if (note.status !== 'ready') continue;
    try {
      await writeNoteMarkdownFile(note, bookmarksByEpisodeKey?.[note.episodeKey]);
      count++;
    } catch {
      // Continue syncing remaining notes
    }
  }
  return { count, directoryUri: dir.uri };
}

// ---------------------------------------------------------------------------
// Fast O(1) Local Audio Fingerprint Reader (Expo SDK 58 FileHandle)
// ---------------------------------------------------------------------------

/**
 * Computes the fast O(1) audio fingerprint hash from a downloaded local podcast file
 * using Expo SDK 58 random-access `FileHandle` (reads at most 192 KiB total, NEVER
 * loads a full MP3 into memory!). Byte-for-byte identical to `notes-server/cacheStore.mjs`.
 * Gracefully returns `undefined` if the file does not exist or `File.open()` is unavailable.
 */
export async function computeLocalFileAudioHash(
  localFilePath: string | null | undefined
): Promise<string | undefined> {
  const raw = localFilePath?.trim();
  if (!raw) return undefined;

  const uri =
    raw.startsWith('file://') || raw.startsWith('content://')
      ? raw
      : raw.startsWith('/')
        ? `file://${raw}`
        : raw;

  try {
    const file = new File(uri);
    if (!file.exists) return undefined;
    if (typeof file.open !== 'function') return undefined;

    const handle = file.open(FileMode.ReadOnly);
    try {
      const size =
        typeof handle.size === 'number' && Number.isFinite(handle.size)
          ? handle.size
          : typeof file.size === 'number' && Number.isFinite(file.size)
            ? file.size
            : 0;
      if (size <= 0) return undefined;

      if (size <= AUDIO_FP_FULL_THRESHOLD) {
        handle.offset = 0;
        const full = await handle.readBytes(size);
        return computeAudioFingerprintHash(size, full);
      }

      const midOffset = Math.floor((size - AUDIO_FP_SLICE_BYTES) / 2);
      const tailOffset = Math.max(0, size - AUDIO_FP_SLICE_BYTES);

      handle.offset = 0;
      const head = await handle.readBytes(AUDIO_FP_SLICE_BYTES);

      handle.offset = midOffset;
      const mid = await handle.readBytes(AUDIO_FP_SLICE_BYTES);

      handle.offset = tailOffset;
      const tail = await handle.readBytes(AUDIO_FP_SLICE_BYTES);

      return computeAudioFingerprintHash(size, head, mid, tail);
    } finally {
      try {
        handle.close();
      } catch {
        // ignore close failure
      }
    }
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Anonymous Credit Key Resilient Persistence
// ---------------------------------------------------------------------------

function getFallbackCreditKeyFile(): File | null {
  try {
    return new File(Paths.document, CREDIT_KEY_FALLBACK_FILENAME);
  } catch {
    return null;
  }
}

export async function loadPersistedCreditKey(): Promise<string | null> {
  try {
    const fromSecure = await SecureStore.getItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY);
    const valid = normalizeCreditKey(fromSecure);
    if (valid) return valid;
  } catch {
    // Fall through to Documents fallback
  }

  try {
    const file = getFallbackCreditKeyFile();
    if (file && file.exists) {
      const raw = await file.text();
      const parsed = safeJsonParse<{ creditKey?: string }>(raw, {});
      const valid = normalizeCreditKey(parsed.creditKey ?? raw);
      if (valid) return valid;
    }
  } catch {
    // Ignore fallback read failure
  }
  return null;
}

export async function savePersistedCreditKey(creditKey: string): Promise<void> {
  const valid = normalizeCreditKey(creditKey);
  if (!valid) {
    throw new Error('Cannot save an invalid recovery key.');
  }

  let savedSecure = false;
  try {
    await SecureStore.setItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY, valid, {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
    });
    savedSecure = true;
  } catch {
    // Fall through to Documents file backup
  }

  try {
    const file = getFallbackCreditKeyFile();
    if (file) {
      file.create({ overwrite: true });
      await file.write(JSON.stringify({ creditKey: valid }));
      return;
    }
  } catch (err) {
    if (!savedSecure) {
      throw err;
    }
  }
}

export async function clearPersistedCreditKey(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY);
  } catch {
    // ignore
  }
  try {
    const file = getFallbackCreditKeyFile();
    if (file && file.exists) {
      file.delete();
    }
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// SQLite CRUD for EpisodeNotes, Wallet Metadata & Preferences
// ---------------------------------------------------------------------------

export const NotesStorage = {
  async loadAllNotes(): Promise<EpisodeNote[]> {
    const db = await getNotesDb();
    const rows = await db.getAllAsync<EpisodeNoteRow>(
      'SELECT * FROM episode_notes ORDER BY listened_at DESC, published_at DESC, created_at DESC'
    );
    return rows.map(mapNoteRow);
  },

  async getNoteById(idOrKey: string): Promise<EpisodeNote | null> {
    const db = await getNotesDb();
    const row = await db.getFirstAsync<EpisodeNoteRow>(
      'SELECT * FROM episode_notes WHERE id = ? OR episode_key = ? OR episode_id = ? LIMIT 1',
      [idOrKey, idOrKey, idOrKey]
    );
    return row ? mapNoteRow(row) : null;
  },

  async upsertNote(note: EpisodeNote): Promise<EpisodeNote> {
    let noteToPersist = note;

    // Permanently save Obsidian-ready `.md` file whenever a note is ready
    if (note.status === 'ready') {
      try {
        const written = await writeNoteMarkdownFile(note);
        noteToPersist = {
          ...note,
          localMdFilename: written.filename,
          notesMarkdown: written.markdown,
        };
      } catch {
        // Still persist in SQLite even if file write encounters transient error
      }
    }

    await runSerialized(async () => {
      const db = await getNotesDb();
      await db.runAsync(
        `INSERT INTO episode_notes (
          id, episode_key, episode_id, podcast_id, podcast_title, episode_title,
          artwork_url, feed_url, episode_guid, media_url, transcript_url,
          published_at, listened_at, duration_sec, status, job_id, provider,
          eta_seconds, error_message, summary, highlights_json, books_and_tools_json,
          people_and_orgs_json, links_json, figures_and_quotes_json, tags_json,
          transcript_json, ad_segments_json, notes_markdown, local_md_filename, cost_micros,
          cached_hit, is_private_feed, private_source_hash, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          updated_at = excluded.updated_at`,
        [
          noteToPersist.id,
          noteToPersist.episodeKey,
          noteToPersist.episodeId ?? null,
          noteToPersist.podcastId ?? null,
          noteToPersist.podcastTitle,
          noteToPersist.episodeTitle,
          noteToPersist.artworkUrl ?? null,
          noteToPersist.feedUrl,
          noteToPersist.episodeGuid,
          noteToPersist.mediaUrl,
          noteToPersist.transcriptUrl ?? null,
          noteToPersist.publishedAt || 0,
          noteToPersist.listenedAt || 0,
          noteToPersist.durationSec || 0,
          noteToPersist.status,
          noteToPersist.jobId ?? null,
          noteToPersist.provider ?? null,
          noteToPersist.etaSeconds ?? null,
          noteToPersist.errorMessage ?? null,
          noteToPersist.summary || '',
          JSON.stringify(noteToPersist.highlights ?? []),
          JSON.stringify(noteToPersist.booksAndTools ?? []),
          JSON.stringify(noteToPersist.peopleAndOrgs ?? []),
          JSON.stringify(noteToPersist.links ?? []),
          JSON.stringify(noteToPersist.figuresAndQuotes ?? []),
          JSON.stringify(noteToPersist.tags ?? []),
          JSON.stringify(noteToPersist.transcript ?? []),
          JSON.stringify(noteToPersist.adSegments ?? []),
          noteToPersist.notesMarkdown || '',
          noteToPersist.localMdFilename ?? null,
          noteToPersist.costMicros ?? null,
          noteToPersist.cachedHit ? 1 : 0,
          noteToPersist.isPrivateFeed === undefined ? null : Number(noteToPersist.isPrivateFeed),
          noteToPersist.privateSourceHash ?? null,
          noteToPersist.createdAt,
          noteToPersist.updatedAt,
        ]
      );
    });

    return noteToPersist;
  },

  async deleteNote(idOrKey: string): Promise<void> {
    const existing = await this.getNoteById(idOrKey);
    if (existing?.localMdFilename) {
      deleteNoteMarkdownFile(existing.localMdFilename);
    }
    await runSerialized(async () => {
      const db = await getNotesDb();
      await db.runAsync('DELETE FROM episode_notes WHERE id = ? OR episode_key = ?', [
        idOrKey,
        idOrKey,
      ]);
    });
  },

  async clearPendingBackfillNotes(): Promise<number> {
    return runSerialized(async () => {
      const db = await getNotesDb();
      const res = await db.runAsync(
        "DELETE FROM episode_notes WHERE status = 'pending_backfill'"
      );
      return res.changes ?? 0;
    });
  },

  async clearPendingBackfillNotesForFeed(feedUrl: string): Promise<number> {
    const target = canonicalizeUrlWithoutQuery(feedUrl, true);
    if (!target) return 0;
    return runSerialized(async () => {
      const db = await getNotesDb();
      const rows = await db.getAllAsync<{ id: string; feed_url: string }>(
        "SELECT id, feed_url FROM episode_notes WHERE status = 'pending_backfill'"
      );
      const matchingIds = rows
        .filter((row) => canonicalizeUrlWithoutQuery(row.feed_url, true) === target)
        .map((row) => row.id);
      if (matchingIds.length === 0) return 0;

      let deleted = 0;
      for (const id of matchingIds) {
        const res = await db.runAsync(
          "DELETE FROM episode_notes WHERE id = ? AND status = 'pending_backfill'",
          [id]
        );
        deleted += res.changes ?? 0;
      }
      return deleted;
    });
  },

  async loadWalletState(): Promise<NotesWalletState> {
    const creditKey = await loadPersistedCreditKey();
    const db = await getNotesDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM notes_kv WHERE key = ?',
      [NOTES_WALLET_META_KEY]
    );
    const meta = safeJsonParse<{
      balanceMicros?: number;
      balanceUsd?: number;
      pricing?: Partial<NotesPricingInfo>;
      lastSyncedAt?: number | null;
    }>(row?.value, {});

    if (!creditKey) {
      return {
        ...EMPTY_NOTES_WALLET,
        pricing: {
          ...DEFAULT_NOTES_PRICING,
          ...(meta.pricing ?? {}),
        },
      };
    }

    const balanceMicros =
      typeof meta.balanceMicros === 'number' && Number.isFinite(meta.balanceMicros)
        ? Math.max(0, Math.round(meta.balanceMicros))
        : 0;
    return {
      creditKey,
      balanceMicros,
      balanceUsd:
        typeof meta.balanceUsd === 'number' && Number.isFinite(meta.balanceUsd)
          ? Math.max(0, meta.balanceUsd)
          : microsToUsd(balanceMicros),
      pricing: {
        ...DEFAULT_NOTES_PRICING,
        ...(meta.pricing ?? {}),
      },
      lastSyncedAt: meta.lastSyncedAt ?? null,
    };
  },

  async saveWalletState(wallet: NotesWalletState): Promise<void> {
    if (wallet.creditKey) {
      await savePersistedCreditKey(wallet.creditKey);
    } else {
      await clearPersistedCreditKey();
    }

    const meta = {
      balanceMicros: Math.max(0, Math.round(wallet.balanceMicros)),
      balanceUsd: Math.max(0, wallet.balanceUsd),
      pricing: wallet.pricing,
      lastSyncedAt: wallet.lastSyncedAt,
    };

    await runSerialized(async () => {
      const db = await getNotesDb();
      await db.runAsync(
        'INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [NOTES_WALLET_META_KEY, JSON.stringify(meta)]
      );
    });
  },

  /** The preferences as stored, or null on an install that never saved any. */
  async loadStoredPreferences(): Promise<Partial<NotesPreferences> | null> {
    const db = await getNotesDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM notes_kv WHERE key = ?',
      [NOTES_PREFS_KEY]
    );
    return row ? safeJsonParse<Partial<NotesPreferences>>(row.value, {}) : null;
  },

  async savePreferences(prefs: NotesPreferences): Promise<void> {
    const normalized: NotesPreferences = {
      ...DEFAULT_NOTES_PREFERENCES,
      ...prefs,
      excludedFeedUrls: normalizeExcludedFeedUrls(prefs.excludedFeedUrls),
    };
    await runSerialized(async () => {
      const db = await getNotesDb();
      await db.runAsync(
        'INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [NOTES_PREFS_KEY, JSON.stringify(normalized)]
      );
    });
  },

  async loadArchivePreferences(): Promise<ArchivePreferences> {
    const db = await getNotesDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM notes_kv WHERE key = ?',
      [NOTES_ARCHIVE_PREFS_KEY]
    );
    if (!row?.value) {
      return { ...DEFAULT_ARCHIVE_PREFERENCES, excludedFeedUrls: [] };
    }
    return normalizeArchivePreferences(safeJsonParse<unknown>(row.value, null));
  },

  async saveArchivePreferences(prefs: ArchivePreferences): Promise<void> {
    const normalized = normalizeArchivePreferences(prefs);
    await runSerialized(async () => {
      const db = await getNotesDb();
      await db.runAsync(
        'INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [NOTES_ARCHIVE_PREFS_KEY, JSON.stringify(normalized)]
      );
    });
  },

  /** Local cache of the last known archive list so the Archive screen opens instantly/offline. */
  async loadArchivedEpisodes(): Promise<ArchivedEpisodeItem[]> {
    const db = await getNotesDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM notes_kv WHERE key = ?',
      [NOTES_ARCHIVE_CACHE_KEY]
    );
    const parsed = safeJsonParse<unknown[]>(row?.value, []);
    if (!Array.isArray(parsed)) return [];
    const out: ArchivedEpisodeItem[] = [];
    for (const raw of parsed) {
      const item = normalizeArchivedEpisodeItem(raw);
      if (item) out.push(item);
    }
    return out;
  },

  async saveArchivedEpisodes(items: ArchivedEpisodeItem[]): Promise<void> {
    await runSerialized(async () => {
      const db = await getNotesDb();
      await db.runAsync(
        'INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [NOTES_ARCHIVE_CACHE_KEY, JSON.stringify(items.slice(0, 5000))]
      );
    });
  },

  async loadPendingTopups(): Promise<PendingTopupRecord[]> {
    const db = await getNotesDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM notes_kv WHERE key = ?',
      [NOTES_PENDING_TOPUPS_KEY]
    );
    const parsed = safeJsonParse<unknown[]>(row?.value, []);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PendingTopupRecord =>
        Boolean(
          item &&
            typeof item === 'object' &&
            typeof (item as PendingTopupRecord).invoiceId === 'string' &&
            (item as PendingTopupRecord).invoiceId.length > 0
        )
    );
  },

  async upsertPendingTopup(record: PendingTopupRecord): Promise<void> {
    await runSerialized(async () => {
      const db = await getNotesDb();
      const row = await db.getFirstAsync<{ value: string }>(
        'SELECT value FROM notes_kv WHERE key = ?',
        [NOTES_PENDING_TOPUPS_KEY]
      );
      const existing = safeJsonParse<PendingTopupRecord[]>(row?.value, []);
      const next = mergePendingTopup(Array.isArray(existing) ? existing : [], record, Date.now());
      await db.runAsync(
        'INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [NOTES_PENDING_TOPUPS_KEY, JSON.stringify(next)]
      );
    });
  },

  async removePendingTopup(invoiceId: string): Promise<void> {
    await runSerialized(async () => {
      const db = await getNotesDb();
      const row = await db.getFirstAsync<{ value: string }>(
        'SELECT value FROM notes_kv WHERE key = ?',
        [NOTES_PENDING_TOPUPS_KEY]
      );
      const existing = safeJsonParse<PendingTopupRecord[]>(row?.value, []);
      if (!Array.isArray(existing) || existing.length === 0) return;
      const next = existing.filter((r) => r && r.invoiceId !== invoiceId);
      await db.runAsync(
        'INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [NOTES_PENDING_TOPUPS_KEY, JSON.stringify(next)]
      );
    });
  },

  async loadAllCachedAdSegments(): Promise<Record<string, NoteAdSegment[]>> {
    const split = await this.loadCachedAdTimestampsSplit();
    return { ...split.byEpisodeKey, ...split.byAudioHash };
  },

  async loadCachedAdTimestampsSplit(): Promise<{
    byEpisodeKey: Record<string, NoteAdSegment[]>;
    byAudioHash: Record<string, NoteAdSegment[]>;
  }> {
    const db = await getNotesDb();
    const rows = await db.getAllAsync<{
      cache_key: string;
      key_type: string;
      ad_segments_json: string;
    }>('SELECT cache_key, key_type, ad_segments_json FROM ad_timestamps_cache');
    const byEpisodeKey: Record<string, NoteAdSegment[]> = {};
    const byAudioHash: Record<string, NoteAdSegment[]> = {};
    for (const row of rows) {
      const parsed = normalizeAdSegments(safeJsonParse<unknown>(row.ad_segments_json, []));
      if (row.key_type === 'audioHash' && isValidAudioHash(row.cache_key)) {
        // Key presence (EVEN for `[]`) marks a verified exact-audio server match!
        byAudioHash[row.cache_key] = parsed;
      } else if (row.key_type === 'episodeKey' && isValidEpisodeKey(row.cache_key) && parsed.length > 0) {
        byEpisodeKey[row.cache_key] = parsed;
      }
    }
    return { byEpisodeKey, byAudioHash };
  },

  async saveCachedAdSegments(params: {
    episodeKey?: string;
    audioHash?: string;
    matchType?: 'audioHash' | 'episodeKey';
    adSegments: NoteAdSegment[];
    updatedAt?: number;
  }): Promise<void> {
    const normalized = normalizeAdSegments(params.adSegments);
    const entries: Array<{ key: string; type: 'episodeKey' | 'audioHash' }> = [];

    if (params.matchType === 'audioHash') {
      // Exact DAI audioHash provenance ONLY: persist even when `[]` (verified ad-free cut)!
      if (isValidAudioHash(params.audioHash)) {
        entries.push({ key: params.audioHash, type: 'audioHash' });
      }
    } else if (isValidEpisodeKey(params.episodeKey) && normalized.length > 0) {
      // Episode-level fallback or canonical note ads: NEVER store under `audioHash`!
      entries.push({ key: params.episodeKey, type: 'episodeKey' });
    }
    if (entries.length === 0) return;

    const now = params.updatedAt ?? Date.now();
    const serialized = JSON.stringify(normalized);

    await runSerialized(async () => {
      const db = await getNotesDb();
      for (const entry of entries) {
        await db.runAsync(
          `INSERT INTO ad_timestamps_cache (cache_key, key_type, ad_segments_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET
             key_type = excluded.key_type,
             ad_segments_json = excluded.ad_segments_json,
             updated_at = excluded.updated_at`,
          [entry.key, entry.type, serialized, now]
        );
      }
    });
  },

  async getCachedAdSegments(keys: {
    audioHash?: string;
    episodeKey?: string;
  }): Promise<NoteAdSegment[] | null> {
    const db = await getNotesDb();
    if (isValidAudioHash(keys.audioHash)) {
      const byAudio = await db.getFirstAsync<{ ad_segments_json: string }>(
        'SELECT ad_segments_json FROM ad_timestamps_cache WHERE cache_key = ?',
        [keys.audioHash]
      );
      if (byAudio) {
        return normalizeAdSegments(safeJsonParse<unknown>(byAudio.ad_segments_json, []));
      }
    }
    if (isValidEpisodeKey(keys.episodeKey)) {
      const byEpisode = await db.getFirstAsync<{ ad_segments_json: string }>(
        'SELECT ad_segments_json FROM ad_timestamps_cache WHERE cache_key = ?',
        [keys.episodeKey]
      );
      if (byEpisode) {
        return normalizeAdSegments(safeJsonParse<unknown>(byEpisode.ad_segments_json, []));
      }
    }
    return null;
  },
};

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
  NotesPreferences,
  NotesPricingInfo,
  NotesWalletState,
  resolveUniqueObsidianFilename,
} from './notesModel';
import { resolveExportMarkdown } from './noteSharing';
import { mergePendingTopup } from './pendingTopups';
import { migrateNotesDatabase } from './notesSchema';
import { safeJsonParse, selectAllNotes, selectNote, upsertNoteRow } from './noteRows';

const NOTES_DB_NAME = 'pine_notes.db';
export const PINE_NOTES_DIR_NAME = 'pine_notes';
const CREDIT_KEY_FALLBACK_FILENAME = `${NOTES_CREDIT_KEY_STORAGE_KEY}.json`;
const NOTES_PENDING_TOPUPS_KEY = 'pine_notes_pending_topups_v1';
const NOTES_ARCHIVE_PREFS_KEY = 'pine_notes_archive_prefs_v1';
const NOTES_ARCHIVE_CACHE_KEY = 'pine_notes_archive_cache_v1';
const NOTES_APP_STORE_FINISHED_KEY = 'pine_notes_app_store_finished_v1';
const UPSERT_KV_SQL =
  'INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value';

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

async function getNotesDb(): Promise<SQLite.SQLiteDatabase> {
  if (dbInstance) return dbInstance;
  if (!initPromise) {
    initPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(NOTES_DB_NAME);
      await db.execAsync('PRAGMA journal_mode = WAL;');
      await migrateNotesDatabase(db);

      dbInstance = db;
      return db;
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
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
    return selectAllNotes(await getNotesDb());
  },

  async getNoteById(idOrKey: string): Promise<EpisodeNote | null> {
    return selectNote(await getNotesDb(), idOrKey);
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
      await upsertNoteRow(await getNotesDb(), noteToPersist);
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

  /** App Store transactions already reported finished (`reportedFinishes.ts`), oldest first. */
  async loadReportedAppStoreFinishes(): Promise<string[]> {
    const db = await getNotesDb();
    const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM notes_kv WHERE key = ?', [
      NOTES_APP_STORE_FINISHED_KEY,
    ]);
    const parsed = safeJsonParse<unknown>(row?.value, []);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  },

  async saveReportedAppStoreFinishes(ids: string[]): Promise<void> {
    await runSerialized(async () => {
      const db = await getNotesDb();
      await db.runAsync(UPSERT_KV_SQL, [NOTES_APP_STORE_FINISHED_KEY, JSON.stringify(ids)]);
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

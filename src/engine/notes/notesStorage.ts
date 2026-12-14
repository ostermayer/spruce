/**
 * Pine Notes — On-Device Permanent Persistence Layer.
 *
 * Uses Expo SDK 58 APIs:
 *  - `expo-sqlite` (`pine_notes.db` — isolated from `pine_podcasts.db` so playback ticks never block notes)
 *  - `expo-file-system` (`Directory`, `File`, `Paths`) storing real Markdown `.md` files in
 *    `Documents/pine_notes/` (permanently owned by the user & eligible for iOS iCloud / Android Google Backup!)
 *  - `expo-secure-store` + Documents JSON fallback for the anonymous `pine_...` credit key so custom
 *    Android FOSS ROMs without Keystore support never lose remaining top-up credits.
 *
 * Ownership Guarantee:
 *  - Running out of credits ($0.00) NEVER deletes or locks any stored note, transcript, or `.md` file.
 */

import * as SQLite from 'expo-sqlite';
import {
  CreditTopupRecord,
  ExtraSpendingCharge,
  insertCreditTopup,
  normalizeCreditTopupMethod,
  selectCreditTopups,
} from './spending';
import * as SecureStore from 'expo-secure-store';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import {
  AUDIO_FP_FULL_THRESHOLD,
  ArchivedEpisodeItem,
  ArchivePreferences,
  AUDIO_FP_SLICE_BYTES,
  BookmarkLike,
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
  PersonalNote,
  resolveUniqueNoteFilename,
} from './notesModel';
import { resolveExportMarkdown } from './noteSharing';
import { mergePendingTopup } from './pendingTopups';
import { migrateNotesDatabase } from './notesSchema';
import { archiveWalletTag, parseWalletTag, WalletTagged } from './walletTag';
import {
  deletePersonalNoteRow,
  safeJsonParse,
  selectAllNotes,
  selectAllPersonalNotes,
  selectNote,
  selectPersonalNote,
  upsertNoteRow,
  upsertPersonalNoteRow,
} from './noteRows';
import {
  folderForNewNote,
  noteFileName,
  planNoteFileMoves,
  relativeNotePath,
  splitNotePath,
} from './noteFilePaths';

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
let mdWriteChain: Promise<unknown> = Promise.resolve();
let mdTmpCounter = 0;
let cachedHasPendingTopups: boolean | null = null;

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeChain.then(fn, fn);
  writeChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function runMdWriteSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = mdWriteChain.then(fn, fn);
  mdWriteChain = next.then(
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
      await db.execAsync('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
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
// Documents/pine_notes/ Markdown File Storage
// ---------------------------------------------------------------------------

export function getPineNotesDirectory(): Directory {
  const dir = new Directory(Paths.document, PINE_NOTES_DIR_NAME);
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
}

function resolveNoteFile(
  rootDir: Directory,
  storedPath: string
): { parentDir: Directory; file: File; folder?: string; fileName: string } {
  const { folder, file } = splitNotePath(storedPath);
  const parentDir = folder ? new Directory(rootDir, folder) : rootDir;
  return {
    parentDir,
    file: new File(parentDir, file),
    folder,
    fileName: file,
  };
}

function ensureDirExists(dir: Directory): void {
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
}

async function resolveUniqueFileInDir(
  parentDir: Directory,
  baseFileName: string,
  episodeKey: string
): Promise<{ fileName: string; file: File; ownedExisting: boolean; existingContent: string }> {
  const stem = baseFileName.replace(/\.md$/i, '');
  let candidateName = baseFileName;
  for (let attempt = 0; attempt < 25; attempt++) {
    const candidateFile = new File(parentDir, candidateName);
    if (!candidateFile.exists) {
      return { fileName: candidateName, file: candidateFile, ownedExisting: false, existingContent: '' };
    }
    let existingContent = '';
    try {
      existingContent = await candidateFile.text();
    } catch {
      existingContent = '';
    }
    if (
      existingContent.length > 0 &&
      resolveUniqueNoteFilename(candidateName, episodeKey, existingContent) === candidateName
    ) {
      return { fileName: candidateName, file: candidateFile, ownedExisting: true, existingContent };
    }
    if (attempt === 0) {
      const keyed = resolveUniqueNoteFilename(baseFileName, episodeKey, existingContent || 'other');
      candidateName = keyed !== candidateName ? keyed : `${stem} (2).md`;
    } else {
      candidateName = `${stem} (${attempt + 2}).md`;
    }
  }
  const fallbackName = `${stem} (${episodeKey.slice(0, 8)}-${Date.now()}).md`;
  return { fileName: fallbackName, file: new File(parentDir, fallbackName), ownedExisting: false, existingContent: '' };
}

/**
 * Resolves a collision-free relative path inside `Documents/pine_notes/<Show>/` for a note
 * and atomically writes its complete Markdown (`.md`) file.
 */
export async function writeNoteMarkdownFile(
  note: EpisodeNote,
  bookmarks?: BookmarkLike[],
  others?: readonly EpisodeNote[],
  personal?: PersonalNote | null
): Promise<{ uri: string; filename: string; markdown: string }> {
  return runMdWriteSerialized(async () => {
    const rootDir = getPineNotesDirectory();
    const basePath =
      note.localMdFilename ||
      relativeNotePath(folderForNewNote(note, others ?? []), noteFileName(note));
    const markdown = resolveExportMarkdown(note, bookmarks, personal);

    const initial = resolveNoteFile(rootDir, basePath);
    ensureDirExists(initial.parentDir);

    // Verify episode_key ownership in a loop so multi-collisions never overwrite another note.
    const resolved = await resolveUniqueFileInDir(
      initial.parentDir,
      initial.fileName,
      note.episodeKey
    );
    const filename = initial.folder
      ? relativeNotePath(initial.folder, resolved.fileName)
      : resolved.fileName;

    const tmpName = `.${note.episodeKey.slice(0, 12)}-${Date.now()}-${++mdTmpCounter}.tmp`;
    const tmpFile = new File(initial.parentDir, tmpName);
    const tmpUri = tmpFile.uri;
    let moved = false;
    try {
      tmpFile.create({ overwrite: true });
      await tmpFile.write(markdown);
      await tmpFile.move(resolved.file, { overwrite: true });
      moved = true;
    } catch (err) {
      // If overwrite-move failed after removing the target, write directly so no file is lost.
      try {
        if (!resolved.file.exists) {
          resolved.file.create({ overwrite: true });
          await resolved.file.write(markdown);
          moved = true;
        }
      } catch {
        // Rethrow original error below
      }
      if (!moved) {
        throw err;
      }
    } finally {
      // `File.move` updates `tmpFile.uri` to the destination on success; only clean up the temp path.
      if (tmpFile.uri === tmpUri && tmpFile.uri !== resolved.file.uri) {
        try {
          if (tmpFile.exists) tmpFile.delete();
        } catch {
          // ignore temp cleanup error
        }
      }
    }

    return { uri: resolved.file.uri, filename, markdown };
  });
}

export async function ensureNoteMarkdownFile(
  note: EpisodeNote,
  bookmarks?: BookmarkLike[],
  others?: readonly EpisodeNote[],
  personal?: PersonalNote | null
): Promise<{ uri: string; filename: string; markdown: string }> {
  const hasPersonal = Boolean(personal?.markdown.trim());
  if ((bookmarks && bookmarks.length > 0) || hasPersonal) {
    return writeNoteMarkdownFile(note, bookmarks, others, personal);
  }
  const rootDir = getPineNotesDirectory();
  // Private notes are rewritten so files saved by older versions lose their private URLs.
  if (note.localMdFilename && !isPrivateNoteSource(note)) {
    const existing = resolveNoteFile(rootDir, note.localMdFilename).file;
    if (existing.exists) {
      const existingText = await existing.text().catch(() => '');
      // Regenerate if a previously deleted My Notes section still lingers in the cached file.
      if (existingText && !/^## My Notes$/m.test(existingText)) {
        const markdown = note.notesMarkdown?.trim() ? note.notesMarkdown : existingText;
        return { uri: existing.uri, filename: note.localMdFilename, markdown };
      }
    }
  }
  return writeNoteMarkdownFile(note, undefined, others, null);
}

export function deleteNoteMarkdownFile(filename: string | undefined): void {
  if (!filename) return;
  try {
    const rootDir = getPineNotesDirectory();
    const { parentDir, file, folder } = resolveNoteFile(rootDir, filename);
    if (file.exists) {
      file.delete();
    }
    if (folder && parentDir.exists && parentDir.list().length === 0) {
      parentDir.delete();
    }
  } catch {
    // Non-fatal cleanup error
  }
}

/**
 * One-time crash-safe migration moving flat legacy `.md` files into per-show folders.
 * Re-checks DB state before and after each move and saves each note's updated `localMdFilename`
 * only after its file exists at the target.
 */
export async function moveLegacyNoteFiles(
  notes: EpisodeNote[],
  save: (note: EpisodeNote, fromFilename: string) => Promise<boolean>
): Promise<number> {
  const moves = planNoteFileMoves(notes);
  if (moves.length === 0) return 0;

  const rootDir = getPineNotesDirectory();
  const byKey = new Map(notes.map((n) => [n.episodeKey, n]));
  let movedCount = 0;

  for (const move of moves) {
    const note = byKey.get(move.episodeKey);
    if (!note) continue;
    try {
      const live = await NotesStorage.getNoteById(move.episodeKey);
      if (!live || live.localMdFilename !== move.from) continue;

      const src = resolveNoteFile(rootDir, move.from);
      const initialDst = resolveNoteFile(rootDir, move.to);

      // If source is already gone, check whether a previous interrupted run already placed it.
      if (!src.file.exists) {
        if (initialDst.file.exists) {
          const existingContent = await initialDst.file.text().catch(() => '');
          if (
            existingContent.length > 0 &&
            resolveUniqueNoteFilename(initialDst.fileName, note.episodeKey, existingContent) ===
              initialDst.fileName
          ) {
            if (await save({ ...live, localMdFilename: move.to }, move.from)) movedCount++;
          }
        }
        continue;
      }

      ensureDirExists(initialDst.parentDir);
      const resolved = await resolveUniqueFileInDir(
        initialDst.parentDir,
        initialDst.fileName,
        note.episodeKey
      );
      const finalTo = initialDst.folder
        ? relativeNotePath(initialDst.folder, resolved.fileName)
        : resolved.fileName;

      if (resolved.ownedExisting) {
        const srcContent = await src.file.text().catch(() => '');
        if (srcContent && srcContent === resolved.existingContent) {
          try {
            src.file.delete();
          } catch {
            // ignore stale source cleanup error
          }
        } else if (srcContent) {
          // Keep the newer source content rather than losing an edit made before move finished.
          await src.file.move(resolved.file, { overwrite: true });
        }
      } else {
        await src.file.move(resolved.file);
      }

      const saved = await save({ ...live, localMdFilename: finalTo }, move.from);
      if (saved) {
        movedCount++;
      } else {
        // Note was deleted or concurrently replaced while moving; clean up destination if unreferenced.
        const after = await NotesStorage.getNoteById(move.episodeKey);
        if (!after && resolved.file.exists) {
          try {
            resolved.file.delete();
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // Skip failing file so remaining notes still migrate safely.
    }
  }
  return movedCount;
}

export async function syncAllReadyNotesToMarkdownFiles(
  notes: EpisodeNote[],
  bookmarksByEpisodeKey?: Record<string, BookmarkLike[]>,
  personalByEpisodeKey?: Record<string, PersonalNote>
): Promise<{ count: number; directoryUri: string; updatedFilenames: Record<string, string> }> {
  const dir = getPineNotesDirectory();
  let personalMap = personalByEpisodeKey;
  if (!personalMap) {
    // Let DB read failures propagate instead of overwriting disk files with an empty personal map.
    const loaded = await NotesStorage.loadPersonalNotes();
    personalMap = {};
    for (const p of loaded) personalMap[p.episodeKey] = p;
  }
  let count = 0;
  const updatedFilenames: Record<string, string> = {};
  for (const note of notes) {
    if (note.status !== 'ready') continue;
    try {
      const written = await writeNoteMarkdownFile(
        note,
        bookmarksByEpisodeKey?.[note.episodeKey],
        notes,
        personalMap[note.episodeKey] ?? null
      );
      if (written.filename && written.filename !== note.localMdFilename) {
        await NotesStorage.updateNoteLocalFilename(note.episodeKey, written.filename).catch(
          () => {}
        );
        updatedFilenames[note.episodeKey] = written.filename;
      }
      count++;
    } catch {
      // Continue syncing remaining notes
    }
  }
  return { count, directoryUri: dir.uri, updatedFilenames };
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

let secureStoreHadKey = false;

export async function loadPersistedCreditKey(): Promise<string | null> {
  try {
    const fromSecure = await SecureStore.getItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY);
    const valid = normalizeCreditKey(fromSecure);
    if (valid) {
      secureStoreHadKey = true;
      return valid;
    }
    secureStoreHadKey = false;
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

function writeFallbackCreditKeyFile(file: File, rawText: string): Promise<void> {
  file.create({ overwrite: true });
  return Promise.resolve(file.write(rawText));
}

async function restoreFallbackCreditKeyFile(file: File, previousRaw: string | null): Promise<void> {
  try {
    if (previousRaw !== null) {
      await writeFallbackCreditKeyFile(file, previousRaw);
    } else if (file.exists) {
      file.delete();
    }
  } catch {
    // Best-effort rollback
  }
}

export async function savePersistedCreditKey(creditKey: string): Promise<void> {
  const valid = normalizeCreditKey(creditKey);
  if (!valid) {
    throw new Error('Cannot save an invalid recovery key.');
  }

  let secureErr: unknown = null;
  try {
    await SecureStore.setItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY, valid, {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
    });
    secureStoreHadKey = true;
    try {
      const file = getFallbackCreditKeyFile();
      if (file) {
        await writeFallbackCreditKeyFile(file, JSON.stringify({ creditKey: valid }));
      }
    } catch {
      // SecureStore holds the authoritative key; remove any stale fallback copy best-effort.
      try {
        const file = getFallbackCreditKeyFile();
        if (file && file.exists) file.delete();
      } catch {
        // ignore
      }
    }
    return;
  } catch (err) {
    secureErr = err;
  }

  // SecureStore write failed: only succeed via the Documents fallback if we can write it AND
  // confirm SecureStore will not shadow it with an older key on the next launch.
  const file = getFallbackCreditKeyFile();
  if (!file) {
    throw secureErr instanceof Error ? secureErr : new Error('Could not persist recovery key.');
  }

  let previousRaw: string | null = null;
  try {
    if (file.exists) {
      previousRaw = await file.text();
    }
  } catch {
    previousRaw = null;
  }

  await writeFallbackCreditKeyFile(file, JSON.stringify({ creditKey: valid }));

  try {
    await SecureStore.deleteItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY);
    secureStoreHadKey = false;
    return;
  } catch {
    // Delete failed too — inspect whether SecureStore still shadows the fallback file.
  }

  let remaining: string | null | undefined;
  let readFailed = false;
  try {
    remaining = normalizeCreditKey(await SecureStore.getItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY));
  } catch {
    readFailed = true;
  }

  if (!readFailed) {
    if (remaining === valid) {
      secureStoreHadKey = true;
      return;
    }
    if (remaining === null) {
      secureStoreHadKey = false;
      return;
    }
    // SecureStore still returns a different key that loadPersistedCreditKey() would prefer.
    await restoreFallbackCreditKeyFile(file, previousRaw);
    throw secureErr instanceof Error
      ? secureErr
      : new Error('Could not overwrite recovery key in SecureStore.');
  }

  if (secureStoreHadKey) {
    await restoreFallbackCreditKeyFile(file, previousRaw);
    throw secureErr instanceof Error
      ? secureErr
      : new Error('Could not confirm SecureStore key removal.');
  }
  // SecureStore has never been available in this runtime; the fallback file is authoritative.
}

export async function clearPersistedCreditKey(): Promise<void> {
  let secureErr: unknown = null;
  let secureCleared = false;
  try {
    await SecureStore.deleteItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY);
    secureStoreHadKey = false;
    secureCleared = true;
  } catch (err) {
    secureErr = err;
  }

  let fileErr: unknown = null;
  try {
    const file = getFallbackCreditKeyFile();
    if (file && file.exists) {
      file.delete();
    }
  } catch (err) {
    fileErr = err;
  }

  if (!secureCleared) {
    let remaining: string | null | undefined;
    let readFailed = false;
    try {
      remaining = normalizeCreditKey(await SecureStore.getItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY));
    } catch {
      readFailed = true;
    }
    if (!readFailed) {
      if (remaining) {
        throw secureErr instanceof Error
          ? secureErr
          : new Error('Could not remove recovery key from SecureStore.');
      }
      secureStoreHadKey = false;
    } else if (secureStoreHadKey) {
      throw secureErr instanceof Error
        ? secureErr
        : new Error('Could not confirm SecureStore key removal.');
    }
  }

  const file = getFallbackCreditKeyFile();
  if (file && file.exists) {
    throw fileErr instanceof Error
      ? fileErr
      : new Error('Could not remove fallback recovery key file.');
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

  async upsertNote(note: EpisodeNote, others?: readonly EpisodeNote[]): Promise<EpisodeNote> {
    let noteToPersist = note;

    // Preserve a foldered path written by background migration while this note was in memory.
    const existingRow = await NotesStorage.getNoteById(note.episodeKey);
    if (
      existingRow?.localMdFilename &&
      splitNotePath(existingRow.localMdFilename).folder &&
      (!note.localMdFilename || !splitNotePath(note.localMdFilename).folder)
    ) {
      noteToPersist = { ...noteToPersist, localMdFilename: existingRow.localMdFilename };
    }

    // Permanently save Markdown `.md` file whenever a note is ready
    if (noteToPersist.status === 'ready') {
      try {
        const peerNotes =
          others ?? (noteToPersist.localMdFilename ? undefined : await NotesStorage.loadAllNotes());
        const personal = await NotesStorage.getPersonalNoteByKey(noteToPersist.episodeKey).catch(
          () => null
        );
        // Keep `episode_notes.notes_markdown` free of `## My Notes` so exports never double-prepend.
        const baseMarkdown = resolveExportMarkdown(noteToPersist, undefined, null);
        const written = await writeNoteMarkdownFile(
          { ...noteToPersist, notesMarkdown: baseMarkdown },
          undefined,
          peerNotes,
          personal
        );
        noteToPersist = {
          ...noteToPersist,
          localMdFilename: written.filename,
          notesMarkdown: baseMarkdown,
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

  async updateNoteLocalFilename(
    episodeKey: string,
    localMdFilename: string,
    expectedPreviousFilename?: string
  ): Promise<boolean> {
    return runSerialized(async () => {
      const db = await getNotesDb();
      const res = expectedPreviousFilename
        ? await db.runAsync(
            'UPDATE episode_notes SET local_md_filename = ? WHERE episode_key = ? AND local_md_filename = ?',
            [localMdFilename, episodeKey, expectedPreviousFilename]
          )
        : await db.runAsync(
            'UPDATE episode_notes SET local_md_filename = ? WHERE episode_key = ?',
            [localMdFilename, episodeKey]
          );
      return (res.changes ?? 0) > 0;
    });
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

  async loadPersonalNotes(): Promise<PersonalNote[]> {
    return selectAllPersonalNotes(await getNotesDb());
  },

  async getPersonalNoteByKey(episodeKey: string): Promise<PersonalNote | null> {
    return selectPersonalNote(await getNotesDb(), episodeKey);
  },

  async savePersonalNote(note: PersonalNote): Promise<PersonalNote> {
    await runSerialized(async () => {
      await upsertPersonalNoteRow(await getNotesDb(), note);
    });
    return note;
  },

  async deletePersonalNote(episodeKey: string): Promise<void> {
    await runSerialized(async () => {
      await deletePersonalNoteRow(await getNotesDb(), episodeKey);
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
      walletTag?: string | null;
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

    // Bind cached balance metadata to the recovery key that produced it so a failed key swap
    // can never display another wallet's balance on restart.
    const loadedTag = archiveWalletTag(creditKey);
    const metaMatchesWallet =
      typeof meta.walletTag !== 'string' ||
      meta.walletTag.length === 0 ||
      meta.walletTag === loadedTag;

    const balanceMicros =
      metaMatchesWallet && typeof meta.balanceMicros === 'number' && Number.isFinite(meta.balanceMicros)
        ? Math.max(0, Math.round(meta.balanceMicros))
        : 0;
    return {
      creditKey,
      balanceMicros,
      balanceUsd:
        metaMatchesWallet && typeof meta.balanceUsd === 'number' && Number.isFinite(meta.balanceUsd)
          ? Math.max(0, meta.balanceUsd)
          : microsToUsd(balanceMicros),
      pricing: {
        ...DEFAULT_NOTES_PRICING,
        ...(meta.pricing ?? {}),
      },
      lastSyncedAt: metaMatchesWallet ? (meta.lastSyncedAt ?? null) : null,
    };
  },

  async saveWalletState(
    wallet: NotesWalletState,
    options?: { clearKey?: boolean }
  ): Promise<void> {
    const meta = {
      walletTag: wallet.creditKey ? archiveWalletTag(wallet.creditKey) : null,
      balanceMicros: Math.max(0, Math.round(wallet.balanceMicros)),
      balanceUsd: Math.max(0, wallet.balanceUsd),
      pricing: wallet.pricing,
      lastSyncedAt: wallet.lastSyncedAt,
    };

    // Write wallet-tagged SQLite metadata BEFORE changing the persisted recovery key: if SQLite
    // fails, the old key remains untouched on disk; if key persistence fails afterwards, startup
    // sees the mismatched walletTag and clears the stale cached balance cleanly.
    await runSerialized(async () => {
      const db = await getNotesDb();
      await db.runAsync(
        'INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [NOTES_WALLET_META_KEY, JSON.stringify(meta)]
      );
    });

    if (wallet.creditKey) {
      await savePersistedCreditKey(wallet.creditKey);
    } else if (options?.clearKey === true) {
      await clearPersistedCreditKey();
    }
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

  /**
   * Local cache of the last known archive list so the Archive screen opens instantly/offline,
   * with its wallet's tag (`walletTag.ts`; an earlier build stored the list alone, untagged).
   */
  async loadArchivedEpisodes(): Promise<WalletTagged<ArchivedEpisodeItem>> {
    const db = await getNotesDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM notes_kv WHERE key = ?',
      [NOTES_ARCHIVE_CACHE_KEY]
    );
    const parsed = safeJsonParse<unknown>(row?.value, []);
    const tagged = !Array.isArray(parsed) && parsed !== null && typeof parsed === 'object';
    const rawItems = tagged ? (parsed as { items?: unknown }).items : parsed;
    const items: ArchivedEpisodeItem[] = [];
    for (const raw of Array.isArray(rawItems) ? rawItems : []) {
      const item = normalizeArchivedEpisodeItem(raw);
      if (item) items.push(item);
    }
    return { wallet: tagged ? parseWalletTag((parsed as { wallet?: unknown }).wallet) : null, items };
  },

  async saveArchivedEpisodes(items: ArchivedEpisodeItem[], wallet: string | null): Promise<void> {
    await runSerialized(async () => {
      const db = await getNotesDb();
      await db.runAsync(
        'INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [NOTES_ARCHIVE_CACHE_KEY, JSON.stringify({ wallet, items: items.slice(0, 5000) })]
      );
    });
  },

  hasPendingTopupsHint(): boolean | null {
    return cachedHasPendingTopups;
  },

  async loadPendingTopups(): Promise<PendingTopupRecord[]> {
    const db = await getNotesDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM notes_kv WHERE key = ?',
      [NOTES_PENDING_TOPUPS_KEY]
    );
    const parsed = safeJsonParse<unknown[]>(row?.value, []);
    if (!Array.isArray(parsed)) {
      cachedHasPendingTopups = false;
      return [];
    }
    const valid = parsed.filter(
      (item): item is PendingTopupRecord =>
        Boolean(
          item &&
            typeof item === 'object' &&
            typeof (item as PendingTopupRecord).invoiceId === 'string' &&
            (item as PendingTopupRecord).invoiceId.length > 0
        )
    );
    cachedHasPendingTopups = valid.length > 0;
    return valid;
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
      cachedHasPendingTopups = next.length > 0;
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
      if (!Array.isArray(existing) || existing.length === 0) {
        cachedHasPendingTopups = false;
        return;
      }
      const next = existing.filter((r) => r && r.invoiceId !== invoiceId);
      await db.runAsync(
        'INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [NOTES_PENDING_TOPUPS_KEY, JSON.stringify(next)]
      );
      cachedHasPendingTopups = next.length > 0;
    });
  },

  /** Store purchases already reported finished (`reportedFinishes.ts`), oldest first. */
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
    possibleByEpisodeKey: Record<string, NoteAdSegment[]>;
    possibleByAudioHash: Record<string, NoteAdSegment[]>;
  }> {
    const db = await getNotesDb();
    const rows = await db.getAllAsync<{
      cache_key: string;
      key_type: string;
      ad_segments_json: string;
      possible_ad_segments_json?: string;
    }>('SELECT cache_key, key_type, ad_segments_json, possible_ad_segments_json FROM ad_timestamps_cache');
    const byEpisodeKey: Record<string, NoteAdSegment[]> = {};
    const byAudioHash: Record<string, NoteAdSegment[]> = {};
    const possibleByEpisodeKey: Record<string, NoteAdSegment[]> = {};
    const possibleByAudioHash: Record<string, NoteAdSegment[]> = {};
    for (const row of rows) {
      const parsed = normalizeAdSegments(safeJsonParse<unknown>(row.ad_segments_json, []));
      const parsedPossible = normalizeAdSegments(
        safeJsonParse<unknown>(row.possible_ad_segments_json, [])
      );
      if (row.key_type === 'audioHash' && isValidAudioHash(row.cache_key)) {
        // Key presence (EVEN for `[]`) marks a verified exact-audio server match!
        byAudioHash[row.cache_key] = parsed;
        possibleByAudioHash[row.cache_key] = parsedPossible;
      } else if (row.key_type === 'episodeKey' && isValidEpisodeKey(row.cache_key)) {
        if (parsed.length > 0) byEpisodeKey[row.cache_key] = parsed;
        if (parsedPossible.length > 0) possibleByEpisodeKey[row.cache_key] = parsedPossible;
      }
    }
    return { byEpisodeKey, byAudioHash, possibleByEpisodeKey, possibleByAudioHash };
  },

  async saveCachedAdSegments(params: {
    episodeKey?: string;
    audioHash?: string;
    matchType?: 'audioHash' | 'episodeKey';
    adSegments: NoteAdSegment[];
    possibleAdSegments?: NoteAdSegment[];
    updatedAt?: number;
  }): Promise<void> {
    const normalized = normalizeAdSegments(params.adSegments);
    const normalizedPossible = normalizeAdSegments(params.possibleAdSegments);
    const entries: { key: string; type: 'episodeKey' | 'audioHash' }[] = [];

    if (params.matchType === 'audioHash') {
      // Exact DAI audioHash provenance ONLY: persist even when `[]` (verified ad-free cut)!
      if (isValidAudioHash(params.audioHash)) {
        entries.push({ key: params.audioHash, type: 'audioHash' });
      }
    } else if (
      isValidEpisodeKey(params.episodeKey) &&
      (normalized.length > 0 || normalizedPossible.length > 0)
    ) {
      // Episode-level fallback or canonical note ads: NEVER store under `audioHash`!
      entries.push({ key: params.episodeKey, type: 'episodeKey' });
    }
    if (entries.length === 0) return;

    const now = params.updatedAt ?? Date.now();
    const serialized = JSON.stringify(normalized);
    const serializedPossible = JSON.stringify(normalizedPossible);

    await runSerialized(async () => {
      const db = await getNotesDb();
      for (const entry of entries) {
        await db.runAsync(
          `INSERT INTO ad_timestamps_cache (cache_key, key_type, ad_segments_json, possible_ad_segments_json, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET
             key_type = excluded.key_type,
             ad_segments_json = excluded.ad_segments_json,
             possible_ad_segments_json = excluded.possible_ad_segments_json,
             updated_at = excluded.updated_at`,
          [entry.key, entry.type, serialized, serializedPossible, now]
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

  async recordTopup(topup: CreditTopupRecord): Promise<void> {
    const normalized: CreditTopupRecord = {
      ...topup,
      method: normalizeCreditTopupMethod(topup.method),
    };
    await runSerialized(async () => {
      const db = await getNotesDb();
      await insertCreditTopup(db, normalized);
    });
  },

  async loadTopups(): Promise<CreditTopupRecord[]> {
    const db = await getNotesDb();
    return selectCreditTopups(db);
  },

  async recordExtraSpendingCharge(charge: {
    id?: string;
    idPrefix?: string;
    title: string;
    showTitle: string;
    costMicros: number;
    at: number;
  }): Promise<void> {
    const costMicros = Math.round(charge.costMicros);
    if (!Number.isFinite(costMicros) || costMicros <= 0) return;
    const at = Number.isFinite(charge.at) ? Math.round(charge.at) : Date.now();
    await runSerialized(async () => {
      const db = await getNotesDb();
      const row = await db.getFirstAsync<{ value: string }>(
        'SELECT value FROM notes_kv WHERE key = ?',
        ['pine_ask_notes_charges_v1']
      );
      const parsed = safeJsonParse<unknown>(row?.value, []);
      const existing: ExtraSpendingCharge[] = Array.isArray(parsed)
        ? (parsed as ExtraSpendingCharge[]).filter(
            (c) =>
              c &&
              typeof c.id === 'string' &&
              typeof c.costMicros === 'number' &&
              Number.isFinite(c.costMicros) &&
              c.costMicros > 0
          )
        : [];
      const prefix = charge.idPrefix || 'extra';
      const id = charge.id?.trim() || `${prefix}:${at}:${existing.length}`;
      const next: ExtraSpendingCharge[] = [
        {
          id,
          title: charge.title,
          showTitle: charge.showTitle,
          costMicros,
          at,
        },
        ...existing,
      ].slice(0, 500);
      await db.runAsync(UPSERT_KV_SQL, ['pine_ask_notes_charges_v1', JSON.stringify(next)]);
    });
  },

  async recordAskNotesCharge(charge: { costMicros: number; at: number }): Promise<void> {
    return this.recordExtraSpendingCharge({
      idPrefix: 'ask',
      title: 'Ask Your Notes',
      showTitle: 'Notes Search',
      costMicros: charge.costMicros,
      at: charge.at,
    });
  },

  async loadExtraSpendingCharges(): Promise<ExtraSpendingCharge[]> {
    const db = await getNotesDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM notes_kv WHERE key = ?',
      ['pine_ask_notes_charges_v1']
    );
    const parsed = safeJsonParse<unknown>(row?.value, []);
    if (!Array.isArray(parsed)) return [];
    return (parsed as ExtraSpendingCharge[]).filter(
      (c) =>
        c &&
        typeof c.id === 'string' &&
        typeof c.costMicros === 'number' &&
        Number.isFinite(c.costMicros) &&
        c.costMicros > 0 &&
        typeof c.at === 'number' &&
        Number.isFinite(c.at)
    );
  },

  async loadAskNotesCharges(): Promise<ExtraSpendingCharge[]> {
    return this.loadExtraSpendingCharges();
  },
};

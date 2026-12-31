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

import { Platform } from 'react-native';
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
  NOTES_PRICING_VERSION,
  NOTES_WALLET_META_KEY,
  NoteAdSegment,
  NotesPreferences,
  NotesPricingInfo,
  NotesWalletState,
  PersonalNote,
  markdownBelongsToEpisode,
  privateMarkdownKey,
  resolveUniqueNoteFilename,
} from './notesModel';
import { withNotePrivacy } from './notePrivacy';
import { resolveExportMarkdown } from './noteSharing';
import { mergePendingTopup } from './pendingTopups';
import { migrateNotesDatabase } from './notesSchema';
import { CachedAdTimestamps, deleteEpisodeAdTimestampsRow, selectCachedAdTimestamps, upsertAdTimestampsRow } from './adTimestampRows';
import {
  AnyDaiAlignmentRecord,
  DaiAlignmentRecord,
  DaiFailedRerun,
  DaiTrackAlignmentRecord,
  countFailedRerun,
  deleteAlignedDaiRows,
  saveOverOtherTrackRow,
  selectAllSettledDaiRows,
  selectDaiAlignmentRow,
  selectDaiTrackAlignmentRow,
  upsertDaiAlignmentRow,
  upsertDaiTrackAlignmentRow,
} from './daiAlignmentRows';
import { archiveWalletTag, parseWalletTag, WalletTagged } from './walletTag';
import { hasKeyCopyFile, keepConflictingKey, readKeyCopy, readKeyCopyState, removeKeyCopy, writeKeyCopy } from './creditKeyFiles';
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
    if (markdownBelongsToEpisode(existingContent, episodeKey)) {
      return { fileName: candidateName, file: candidateFile, ownedExisting: true, existingContent };
    }
    if (attempt === 0) {
      candidateName = resolveUniqueNoteFilename(baseFileName, episodeKey, existingContent);
    } else {
      candidateName = `${stem} (${attempt + 2}).md`;
    }
  }
  const fallbackName = `${stem} (${episodeKey.slice(0, 8)}-${Date.now()}).md`;
  const file = new File(parentDir, fallbackName);
  if (file.exists) throw new Error('Could not find a free note filename.');
  return { fileName: fallbackName, file, ownedExisting: false, existingContent: '' };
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
    const source = withNotePrivacy(note, personal);
    const markdown = resolveExportMarkdown(source, bookmarks, personal);
    // A cached public body can predate frontmatter. Mark only our permanent copy,
    // keeping the bytes shared by the listener unchanged.
    const fileMarkdown = markdownBelongsToEpisode(markdown, note.episodeKey)
      ? markdown
      : '---\nepisode_key: ' + JSON.stringify(isPrivateNoteSource(source) ? privateMarkdownKey(note.episodeKey) : note.episodeKey) + '\n---\n\n' + markdown;

    const initial = resolveNoteFile(rootDir, basePath);
    ensureDirExists(initial.parentDir);

    const tmpName = `.${note.episodeKey.slice(0, 12)}-${Date.now()}-${++mdTmpCounter}.tmp`;
    const tmpFile = new File(initial.parentDir, tmpName);
    const tmpUri = tmpFile.uri;
    tmpFile.create({ overwrite: false });
    let keepTemporary = false;
    try {
      await tmpFile.write(fileMarkdown);
      // Another note may have taken the name while the temporary file was being written.
      const resolved = await resolveUniqueFileInDir(initial.parentDir, initial.fileName, note.episodeKey);
      try {
        await tmpFile.move(resolved.file, { overwrite: resolved.ownedExisting });
      } catch (err) {
        // An overwrite move can fail after removing the old file. Only fill an empty slot.
        if (resolved.file.exists) throw err;
        keepTemporary = true;
        resolved.file.create({ overwrite: false });
        try {
          await resolved.file.write(fileMarkdown);
          keepTemporary = false;
        } catch (writeError) {
          // The complete temporary copy is now the only recovery path.
          if ((await resolved.file.text().catch(() => null)) === '') resolved.file.delete();
          throw writeError;
        }
      }
      const filename = initial.folder
        ? relativeNotePath(initial.folder, resolved.fileName)
        : resolved.fileName;
      return { uri: resolved.file.uri, filename, markdown };
    } finally {
      // A successful move updates the temporary file's URI to the destination.
      if (!keepTemporary && tmpFile.uri === tmpUri) {
        try {
          if (tmpFile.exists) tmpFile.delete();
        } catch {
          // ignore temp cleanup error
        }
      }
    }
  });
}

export async function ensureNoteMarkdownFile(
  note: EpisodeNote,
  bookmarks?: BookmarkLike[],
  others?: readonly EpisodeNote[],
  personal?: PersonalNote | null
): Promise<{ uri: string; filename: string; markdown: string }> {
  const hasPersonal = Boolean(personal?.markdown.trim());
  note = withNotePrivacy(note, personal);
  if ((bookmarks && bookmarks.length > 0) || hasPersonal) {
    return writeNoteMarkdownFile(note, bookmarks, others, personal);
  }
  const rootDir = getPineNotesDirectory();
  // Regenerate older private exports with the current frontmatter and privacy rules.
  if (note.localMdFilename && !isPrivateNoteSource(note)) {
    const existing = resolveNoteFile(rootDir, note.localMdFilename).file;
    if (existing.exists) {
      const existingText = await existing.text().catch(() => '');
      // Regenerate if a previously deleted My Notes section still lingers in the cached file.
      if (markdownBelongsToEpisode(existingText, note.episodeKey) && !/^## My Notes$/m.test(existingText)) {
        const markdown = note.notesMarkdown?.trim() ? note.notesMarkdown : existingText;
        return { uri: existing.uri, filename: note.localMdFilename, markdown };
      }
    }
  }
  return writeNoteMarkdownFile(note, undefined, others, null);
}

export function deleteNoteMarkdownFile(filename: string, episodeKey: string): Promise<void> {
  return runMdWriteSerialized(async () => {
    try {
      const { parentDir, file, folder } = resolveNoteFile(getPineNotesDirectory(), filename);
      if (!file.exists || !markdownBelongsToEpisode(await file.text(), episodeKey)) return;
      file.delete();
      if (folder && parentDir.exists && parentDir.list().length === 0) parentDir.delete();
    } catch {
      // Leave unreadable files alone. File cleanup must not block a database deletion.
    }
  });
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
  return runMdWriteSerialized(() => moveLegacyFilesInOrder(notes, save));
}

async function moveLegacyFilesInOrder(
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
          if (markdownBelongsToEpisode(existingContent, note.episodeKey)) {
            if (await save({ ...live, localMdFilename: move.to }, move.from)) movedCount++;
          }
        }
        continue;
      }

      const srcContent = await src.file.text();
      if (!markdownBelongsToEpisode(srcContent, note.episodeKey)) continue;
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
        // Neither path proves which version is newer. Preserve both if they differ.
        if (srcContent !== resolved.existingContent) continue;
        src.file.delete();
      } else {
        await src.file.move(resolved.file, { overwrite: false });
      }

      // If the row changed during the move, leave the file for a later recovery.
      if (await save({ ...live, localMdFilename: finalTo }, move.from)) movedCount++;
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

/**
 * Whether SecureStore may hold a recovery key: held ('1') from before a key is written there,
 * empty ('0') once SecureStore reads empty or a removal succeeds. It outlives the app, so a
 * launch that can't read SecureStore (iOS before the first unlock) still knows an older key
 * may sit there, which would shadow the Documents copy at the next launch. Builds before 1.0.2
 * wrote no mark: see `secureKeyMayBeHeld`.
 */
const SECURE_KEY_MARK_KEY = 'pine_notes_secure_key_held_v1';
const SECURE_KEY_HELD = '1';
const SECURE_KEY_EMPTY = '0';

/** Every wallet write (its metadata and its key) and every key read, in call order. */
let walletChain: Promise<unknown> = Promise.resolve();
/**
 * The key this device loads now, as the last key read or write left it; undefined before
 * one ran and after one failed. A wallet save writes the key only when it differs.
 */
let persistedCreditKey: string | null | undefined;
/**
 * The key the Documents copy is known to hold; undefined before a read or after its write
 * failed. A wallet save writes the copy again until it holds the key in use.
 */
let fallbackCopyKey: string | null | undefined;
/** The mark was read or written this launch: an absent one no longer needs settling. */
let secureKeyMarkSettled = false;

function runWalletSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = walletChain.then(fn, fn);
  walletChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function asError(err: unknown, message: string): Error {
  return err instanceof Error ? err : new Error(message);
}

type SecureKeyRead = { readable: true; key: string | null } | { readable: false };

async function readSecureKey(): Promise<SecureKeyRead> {
  try {
    return { readable: true, key: normalizeCreditKey(await SecureStore.getItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY)) };
  } catch {
    return { readable: false };
  }
}

/** The mark as stored, or null when none was written. Throws when it can't be read. */
async function storedSecureKeyMark(): Promise<string | null> {
  const db = await getNotesDb();
  const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM notes_kv WHERE key = ?', [
    SECURE_KEY_MARK_KEY,
  ]);
  return row?.value ?? null;
}

/**
 * Whether SecureStore may hold a key. With no mark (an install from before 1.0.2, or one that
 * never saved a key) only a trace of an earlier key says it may (`hasEarlierKeyTrace`). A mark
 * that can't be read counts as held (fail closed).
 */
async function secureKeyMayBeHeld(): Promise<boolean> {
  try {
    const mark = await storedSecureKeyMark();
    return mark === null ? await hasEarlierKeyTrace() : mark !== SECURE_KEY_EMPTY;
  } catch {
    return true;
  }
}

/**
 * A key an earlier build saved leaves a trace beside SecureStore: a Documents copy, or a cached
 * balance row that names a key (a tag, or no tag field at all, as before tags). A row tagged
 * null was saved with no key in use, as a fresh install's pricing is: no trace. Nor is a row
 * from before tags with a zero balance and no top-up pending, where it can't hide a key
 * (`untaggedRowMayBeAKeys`).
 */
async function hasEarlierKeyTrace(): Promise<boolean> {
  if (hasKeyCopyFile()) return true;
  const metaValue = await readWalletMeta();
  if (metaValue === null) return false;
  const row = safeJsonParse<{ walletTag?: unknown; balanceMicros?: unknown; lastSyncedAt?: unknown } | null>(
    metaValue,
    null
  );
  // A row that can't be parsed says nothing, so it counts as a trace.
  if (!row) return true;
  if (row.walletTag === undefined) return untaggedRowMayBeAKeys(row);
  return typeof row.walletTag === 'string' && row.walletTag.length > 0;
}

/**
 * Builds before tags gave every key's row a sync time, but a pricing refresh with no key wrote
 * one too. On iOS that refresh also ran before the first unlock, over a funded key's row, so a
 * synced zero there may hide a key. Android has no such lock, and a device whose SecureStore
 * never works kept its key in the Documents copy.
 */
async function untaggedRowMayBeAKeys(row: { balanceMicros?: unknown; lastSyncedAt?: unknown }): Promise<boolean> {
  if (row.balanceMicros !== 0) return true;
  if (row.lastSyncedAt !== null && Platform.OS !== 'android') return true;
  return (await NotesStorage.loadPendingTopups()).length > 0;
}

async function setSecureKeyMark(held: boolean): Promise<void> {
  const db = await getNotesDb();
  await runSerialized(() =>
    db.runAsync(UPSERT_KV_SQL, [SECURE_KEY_MARK_KEY, held ? SECURE_KEY_HELD : SECURE_KEY_EMPTY])
  );
  secureKeyMarkSettled = true;
}

/**
 * Writes down what an absent mark stands for, once per launch and before a save: the save
 * leaves traces of its own (its tagged balance row, its Documents copy), which would make a
 * fresh install's empty SecureStore look as if it held a key.
 */
async function settleSecureKeyMark(): Promise<void> {
  if (secureKeyMarkSettled) return;
  try {
    if ((await storedSecureKeyMark()) === null) await setSecureKeyMark(await hasEarlierKeyTrace());
    secureKeyMarkSettled = true;
  } catch {
    // Unread, the mark counts as held (`secureKeyMayBeHeld`).
  }
}

/** Keeps the mark in step with what SecureStore read; best effort, a read never fails for it. */
async function noteSecureKeyRead(held: boolean): Promise<void> {
  try {
    if ((await storedSecureKeyMark()) !== (held ? SECURE_KEY_HELD : SECURE_KEY_EMPTY)) await setSecureKeyMark(held);
    secureKeyMarkSettled = true;
  } catch {
    // The mark only makes a later save or removal stricter.
  }
}

/** Deletes the SecureStore key, and marks it gone. Throws when the delete fails. */
async function deleteSecureKey(): Promise<void> {
  await SecureStore.deleteItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY);
  await setSecureKeyMark(false).catch(() => {});
}

export function loadPersistedCreditKey(): Promise<string | null> {
  return runWalletSerialized(readCreditKey);
}

/** SecureStore first, then the Documents copy. */
async function readCreditKey(): Promise<string | null> {
  const secure = await readSecureKey();
  if (secure.readable) await noteSecureKeyRead(secure.key !== null);
  else await settleSecureKeyMark();
  const secureKey = secure.readable ? secure.key : null;
  if (secureKey) await repairFallbackCopy(secureKey);
  const key = secureKey ?? (await readKeyCopy());
  if (!secureKey) fallbackCopyKey = key;
  persistedCreditKey = key;
  return key;
}

/**
 * SecureStore holds `key`: a Documents copy that is missing or not whole is written again,
 * best effort (a reinstall keeps the Keychain but not Documents; a write may have failed). A
 * copy of another key is kept in the conflict file first, and stays put if it can't be: it may
 * be newer than SecureStore's (an earlier build saved it where SecureStore refused the write).
 * One that can't be read now may be such a copy: it stays, and the next save looks again.
 */
async function repairFallbackCopy(key: string): Promise<void> {
  if (fallbackCopyKey === key) return;
  const copy = await readKeyCopyState();
  if (!copy.readable) return;
  if (copy.value === key) {
    fallbackCopyKey = key;
    return;
  }
  if (copy.value && !(await keepConflictingKey(copy.value))) return;
  await writeFallbackCopy(key);
}

/**
 * For a wallet loaded with no key: a key SecureStore or the Documents copy holds after all, null
 * when there is none, or `unread` while the copy can't be read, or SecureStore can't and may
 * hold one (iOS before the first unlock). A key made meanwhile could be saved over it. Each
 * answer comes from one read: storage may start to work between two.
 */
export function findMissedCreditKey(): Promise<string | null | 'unread'> {
  return runWalletSerialized(async () => {
    const key = await readCreditKey();
    if (key) return key;
    const copy = await readKeyCopyState();
    if (!copy.readable) return 'unread';
    if (copy.value) return copy.value;
    const secure = await readSecureKey();
    if (secure.readable) return secure.key;
    return (await secureKeyMayBeHeld()) ? 'unread' : null;
  });
}

export function savePersistedCreditKey(creditKey: string): Promise<void> {
  return runWalletSerialized(() => writeCreditKey(creditKey));
}

async function writeCreditKey(creditKey: string): Promise<void> {
  const valid = normalizeCreditKey(creditKey);
  if (!valid) {
    throw new Error('Cannot save an invalid recovery key.');
  }
  persistedCreditKey = undefined;
  fallbackCopyKey = undefined;
  await settleSecureKeyMark();
  if (await writeSecureKey(valid)) await writeFallbackCopy(valid);
  else fallbackCopyKey = valid;
  persistedCreditKey = valid;
}

/**
 * True once SecureStore holds `valid`; false once the Documents copy alone holds it, safely
 * (`writeFallbackOnlyKey`). Throws when neither could be done.
 */
async function writeSecureKey(valid: string): Promise<boolean> {
  const mayBeHeld = await secureKeyMayBeHeld();
  // Marked before the write, so a kill right after it still leaves the mark.
  if (!mayBeHeld) await setSecureKeyMark(true);
  try {
    await SecureStore.setItemAsync(NOTES_CREDIT_KEY_STORAGE_KEY, valid, {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
    });
    return true;
  } catch (secureErr) {
    // A refused write leaves SecureStore as it was: empty, when it was not marked.
    if (!mayBeHeld) await setSecureKeyMark(false).catch(() => {});
    await writeFallbackOnlyKey(valid, secureErr);
    return false;
  }
}

/** SecureStore holds the key: the Documents copy beside it is best effort, retried at the next save. */
async function writeFallbackCopy(valid: string): Promise<void> {
  try {
    await writeKeyCopy(valid);
    fallbackCopyKey = valid;
  } catch {
    fallbackCopyKey = undefined;
    // Another key's copy would load at a launch that can't read SecureStore; this key's stays,
    // and so does one that can't be read now.
    const copy = await readKeyCopyState();
    if (copy.readable && copy.value !== valid) removeKeyCopyQuietly();
  }
}

function removeKeyCopyQuietly(): void {
  try {
    removeKeyCopy();
  } catch {
    // A copy left behind is written again at the next save.
  }
}

/**
 * SecureStore refused the write. The Documents copy alone then holds the key, but only where
 * SecureStore can't shadow it at the next launch; otherwise the copy before it (read as a
 * launch reads it, so also one a cut replace left aside) is put back and this throws.
 */
async function writeFallbackOnlyKey(valid: string, secureErr: unknown): Promise<void> {
  const previous = await readKeyCopy();
  await writeKeyCopy(valid);
  if (await secureStoreCannotShadow(valid)) return;
  await restoreKeyCopy(previous);
  throw asError(secureErr, 'Could not overwrite recovery key in SecureStore.');
}

/** Puts back the Documents copy a refused save replaced (`previous`, or none); best effort. */
async function restoreKeyCopy(previous: string | null): Promise<void> {
  try {
    if (previous) await writeKeyCopy(previous);
    else removeKeyCopy();
  } catch {
    // Best-effort rollback
  }
}

/**
 * True when SecureStore can't shadow `valid` at the next launch: it holds `valid` (kept: it
 * may be the only other copy), holds nothing, or can't be read and never held a key. A
 * different key, or an unreadable store that may hold one, must be deleted first.
 */
async function secureStoreCannotShadow(valid: string): Promise<boolean> {
  const secure = await readSecureKey();
  if (secure.readable) await noteSecureKeyRead(secure.key !== null);
  if (secure.readable && (secure.key === null || secure.key === valid)) return true;
  if (!secure.readable && !(await secureKeyMayBeHeld())) return true;
  return deleteSecureKey().then(
    () => true,
    () => false
  );
}

export function clearPersistedCreditKey(): Promise<void> {
  return runWalletSerialized(removeCreditKey);
}

/**
 * Removes the key: from SecureStore first, and from Documents only once SecureStore is known
 * not to hold one, so a failed removal leaves both copies as they were. The copy a cut replace
 * left aside goes too, or a later read would use it, and any temp file with it.
 */
async function removeCreditKey(): Promise<void> {
  persistedCreditKey = undefined;
  fallbackCopyKey = undefined;
  await settleSecureKeyMark();
  await clearSecureKey();
  removeKeyCopy();
  persistedCreditKey = null;
  fallbackCopyKey = null;
}

/** Empties SecureStore: deleted, read empty, or unreadable and never held a key. Throws otherwise. */
async function clearSecureKey(): Promise<void> {
  let deleteErr: unknown;
  try {
    return await deleteSecureKey();
  } catch (err) {
    deleteErr = err;
  }
  const secure = await readSecureKey();
  if (secure.readable) await noteSecureKeyRead(secure.key !== null);
  const empty = secure.readable ? secure.key === null : !(await secureKeyMayBeHeld());
  if (!empty) throw asError(deleteErr, 'Could not remove recovery key from SecureStore.');
}

/** The stored price list over the fallback, only when it was saved against the current schedule. */
function storedPricing(meta: {
  pricing?: Partial<NotesPricingInfo>;
  pricingVersion?: number;
}): NotesPricingInfo {
  const current = meta.pricingVersion === NOTES_PRICING_VERSION;
  return { ...DEFAULT_NOTES_PRICING, ...(current ? (meta.pricing ?? {}) : {}) };
}

async function readWalletMeta(): Promise<string | null> {
  const db = await getNotesDb();
  const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM notes_kv WHERE key = ?', [
    NOTES_WALLET_META_KEY,
  ]);
  return row?.value ?? null;
}

/** Writes the wallet metadata as given; null deletes it. */
async function writeWalletMeta(value: string | null): Promise<void> {
  const db = await getNotesDb();
  await runSerialized(() =>
    value === null
      ? db.runAsync('DELETE FROM notes_kv WHERE key = ?', [NOTES_WALLET_META_KEY])
      : db.runAsync(UPSERT_KV_SQL, [NOTES_WALLET_META_KEY, value])
  );
}

/**
 * A new key's tagged metadata goes first: a failed metadata write leaves the old key on disk.
 * A failed key write then puts the old metadata back, so the key still in use keeps its
 * cached balance. The mark is settled before the new row can count as an earlier key's trace.
 */
async function saveWalletWithNewKey(meta: string, creditKey: string): Promise<void> {
  await settleSecureKeyMark();
  const previousMeta = await readWalletMeta();
  await writeWalletMeta(meta);
  try {
    await writeCreditKey(creditKey);
  } catch (err) {
    await writeWalletMeta(previousMeta).catch(() => {});
    throw err;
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

  async upsertNote(note: EpisodeNote, others?: readonly EpisodeNote[], skipMarkdown = false): Promise<EpisodeNote> {

    // Preserve a foldered path written by background migration while this note was in memory.
    const existingRow = await NotesStorage.getNoteById(note.episodeKey);
    let noteToPersist = withNotePrivacy(note, null, undefined, existingRow ?? undefined);
    if (
      existingRow?.localMdFilename &&
      splitNotePath(existingRow.localMdFilename).folder &&
      (!note.localMdFilename || !splitNotePath(note.localMdFilename).folder)
    ) {
      noteToPersist = { ...noteToPersist, localMdFilename: existingRow.localMdFilename };
    }

    // Permanently save Markdown `.md` file whenever a note is ready
    if (noteToPersist.status === 'ready' && !skipMarkdown) {
      try {
        const peerNotes =
          others ?? (noteToPersist.localMdFilename ? undefined : await NotesStorage.loadAllNotes());
        // A failed read must not erase My Notes or its privacy facts from the file.
        const personal = await NotesStorage.getPersonalNoteByKey(noteToPersist.episodeKey);
        noteToPersist = withNotePrivacy(noteToPersist, personal);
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
      await deleteNoteMarkdownFile(existing.localMdFilename, existing.episodeKey);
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

  async deletePersonalNote(episodeKey: string, rememberPrivate: boolean): Promise<void> {
    await runSerialized(async () => {
      const db = await getNotesDb();
      if (rememberPrivate) {
        await db.runAsync('UPDATE episode_notes SET is_private_feed = 1 WHERE episode_key = ?', [episodeKey]);
      }
      await deletePersonalNoteRow(db, episodeKey);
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
    // Read together, in the wallet queue: never halfway through a save.
    const { creditKey, metaValue } = await runWalletSerialized(async () => ({
      creditKey: await readCreditKey(),
      metaValue: await readWalletMeta(),
    }));
    const meta = safeJsonParse<{
      walletTag?: string | null;
      balanceMicros?: number;
      balanceUsd?: number;
      pricing?: Partial<NotesPricingInfo>;
      pricingVersion?: number;
      lastSyncedAt?: number | null;
    }>(metaValue ?? undefined, {});
    const pricing = storedPricing(meta);

    if (!creditKey) return { ...EMPTY_NOTES_WALLET, pricing };

    // Bind cached balance metadata to the recovery key that produced it so a failed key swap
    // can never display another wallet's balance on restart.
    // Only a row from before tags (no walletTag field) may be any key's; a null tag was saved
    // with no key in use, so its balance and sync time are no key's.
    const loadedTag = archiveWalletTag(creditKey);
    const metaMatchesWallet = meta.walletTag === undefined || meta.walletTag === loadedTag;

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
      pricing,
      lastSyncedAt: metaMatchesWallet ? (meta.lastSyncedAt ?? null) : null,
    };
  },

  /**
   * Saves the wallet, in the wallet queue, so a save never lands after a later one. The key is
   * written only when it changed; a balance update writes the metadata alone (and the Documents
   * copy, only while an earlier write of it failed). A wallet without
   * a key removes the saved one only with `clearKey`, and then removes it first: a failed
   * removal leaves the key and its cached balance as they were.
   */
  saveWalletState(wallet: NotesWalletState, options?: { clearKey?: boolean }): Promise<void> {
    const meta = JSON.stringify({
      walletTag: wallet.creditKey ? archiveWalletTag(wallet.creditKey) : null,
      balanceMicros: Math.max(0, Math.round(wallet.balanceMicros)),
      balanceUsd: Math.max(0, wallet.balanceUsd),
      pricing: wallet.pricing,
      pricingVersion: NOTES_PRICING_VERSION,
      lastSyncedAt: wallet.lastSyncedAt,
    });
    return runWalletSerialized(async () => {
      if (wallet.creditKey && wallet.creditKey !== persistedCreditKey) {
        return saveWalletWithNewKey(meta, wallet.creditKey);
      }
      if (!wallet.creditKey && options?.clearKey === true) {
        await removeCreditKey();
        // Without a key the cached balance is never read: a failed write here loses nothing.
        return writeWalletMeta(meta).catch(() => {});
      }
      await writeWalletMeta(meta);
      // A Documents copy that failed is written again; with both copies whole, no key IO.
      if (wallet.creditKey && fallbackCopyKey !== wallet.creditKey) await repairFallbackCopy(wallet.creditKey);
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

  async loadCachedAdTimestampsSplit(): Promise<CachedAdTimestamps> {
    return selectCachedAdTimestamps(await getNotesDb());
  },

  async saveCachedAdSegments(params: {
    episodeKey?: string;
    audioHash?: string;
    matchType?: 'audioHash' | 'episodeKey';
    adSegments: NoteAdSegment[];
    possibleAdSegments?: NoteAdSegment[];
    durationSec?: number;
    updatedAt?: number;
    /** These times are in use, and the episode is still to be asked for (ADR-061). */
    toRenew?: boolean;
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
    const durationSec =
      typeof params.durationSec === 'number' &&
      Number.isFinite(params.durationSec) &&
      params.durationSec > 0
        ? params.durationSec
        : null;

    await runSerialized(async () => {
      const db = await getNotesDb();
      for (const entry of entries) {
        await upsertAdTimestampsRow(db, {
          ...entry,
          adSegments: normalized,
          possibleAdSegments: normalizedPossible,
          durationSec,
          updatedAt: now,
          toRenew: params.toRenew,
        });
      }
    });
  },

  async deleteEpisodeAdSegments(episodeKey: string): Promise<void> {
    await runSerialized(async () => deleteEpisodeAdTimestampsRow(await getNotesDb(), episodeKey));
  },

  async deleteAlignedDaiRows(episodeKey: string): Promise<void> {
    await runSerialized(async () => deleteAlignedDaiRows(await getNotesDb(), episodeKey));
  },

  async saveOverOtherTrackRow(record: DaiAlignmentRecord, timelineDigest: string): Promise<boolean> {
    return runSerialized(async () => saveOverOtherTrackRow(await getNotesDb(), record, timelineDigest));
  },

  /**
   * The DAI alignment of one downloaded file of an episode (ADR-049), or null. In turn with the
   * writes, as the v2 read: a row deleted just before is never read back.
   */
  async loadDaiAlignment(episodeKey: string, audioHash: string): Promise<DaiAlignmentRecord | null> {
    return runSerialized(async () => selectDaiAlignmentRow(await getNotesDb(), episodeKey, audioHash));
  },

  async saveDaiAlignment(record: DaiAlignmentRecord): Promise<void> {
    await runSerialized(async () => upsertDaiAlignmentRow(await getNotesDb(), record));
  },

  /** The v2 full-track DAI alignment of one downloaded file of an episode (ADR-051), or null. */
  async loadDaiTrackAlignment(episodeKey: string, contentHash: string): Promise<DaiTrackAlignmentRecord | null> {
    return runSerialized(async () => selectDaiTrackAlignmentRow(await getNotesDb(), episodeKey, contentHash));
  },

  async saveDaiTrackAlignment(record: DaiTrackAlignmentRecord): Promise<void> {
    await runSerialized(async () => upsertDaiTrackAlignmentRow(await getNotesDb(), record));
  },

  async countFailedDaiRerun(record: DaiTrackAlignmentRecord, failed: DaiFailedRerun): Promise<void> {
    await runSerialized(async () => countFailedRerun(await getNotesDb(), record, failed, Date.now()));
  },

  /** Every aligned file's ad times (v1 and v2), for the player's maps at launch. */
  async loadSettledDaiAlignments(): Promise<AnyDaiAlignmentRecord[]> {
    return selectAllSettledDaiRows(await getNotesDb());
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

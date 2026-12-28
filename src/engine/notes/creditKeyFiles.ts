/**
 * The recovery key's copy in Documents, and the conflict file beside it.
 *
 * A file here is replaced by moving the old one aside, never by moving over it:
 * expo-file-system's overwrite deletes the destination first, so a kill between its two
 * steps would leave the temp file the only copy. At every step the main file, else the one
 * set aside (`.prev`), holds the last copy whose write completed, or the new one once it is
 * in place. The temp file is never read. A main file that is not whole is part of a copy:
 * Android's move falls back to copy then delete, and a kill can cut the copy.
 */

import { File, Paths } from 'expo-file-system';
import { normalizeCreditKey, NOTES_CREDIT_KEY_STORAGE_KEY } from './notesModel';
import { safeJsonParse } from './noteRows';

const KEY_COPY_NAME = `${NOTES_CREDIT_KEY_STORAGE_KEY}.json`;
/** Keys a launch found in Documents in place of SecureStore's: kept for the listener, never loaded. */
const CONFLICT_COPY_NAME = 'pine_notes_credit_key_conflict_v1.json';
const MAX_CONFLICT_KEYS = 3;
const ASIDE_SUFFIX = '.prev';
const TEMP_SUFFIX = '.tmp';

/** A fresh handle each time: a moved `File` takes its destination's name. */
function documentsFile(name: string): File | null {
  try {
    return new File(Paths.document, name);
  } catch {
    return null;
  }
}

function exists(name: string): boolean {
  try {
    return documentsFile(name)?.exists === true;
  } catch {
    return false;
  }
}

function deleteQuietly(name: string): void {
  try {
    const file = documentsFile(name);
    if (file?.exists) file.delete();
  } catch {
    // ignore
  }
}

/** Moves `from` to `to`, a name that does not exist: a native move never deletes it first. */
async function moveTo(from: string, to: string): Promise<void> {
  const source = documentsFile(from);
  const target = documentsFile(to);
  if (!source || !target) throw new Error('Documents is not available.');
  await source.move(target);
}

/** What a file, or a copy, holds (null: none); not `readable` when it is there but a read failed. */
export type CopyRead<T> = { readable: true; value: T | null } | { readable: false };

async function readText(name: string): Promise<CopyRead<string>> {
  try {
    const file = documentsFile(name);
    return { readable: true, value: file?.exists ? await file.text() : null };
  } catch {
    return { readable: false };
  }
}

/** What a whole copy holds, or null for a file that is not one. */
type Parse<T> = (text: string) => T | null;

async function readWhole<T>(name: string, parse: Parse<T>): Promise<CopyRead<T>> {
  const text = await readText(name);
  return text.readable && text.value !== null ? { readable: true, value: parse(text.value) } : (text as CopyRead<T>);
}

/**
 * The last whole copy: the main file, else the one set aside, which then goes back in place
 * (best effort) over a main file that is only part of a copy. A main file that could not be read
 * may be the last whole copy, so it is never replaced by the one aside. A file that was read but
 * is not whole holds nothing: with no whole one beside it there is no copy, for good.
 */
async function readAside<T>(name: string, parse: Parse<T>): Promise<CopyRead<T>> {
  const main = await readWhole(name, parse);
  if (!main.readable || main.value !== null) return main;
  const aside = await readWhole(name + ASIDE_SUFFIX, parse);
  if (!aside.readable || aside.value === null) return aside;
  deleteQuietly(name);
  await moveTo(name + ASIDE_SUFFIX, name).catch(() => {});
  return aside;
}

async function writeTemp(name: string, text: string): Promise<void> {
  const temp = documentsFile(name + TEMP_SUFFIX);
  if (!temp) throw new Error('Documents is not available.');
  temp.create({ overwrite: true });
  await temp.write(text);
}

/**
 * Replaces `name` with `text`: written to the temp file, the old file moved aside, the temp
 * file moved into place, then the one aside deleted. A failed step puts the old file back.
 */
async function replaceAside<T>(name: string, text: string, parse: Parse<T>): Promise<void> {
  await dropLeftover(name, parse);
  let movingIntoPlace = false;
  try {
    await writeTemp(name, text);
    if (exists(name)) await moveTo(name, name + ASIDE_SUFFIX);
    movingIntoPlace = true;
    await moveTo(name + TEMP_SUFFIX, name);
  } catch (err) {
    await undoReplace(name, movingIntoPlace);
    throw err;
  }
  deleteQuietly(name + ASIDE_SUFFIX);
}

/**
 * Before a replace, a main file and one set aside: only one is the last whole copy. A whole
 * main file is (an earlier replace finished, but was cut before its cleanup): the one aside
 * goes. Otherwise the main file is part of a copy a cut move left, and goes instead.
 */
async function dropLeftover<T>(name: string, parse: Parse<T>): Promise<void> {
  if (!exists(name) || !exists(name + ASIDE_SUFFIX)) return;
  const main = await readWhole(name, parse);
  const mainIsWhole = main.readable && main.value !== null;
  deleteQuietly(mainIsWhole ? name + ASIDE_SUFFIX : name);
}

/**
 * Puts the old file back after a failed replace. Once the old file was aside (or there was
 * none), a main file is the new one: a move into place that copied but could not delete its
 * source (Android's fallback) leaves it there, and it goes first.
 */
async function undoReplace(name: string, movingIntoPlace: boolean): Promise<void> {
  if (movingIntoPlace) await takeOutNewCopy(name);
  if (!exists(name) && exists(name + ASIDE_SUFFIX)) await moveTo(name + ASIDE_SUFFIX, name).catch(() => {});
  deleteQuietly(name + TEMP_SUFFIX);
}

/**
 * Takes a refused new copy out of place. One that can't be deleted gets the old copy's text
 * written over it (none: empty), so the key the caller was refused never stays readable.
 */
async function takeOutNewCopy(name: string): Promise<void> {
  deleteQuietly(name);
  if (!exists(name)) return;
  try {
    const old = await readText(name + ASIDE_SUFFIX);
    await documentsFile(name)?.write((old.readable && old.value) || '');
  } catch {
    // Nothing more to try: the caller is told the replace failed.
  }
}

function keyOfText(text: string): string | null {
  return normalizeCreditKey(safeJsonParse<{ creditKey?: string }>(text, {}).creditKey ?? text);
}

/** The Documents copy: its key, none, or not readable now. */
export function readKeyCopyState(): Promise<CopyRead<string>> {
  return readAside(KEY_COPY_NAME, keyOfText);
}

/** The key the Documents copy holds, or null when there is none or it can't be read. */
export async function readKeyCopy(): Promise<string | null> {
  const copy = await readKeyCopyState();
  return copy.readable ? copy.value : null;
}

/** Replaces the Documents copy with `key`; throws, with the old copy back, when it could not. */
export function writeKeyCopy(key: string): Promise<void> {
  return replaceAside(KEY_COPY_NAME, JSON.stringify({ creditKey: key }), keyOfText);
}

const KEY_COPY_FILES = [KEY_COPY_NAME, KEY_COPY_NAME + ASIDE_SUFFIX, KEY_COPY_NAME + TEMP_SUFFIX];

/** Whether any file of the copy is on disk: a key an earlier build saved left it. */
export function hasKeyCopyFile(): boolean {
  return KEY_COPY_FILES.some(exists);
}

/**
 * Deletes the copy, the one set aside, and a temp file; throws when one stays. The main file
 * goes last: a removal cut before it leaves the key being removed, never an older one set aside.
 */
export function removeKeyCopy(): void {
  deleteQuietly(KEY_COPY_NAME + ASIDE_SUFFIX);
  deleteQuietly(KEY_COPY_NAME + TEMP_SUFFIX);
  if (exists(KEY_COPY_NAME + ASIDE_SUFFIX)) throw new Error('Could not remove fallback recovery key file.');
  deleteQuietly(KEY_COPY_NAME);
  if (hasKeyCopyFile()) throw new Error('Could not remove fallback recovery key file.');
}

function conflictKeysOfText(text: string): string[] | null {
  const parsed = safeJsonParse<{ creditKeys?: unknown } | null>(text, null);
  if (!parsed || !Array.isArray(parsed.creditKeys)) return null;
  return parsed.creditKeys.map((k) => normalizeCreditKey(typeof k === 'string' ? k : null)).filter((k) => k !== null);
}

/** The keys the conflict file keeps, newest first; null when it is there but can't be read. */
async function conflictKeys(): Promise<string[] | null> {
  const keys = await readAside(CONFLICT_COPY_NAME, conflictKeysOfText);
  if (!keys.readable) return null;
  if (keys.value !== null) return keys.value;
  return exists(CONFLICT_COPY_NAME) || exists(CONFLICT_COPY_NAME + ASIDE_SUFFIX) ? null : [];
}

/**
 * Keeps `key` in the conflict file, before its copy is overwritten: the newest first, with the
 * older ones it already kept (three at most). An unreadable file is never replaced, so no key
 * it holds is lost. True once the file holds `key`.
 */
export async function keepConflictingKey(key: string): Promise<boolean> {
  const older = await conflictKeys();
  if (older === null) return false;
  const keys = [key, ...older.filter((k) => k !== key)].slice(0, MAX_CONFLICT_KEYS);
  try {
    await replaceAside(CONFLICT_COPY_NAME, JSON.stringify({ creditKeys: keys }), conflictKeysOfText);
    return true;
  } catch {
    return false;
  }
}

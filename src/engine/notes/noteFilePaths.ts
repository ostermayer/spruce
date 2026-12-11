/**
 * Pure note folder & filename rules and idempotent legacy-to-folder move planner.
 * Zero React Native / Expo imports so every edge case stays Node-testable.
 */

import { feedIdentity } from './archiveLibrary';
import { EpisodeNote } from './notesModel';

export const MAX_SHOW_FOLDER_CHARS = 80;
export const MAX_EPISODE_FILE_CHARS = 100;
export const MAX_SEGMENT_UTF8_BYTES = 180;
export const MAX_STORED_FILE_UTF8_BYTES = 255;
export const UNKNOWN_SHOW_FOLDER = 'Unknown show';

const UNSAFE_PATH_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x7f) bytes += 1;
    else if (cp <= 0x7ff) bytes += 2;
    else if (cp <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

function truncateSafe(text: string, maxChars: number, maxBytes = MAX_SEGMENT_UTF8_BYTES): string {
  let out = '';
  let charCount = 0;
  let byteCount = 0;
  for (const ch of text) {
    if (charCount >= maxChars) break;
    const chBytes = utf8ByteLength(ch);
    if (byteCount + chBytes > maxBytes) break;
    out += ch;
    charCount += 1;
    byteCount += chBytes;
  }
  return out;
}

function cleanSegment(
  raw: string | undefined,
  maxChars: number,
  maxBytes = MAX_SEGMENT_UTF8_BYTES
): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(UNSAFE_PATH_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  let capped = truncateSafe(cleaned, maxChars, maxBytes).replace(/[.\s]+$/g, '');
  if (!capped || capped === '.' || capped === '..') return '';
  if (WINDOWS_RESERVED_NAME.test(capped)) {
    capped = `${capped}_`;
  }
  return capped;
}

/** Filesystem-safe show folder name, capped at 80 chars and never '.' or '..'. */
export function showFolderName(title: string | undefined): string {
  return cleanSegment(title, MAX_SHOW_FOLDER_CHARS) || UNKNOWN_SHOW_FOLDER;
}

function formatIsoDate(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** New folder-scoped Markdown filename: `<YYYY-MM-DD> <episode>.md`. */
export function noteFileName(
  note: Pick<EpisodeNote, 'publishedAt' | 'episodeTitle'> & { episodeKey?: string }
): string {
  const datePart = formatIsoDate(note.publishedAt);
  const titlePart =
    cleanSegment(note.episodeTitle, MAX_EPISODE_FILE_CHARS) ||
    cleanSegment(note.episodeKey?.slice(0, 12), MAX_EPISODE_FILE_CHARS) ||
    'Episode';
  const stem = [datePart, titlePart].filter(Boolean).join(' ');
  return `${stem}.md`;
}

/** Combines a sanitized show folder and filename into a relative path under `pine_notes/`. */
export function relativeNotePath(folder: string, file: string): string {
  return `${folder}/${file}`;
}

function isSafeStoredSegment(seg: string): boolean {
  if (!seg || seg === '.' || seg === '..') return false;
  if (seg.includes('/') || seg.includes('\\')) return false;
  if (/[\u0000-\u001f\u007f]/.test(seg)) return false;
  return true;
}

/**
 * Splits a stored `localMdFilename` into `{ folder?, file }`. Flat legacy names omit `folder`.
 * Rejects path traversal segments (`..`, `.`, nested slashes, backslashes) so reads/deletes
 * never escape `Documents/pine_notes/`.
 */
export function splitNotePath(stored: string): { folder?: string; file: string } {
  const normalized = stored.replace(/^\/+|\/+$/g, '');
  const parts = normalized.split('/');
  if (parts.length === 2 && isSafeStoredSegment(parts[0]) && isSafeStoredSegment(parts[1])) {
    return { folder: parts[0], file: parts[1] };
  }
  if (parts.length === 1 && isSafeStoredSegment(parts[0])) {
    return { file: parts[0] };
  }
  // Sanitize unsafe/multi-segment fallback without truncating below APFS's 255-byte limit.
  const safeFlat = cleanSegment(
    parts[parts.length - 1] ?? stored,
    MAX_STORED_FILE_UTF8_BYTES,
    MAX_STORED_FILE_UTF8_BYTES
  );
  return { file: safeFlat || 'note.md' };
}

function noteShowIdentity(note: Pick<EpisodeNote, 'feedUrl' | 'podcastTitle'>): string {
  const feed = feedIdentity(note.feedUrl);
  if (feed) return `feed:${feed}`;
  return `title:${showFolderName(note.podcastTitle).toLowerCase()}`;
}

function suffixedFolder(base: string, index: number): string {
  const suffix = ` (${index})`;
  const stem = truncateSafe(
    base,
    MAX_SHOW_FOLDER_CHARS - suffix.length,
    MAX_SEGMENT_UTF8_BYTES - suffix.length
  ).replace(/[.\s]+$/g, '');
  return `${stem || UNKNOWN_SHOW_FOLDER}${suffix}`;
}

/**
 * Picks the disk folder for a note: reuses an existing folder for the same feed identity,
 * otherwise uses `showFolderName` and appends ` (2)`, ` (3)` if a different feed owns that name.
 */
export function folderForNewNote(note: EpisodeNote, others: readonly EpisodeNote[]): string {
  const myId = noteShowIdentity(note);
  const myFeed = feedIdentity(note.feedUrl);
  const folderOwners = new Map<string, Set<string>>();

  for (const other of others) {
    if (!other.localMdFilename) continue;
    const { folder } = splitNotePath(other.localMdFilename);
    if (!folder) continue;
    if (myFeed && feedIdentity(other.feedUrl) === myFeed) {
      return folder;
    }
    const key = folder.toLowerCase();
    const owners = folderOwners.get(key) ?? new Set<string>();
    owners.add(noteShowIdentity(other));
    folderOwners.set(key, owners);
  }

  const base = showFolderName(note.podcastTitle);
  const isAvailable = (candidate: string): boolean => {
    const owners = folderOwners.get(candidate.toLowerCase());
    if (!owners || owners.size === 0) return true;
    return owners.size === 1 && owners.has(myId);
  };

  if (isAvailable(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = suffixedFolder(base, n);
    if (isAvailable(candidate)) return candidate;
  }
}

export interface NoteFileMove {
  episodeKey: string;
  from: string;
  to: string;
}

function uniqueFileInFolder(
  folder: string,
  baseFile: string,
  usedPathsLower: Set<string>
): string {
  const initial = relativeNotePath(folder, baseFile);
  if (!usedPathsLower.has(initial.toLowerCase())) return initial;
  const stem = baseFile.replace(/\.md$/i, '');
  for (let n = 2; ; n++) {
    const candidate = relativeNotePath(folder, `${stem} (${n}).md`);
    if (!usedPathsLower.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * Plans one-time moves for legacy flat `.md` files into show folders.
 * Idempotent: already-foldered notes are untouched, and a half-applied plan resumes cleanly.
 */
export function planNoteFileMoves(notes: readonly EpisodeNote[]): NoteFileMove[] {
  const usedPathsLower = new Set<string>();
  const virtualNotes: EpisodeNote[] = [];

  for (const note of notes) {
    if (!note.localMdFilename) continue;
    const { folder } = splitNotePath(note.localMdFilename);
    if (folder) {
      usedPathsLower.add(note.localMdFilename.toLowerCase());
      virtualNotes.push(note);
    }
  }

  const moves: NoteFileMove[] = [];
  for (const note of notes) {
    if (!note.localMdFilename) continue;
    const { folder } = splitNotePath(note.localMdFilename);
    if (folder) continue;

    const targetFolder = folderForNewNote(note, virtualNotes);
    const targetPath = uniqueFileInFolder(targetFolder, noteFileName(note), usedPathsLower);
    usedPathsLower.add(targetPath.toLowerCase());
    virtualNotes.push({ ...note, localMdFilename: targetPath });
    moves.push({
      episodeKey: note.episodeKey,
      from: note.localMdFilename,
      to: targetPath,
    });
  }
  return moves;
}

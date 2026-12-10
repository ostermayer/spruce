/**
 * Pure note folder & filename rules and idempotent legacy-to-folder move planner.
 * Zero React Native / Expo imports so every edge case stays Node-testable.
 */

import { feedIdentity } from './archiveLibrary';
import { EpisodeNote } from './notesModel';

export const MAX_SHOW_FOLDER_CHARS = 80;
export const MAX_EPISODE_FILE_CHARS = 100;
export const UNKNOWN_SHOW_FOLDER = 'Unknown show';

// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;

function truncateCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : text;
}

function cleanSegment(raw: string | undefined, maxChars: number): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(UNSAFE_PATH_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  const capped = truncateCodePoints(cleaned, maxChars).replace(/[.\s]+$/g, '');
  if (!capped || capped === '.' || capped === '..') return '';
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

/** Splits a stored `localMdFilename` into `{ folder?, file }`. Flat legacy names omit `folder`. */
export function splitNotePath(stored: string): { folder?: string; file: string } {
  const normalized = stored.replace(/^\/+|\/+$/g, '');
  const slashIdx = normalized.indexOf('/');
  if (slashIdx <= 0) return { file: normalized };
  return {
    folder: normalized.slice(0, slashIdx),
    file: normalized.slice(slashIdx + 1),
  };
}

function noteShowIdentity(note: Pick<EpisodeNote, 'feedUrl' | 'podcastTitle'>): string {
  const feed = feedIdentity(note.feedUrl);
  if (feed) return `feed:${feed}`;
  return `title:${showFolderName(note.podcastTitle).toLowerCase()}`;
}

function suffixedFolder(base: string, index: number): string {
  const suffix = ` (${index})`;
  const stem = truncateCodePoints(base, MAX_SHOW_FOLDER_CHARS - suffix.length).replace(/[.\s]+$/g, '');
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

import * as Crypto from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import type { Chapter } from '../../models/types';
import type { ChapterPicture, Id3Chapter } from '../parser/id3Chapters';
import { CHAPTER_IMAGE_MARKER } from '../parser/chapterSource';

const CACHE_FOLDER = 'chapter-images';
// Saved instead of a path: iOS can move the app's container, and with it the cache.
const MARKED_NAME = new RegExp('^' + CHAPTER_IMAGE_MARKER + '([0-9a-f]{64}\\.(?:jpg|png))$');
const writes = new Map<string, Promise<void>>();

const cacheFolder = () => new Directory(Paths.cache, CACHE_FOLDER);

function markedFile(uri?: string): File | undefined {
  const name = uri ? MARKED_NAME.exec(uri)?.[1] : undefined;
  return name ? new File(cacheFolder(), name) : undefined;
}

/** Where a saved chapter picture lives now; any other image URL is returned as it is. */
export function resolveChapterImageUri(uri?: string): string | undefined {
  try {
    return markedFile(uri)?.uri ?? uri;
  } catch {
    return undefined;
  }
}

export function isChapterImageMissing(uri?: string): boolean {
  try {
    const file = markedFile(uri);
    return file ? !file.exists : false;
  } catch {
    return true;
  }
}

async function writeImage(name: string, bytes: Uint8Array): Promise<void> {
  const directory = cacheFolder();
  const file = new File(directory, name);
  if (file.exists && file.size === bytes.length) return;
  directory.create({ idempotent: true, intermediates: true });
  // A reader of a previously evicted URI must never see a partially written image.
  const pending = new File(directory, name + '.part');
  pending.create({ overwrite: true });
  try {
    await pending.write(bytes);
    await pending.move(file, { overwrite: true });
  } catch (error) {
    if (pending.exists) pending.delete();
    throw error;
  }
}

/**
 * The picture's marker. It is kept even when the write fails (a full cache): the picture then
 * counts as missing, and a later read of the same file writes it again.
 */
async function cacheImage(picture: ChapterPicture): Promise<string> {
  // Give the native modules just the image, even for a view into a much larger tag.
  const bytes = new Uint8Array(picture.bytes);
  const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes);
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  const name = hex + '.' + picture.extension;
  const write = writes.get(name) ?? writeImage(name, bytes).finally(() => writes.delete(name));
  writes.set(name, write);
  await write.catch(() => {});
  return CHAPTER_IMAGE_MARKER + name;
}

// Process one picture at a time and never put the tag's bytes into Zustand or SQLite.
export async function cacheChapterImages(parsed: Id3Chapter[]): Promise<Chapter[]> {
  const chapters: Chapter[] = [];
  for (const { picture, ...chapter } of parsed) {
    if (picture) {
      try {
        chapter.imageUrl = await cacheImage(picture);
      } catch {
        // A picture that cannot even be hashed must not hide the title, link or times.
      }
    }
    chapters.push(chapter);
  }
  return chapters;
}

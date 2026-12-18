import * as Crypto from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import type { Chapter } from '../../models/types';
import type { ChapterPicture, Id3Chapter } from '../parser/id3Chapters';

const CACHE_FOLDER = 'chapter-images';
const writes = new Map<string, Promise<string>>();

export function isChapterImageMissing(uri?: string): boolean {
  if (!uri?.startsWith('file://') || !uri.includes('/' + CACHE_FOLDER + '/')) return false;
  try {
    return !new File(uri).exists;
  } catch {
    return true;
  }
}

async function writeImage(name: string, bytes: Uint8Array): Promise<string> {
  const directory = new Directory(Paths.cache, CACHE_FOLDER);
  const file = new File(directory, name);
  if (file.exists && file.size === bytes.length) return file.uri;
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
  return file.uri;
}

async function cacheImage(picture: ChapterPicture): Promise<string> {
  // Give the native modules just the image, even for a view into a much larger tag.
  const bytes = new Uint8Array(picture.bytes);
  const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes);
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  const name = hex + '.' + picture.extension;
  const active = writes.get(name);
  if (active) return active;
  const write = writeImage(name, bytes).finally(() => writes.delete(name));
  writes.set(name, write);
  return write;
}

// Process one picture at a time and never put the tag's bytes into Zustand or SQLite.
export async function cacheChapterImages(parsed: Id3Chapter[]): Promise<Chapter[]> {
  const chapters: Chapter[] = [];
  for (const { picture, ...chapter } of parsed) {
    if (picture) {
      try {
        chapter.imageUrl = await cacheImage(picture);
      } catch {
        // A full cache must not hide the title, link or chapter times.
      }
    }
    chapters.push(chapter);
  }
  return chapters;
}

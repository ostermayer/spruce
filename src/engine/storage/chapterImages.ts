import * as Crypto from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import type { Chapter, Episode } from '../../models/types';
import type { ChapterPicture, Id3Chapter } from '../parser/id3Chapters';
import { CHAPTER_IMAGE_MARKER } from '../parser/chapterSource';
import { markedChapterImageName, referencedChapterImageNames, selectStaleChapterImageFiles } from './chapterImageCleanup';

const CACHE_FOLDER = 'chapter-images';
const writes = new Map<string, Promise<void>>();
// Each read holds its own names through publication, even when two episodes share a picture.
const activeReads = new Set<Set<string>>();

export function releaseChapterImages(held: Set<string>) {
  activeReads.delete(held);
}

const cacheFolder = () => new Directory(Paths.cache, CACHE_FOLDER);

function markedFile(uri?: string): File | undefined {
  const name = markedChapterImageName(uri);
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
async function cacheImage(picture: ChapterPicture, held?: Set<string>): Promise<string> {
  // Give the native modules just the image, even for a view into a much larger tag.
  const bytes = new Uint8Array(picture.bytes);
  const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes);
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  const name = hex + '.' + picture.extension;
  held?.add(name);
  const write = writes.get(name) ?? writeImage(name, bytes).finally(() => writes.delete(name));
  writes.set(name, write);
  await write.catch(() => {});
  return CHAPTER_IMAGE_MARKER + name;
}

// Process one picture at a time and never put the tag's bytes into Zustand or SQLite.
export async function cacheChapterImages(parsed: Id3Chapter[], held?: Set<string>): Promise<Chapter[]> {
  if (held) activeReads.add(held);
  const chapters: Chapter[] = [];
  for (const { picture, ...chapter } of parsed) {
    if (picture) {
      try {
        chapter.imageUrl = await cacheImage(picture, held);
      } catch {
        // A picture that cannot even be hashed must not hide the title, link or times.
      }
    }
    chapters.push(chapter);
  }
  return chapters;
}

/**
 * Startup maintenance: deletes saved pictures no episode's chapters name anymore (their import,
 * download or show was deleted) and `.part` files a killed write left. A picture an episode names
 * always stays, and a failure never breaks the startup path that runs this.
 */
export async function sweepUnusedChapterImages(
  episodes: readonly Pick<Episode, 'chapters'>[]
): Promise<void> {
  try {
    const directory = cacheFolder();
    if (!directory.exists) return;
    const entries = directory.list().filter((entry): entry is File => entry instanceof File);
    const protectedNames = new Set(writes.keys());
    for (const held of activeReads) for (const name of held) protectedNames.add(name);
    const stale = selectStaleChapterImageFiles(
      entries.map((file) => file.name),
      referencedChapterImageNames(episodes),
      protectedNames
    );
    for (const name of stale) {
      try {
        new File(directory, name).delete();
      } catch {
        // A read may have saved the picture again this moment; the next sweep takes it.
      }
    }
  } catch {
    // Maintenance must never break startup.
  }
}

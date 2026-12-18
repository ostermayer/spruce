import type { Id3Tag } from './id3Chapters';
import { ID3_BYTE_LIMIT, ID3_HEADER_BYTES, id3TagByteLength, parseId3Tag } from './id3Chapters';

const LOCAL_URI = /^(?:file:\/\/|content:\/\/|\/)/i;

type Handle = {
  offset: number | null;
  readBytes: (length: number) => Promise<Uint8Array>;
  close: () => void;
};

// Delay the single bounded allocation until the first ten bytes identify an ID3 tag.
class Prefix {
  private data = new Uint8Array(ID3_HEADER_BYTES);
  length = 0;

  get remaining() {
    return this.data.length - this.length;
  }

  append(chunk: Uint8Array) {
    const count = Math.min(chunk.length, this.remaining);
    this.data.set(chunk.subarray(0, count), this.length);
    this.length += count;
    if (this.remaining || this.length !== ID3_HEADER_BYTES) return;
    const size = id3TagByteLength(this.data);
    if (!size || size <= ID3_HEADER_BYTES) return;
    const full = new Uint8Array(Math.min(size, ID3_BYTE_LIMIT));
    full.set(this.data);
    this.data = full;
    if (chunk.length > count) this.append(chunk.subarray(count));
  }

  /** A tag cut by the byte limit or the end of the file parses as incomplete. */
  tag(): Id3Tag {
    return parseId3Tag(this.data.subarray(0, this.length));
  }
}

/**
 * Chapters from a download or an imported file. Spruce reads no chapters from a stream: two
 * requests to a dynamic-ad host can return two cuts (ADR-050).
 */
export async function readLocalId3Chapters(uri: string, open: (uri: string) => Handle): Promise<Id3Tag | undefined> {
  if (!LOCAL_URI.test(uri)) return { chapters: [], complete: true };
  let handle: Handle | undefined;
  try {
    handle = open(uri.startsWith('/') ? 'file://' + uri : uri);
    const prefix = new Prefix();
    handle.offset = 0;
    while (prefix.remaining) {
      const bytes = await handle.readBytes(prefix.remaining);
      if (!bytes.length) break;
      prefix.append(bytes);
    }
    return prefix.tag();
  } catch {
    // An inaccessible file tells us nothing about a previously saved chapter list.
    return undefined;
  } finally {
    try { handle?.close(); } catch { /* The file may have been removed. */ }
  }
}

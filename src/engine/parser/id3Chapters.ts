import type { Chapter } from '../../models/types';
import { latin, link, picture, title } from './id3Fields';
import type { ChapterPicture } from './id3Fields';

export const ID3_HEADER_BYTES = 10;
export const ID3_BYTE_LIMIT = 16 * 1024 * 1024;

export type { ChapterPicture };
export type Id3Chapter = Chapter & { picture?: ChapterPicture };
/** `complete` is false when a limit cut the tag short: its list is for display only. */
export type Id3Tag = { chapters: Id3Chapter[]; complete: boolean };

const MAX_CHAPTERS = 500;
// Budgets that bound the work a hostile 16 MiB tag can cause before anything is allocated.
// Frames scanned at every level, nested chapter frames included.
const MAX_SCANNED_FRAMES = 16_384;
const MAX_CHAPTER_FRAMES = 2 * MAX_CHAPTERS;
const MAX_TABLE_ENTRIES = 2 * MAX_CHAPTERS;
const MAX_ELEMENT_ID_BYTES = 64;
const UNKNOWN = 0xffffffff;
const EXTENDED_HEADER = 0x40;
const TAG_UNSYNC = 0x80;
const FOOTER = 0x10;
const TOP_LEVEL = 0x02;
const FRAME_HEADER = 10;
const EXTENDED_HEADER_MIN = 6;
const SIZE_BYTES = 4;
const V3_COMPRESSED_OR_ENCRYPTED = 0xc0;
const V4_COMPRESSED_OR_ENCRYPTED = 0x0c;
const V3_GROUPED = 0x20;
const V4_GROUPED = 0x40;
const V4_UNSYNC = 0x02;
const V4_DATA_LENGTH = 0x01;
const CHAPTER_FIELDS = 16; // Two times and two byte offsets.

function sizeAt(bytes: Uint8Array, offset: number, synchsafe: boolean): number {
  if (offset + SIZE_BYTES > bytes.length) return -1;
  let size = 0;
  for (let i = offset; i < offset + SIZE_BYTES; i++) {
    if (synchsafe && bytes[i] >= 0x80) return -1;
    size = size * (synchsafe ? 128 : 256) + bytes[i];
  }
  return size;
}

function footerSize(header: Uint8Array): number {
  return header[3] === 4 && (header[5] & FOOTER) ? ID3_HEADER_BYTES : 0;
}

export function id3TagByteLength(header: Uint8Array): number | null {
  if (header.length < ID3_HEADER_BYTES || header[0] !== 0x49 || header[1] !== 0x44 ||
      header[2] !== 0x33 || (header[3] !== 3 && header[3] !== 4)) return null;
  const size = sizeAt(header, 6, true);
  return size < 0 ? null : ID3_HEADER_BYTES + size + footerSize(header);
}

function unsync(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  let count = 0;
  for (let i = 0; i < bytes.length; i++) {
    out[count++] = bytes[i];
    if (bytes[i] === 0xff && bytes[i + 1] === 0) i++;
  }
  return out.subarray(0, count);
}

function tagFrames(tag: Uint8Array, total: number, v4: boolean): Uint8Array {
  let body = tag.subarray(ID3_HEADER_BYTES, Math.min(total - footerSize(tag), ID3_BYTE_LIMIT));
  // In 2.3 even frame headers and sizes may have been escaped.
  if (!v4 && (tag[5] & TAG_UNSYNC)) body = unsync(body);
  if (!(tag[5] & EXTENDED_HEADER)) return body;
  const size = sizeAt(body, 0, v4);
  // Only 2.4 includes the size field itself in the extended header size.
  if (size < EXTENDED_HEADER_MIN) return body.subarray(0, 0);
  return body.subarray(v4 ? size : size + SIZE_BYTES);
}

// Only APIC inside a chapter belongs to it. At the tag level it is episode cover art.
function wantedFrame(id: string, scope: 'tag' | 'chapter'): boolean {
  if (scope === 'tag') return id === 'CHAP' || id === 'CTOC';
  return id === 'TIT2' || id === 'APIC' || /^W[A-Z0-9]{3}$/.test(id);
}

/**
 * One budget for the whole tag. A parse that runs out, or that drops a frame it cannot read, is
 * incomplete: a lost chapter could have ended the sponsor chapter before it.
 */
type Work = { frames: number; cut: boolean };

function* frames(bytes: Uint8Array, v4: boolean, scope: 'tag' | 'chapter', work: Work, allUnsynced = false) {
  let offset = 0;
  while (offset + FRAME_HEADER <= bytes.length && bytes[offset]) {
    if (work.frames-- <= 0) {
      work.cut = true;
      return;
    }
    const id = latin(bytes.subarray(offset, offset + 4));
    const length = sizeAt(bytes, offset + 4, v4);
    const flags = bytes[offset + 9];
    offset += FRAME_HEADER;
    if (length < 0 || length > bytes.length - offset) {
      work.cut = true;
      return;
    }
    let data = bytes.subarray(offset, offset + length);
    offset += length;
    if (!wantedFrame(id, scope)) continue;
    if (flags & (v4 ? V4_COMPRESSED_OR_ENCRYPTED : V3_COMPRESSED_OR_ENCRYPTED)) {
      work.cut = true;
      continue;
    }
    if (v4 && (allUnsynced || (flags & V4_UNSYNC))) data = unsync(data);
    if (flags & (v4 ? V4_GROUPED : V3_GROUPED)) data = data.subarray(1);
    if (v4 && (flags & V4_DATA_LENGTH)) data = data.subarray(SIZE_BYTES);
    yield { id, data };
  }
  // Only zero padding may follow the last frame; anything else is a frame we could not read.
  if (offset < bytes.length && bytes[offset] !== 0) work.cut = true;
}

function chapter(key: string, bytes: Uint8Array, v4: boolean, work: Work): Id3Chapter {
  const startMs = sizeAt(bytes, 0, false);
  const end = sizeAt(bytes, 4, false);
  const item: Id3Chapter = { id: 'id3:' + key, startMs, title: '' };
  if (end !== UNKNOWN && end > startMs) item.endMs = end;
  for (const { id, data } of frames(bytes.subarray(CHAPTER_FIELDS), v4, 'chapter', work)) {
    if (id === 'APIC' && !item.picture) {
      const image = picture(data);
      if (image) item.picture = image;
    }
    if (id === 'TIT2' && !item.title) item.title = title(data);
    if (id.startsWith('W') && !item.href) item.href = link(id, data);
  }
  return item;
}

/** The id at `pos`, or nothing when it is unterminated or longer than any real id. */
function elementId(bytes: Uint8Array, pos: number): string | undefined {
  const end = bytes.subarray(pos, pos + MAX_ELEMENT_ID_BYTES + 1).indexOf(0);
  return end < 0 ? undefined : latin(bytes.subarray(pos, pos + end));
}

function children(bytes: Uint8Array, budget: number, work: Work): string[] | undefined {
  if (bytes.length < 2) return;
  const ids: string[] = [];
  let pos = 2;
  if (bytes[1] > budget) work.cut = true;
  for (let i = 0; i < Math.min(bytes[1], budget); i++) {
    const id = elementId(bytes, pos);
    if (id === undefined) return;
    ids.push(id);
    pos += id.length + 1;
  }
  return ids;
}

// A table may follow its chapters. Keep slices until its membership is known.
function indexFrames(body: Uint8Array, v4: boolean, allUnsynced: boolean, work: Work) {
  const items = new Map<string, Uint8Array>();
  const tables = new Map<string, string[]>();
  let root: string | undefined;
  let entries = 0;
  let count = 0;
  for (const { id, data } of frames(body, v4, 'tag', work, allUnsynced)) {
    if (++count > MAX_CHAPTER_FRAMES) {
      work.cut = true;
      break;
    }
    const key = elementId(data, 0);
    const rest = key ? data.subarray(key.length + 1) : data;
    if (id === 'CHAP') {
      if (key && !items.has(key) && rest.length >= CHAPTER_FIELDS && sizeAt(rest, 0, false) !== UNKNOWN) {
        items.set(key, rest);
      } else {
        work.cut = true;
      }
      continue;
    }
    const ids = key && !tables.has(key) ? children(rest, MAX_TABLE_ENTRIES - entries, work) : undefined;
    if (!key || !ids) {
      work.cut = true;
      continue;
    }
    entries += ids.length;
    tables.set(key, ids);
    if (rest[0] & TOP_LEVEL) root ??= key;
  }
  return { items, tables, root };
}

function orderedIds({ items, tables, root }: ReturnType<typeof indexFrames>): Iterable<string> {
  if (!root) return items.keys();
  // Flatten nested tables without recursion, even if two refer to each other.
  const stack = [root];
  const seen = new Set<string>();
  const result: string[] = [];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const ids = tables.get(id);
    if (ids) stack.push(...ids.slice().reverse());
    else if (items.has(id)) result.push(id);
  }
  return result;
}

// The last kept chapter ends where the next indexed one starts, never at the file's end.
function chapterList(ids: string[], index: ReturnType<typeof indexFrames>, v4: boolean, work: Work) {
  const start = (id: string) => sizeAt(index.items.get(id)!, 0, false);
  const chapters: Id3Chapter[] = [];
  for (const id of ids) {
    const previous = chapters[chapters.length - 1];
    if (chapters.length === MAX_CHAPTERS || work.frames <= 0) {
      work.cut = true;
      if (previous && previous.endMs === undefined) previous.endMs = start(id);
      break;
    }
    const item = chapter(id, index.items.get(id)!, v4, work);
    if (!item.title) item.title = 'Chapter ' + (chapters.length + 1);
    if (previous && previous.endMs === undefined) previous.endMs = item.startMs;
    chapters.push(item);
  }
  return chapters;
}

export function parseId3Tag(tag: Uint8Array): Id3Tag {
  try {
    const total = id3TagByteLength(tag);
    if (!total) return { chapters: [], complete: true };
    const v4 = tag[3] === 4;
    const work: Work = { frames: MAX_SCANNED_FRAMES, cut: tag.length < total };
    const index = indexFrames(tagFrames(tag, total, v4), v4, Boolean(tag[5] & TAG_UNSYNC), work);
    const ids = Array.from(orderedIds(index));
    // A stable sort keeps table order at equal timestamps.
    const start = (id: string) => sizeAt(index.items.get(id)!, 0, false);
    ids.sort((a, b) => start(a) - start(b));
    const chapters = chapterList(ids, index, v4, work);
    return { chapters, complete: !work.cut };
  } catch {
    return { chapters: [], complete: false };
  }
}

export const parseId3Chapters = (tag: Uint8Array): Id3Chapter[] => parseId3Tag(tag).chapters;

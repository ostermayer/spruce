import type { Chapter } from '../../models/types';

export const ID3_HEADER_BYTES = 10;
export const ID3_BYTE_LIMIT = 16 * 1024 * 1024;
const IMAGE_BYTE_LIMIT = 2 * 1024 * 1024;
const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Views into the tag live only until the cache has replaced them with file URIs.
export type ChapterPicture = { extension: 'jpg' | 'png'; bytes: Uint8Array };
export type Id3Chapter = Chapter & { picture?: ChapterPicture };

const MAX_CHAPTERS = 500;
// Budgets that bound the work a hostile 16 MiB tag can cause before anything is allocated.
const MAX_SCANNED_FRAMES = 4096;
const MAX_CHAPTER_FRAMES = 2 * MAX_CHAPTERS;
const MAX_TABLE_ENTRIES = 2 * MAX_CHAPTERS;
const MAX_ELEMENT_ID_BYTES = 64;
const MAX_TITLE_CHARS = 300;
// Four UTF-8 bytes per character, and room for a UTF-16 BOM.
const MAX_TITLE_BYTES = MAX_TITLE_CHARS * 4 + 2;
const MAX_URL_BYTES = 2048;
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
const TEXT_CHUNK = 4096;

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

function* frames(bytes: Uint8Array, v4: boolean, scope: 'tag' | 'chapter', allUnsynced = false) {
  let offset = 0;
  for (let scanned = 0; scanned < MAX_SCANNED_FRAMES; scanned++) {
    if (offset + FRAME_HEADER > bytes.length || !bytes[offset]) break;
    const id = latin(bytes.subarray(offset, offset + 4));
    const length = sizeAt(bytes, offset + 4, v4);
    const flags = bytes[offset + 9];
    offset += FRAME_HEADER;
    if (length < 0 || length > bytes.length - offset) break;
    let data = bytes.subarray(offset, offset + length);
    offset += length;
    if (flags & (v4 ? V4_COMPRESSED_OR_ENCRYPTED : V3_COMPRESSED_OR_ENCRYPTED)) continue;
    if (!wantedFrame(id, scope)) continue;
    if (v4 && (allUnsynced || (flags & V4_UNSYNC))) data = unsync(data);
    if (flags & (v4 ? V4_GROUPED : V3_GROUPED)) data = data.subarray(1);
    if (v4 && (flags & V4_DATA_LENGTH)) data = data.subarray(SIZE_BYTES);
    yield { id, data };
  }
}

// Only UTF-8 is needed from the native TextDecoder. Latin-1 must preserve each byte.
function latin(bytes: Uint8Array): string {
  let result = '';
  for (let i = 0; i < bytes.length; i += TEXT_CHUNK) {
    result += String.fromCharCode(...bytes.subarray(i, i + TEXT_CHUNK));
  }
  return result;
}

function utf16(bytes: Uint8Array, bom: boolean): string {
  const little = bom && bytes[0] === 0xff && bytes[1] === 0xfe;
  const skip = little || (bytes[0] === 0xfe && bytes[1] === 0xff);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let result = '';
  for (let i = skip ? 2 : 0; i + 1 < bytes.length; i += 2) {
    result += String.fromCharCode(view.getUint16(i, little));
  }
  return result;
}

const textStep = (encoding: number) => (encoding === 1 || encoding === 2 ? 2 : 1);

// UTF-16 terminators must align with the first code unit, including any BOM.
function terminator(data: Uint8Array, start: number): number {
  const step = textStep(data[0]);
  let i = start;
  while (i < data.length && (data[i] || (step === 2 && data[i + 1]))) i += step;
  return i;
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : Array.from(text).slice(0, limit).join('');
}

// A v2.4 title can hold several strings; the chapter's title is the first.
function title(data: Uint8Array): string {
  const head = data.subarray(0, 1 + MAX_TITLE_BYTES);
  const bytes = head.subarray(1, terminator(head, 1));
  let text = '';
  switch (data[0]) {
    case 0: text = latin(bytes); break;
    case 1: text = utf16(bytes, true); break;
    case 2: text = utf16(bytes, false); break;
    case 3: text = new TextDecoder().decode(bytes); break;
  }
  return clip(text.trim(), MAX_TITLE_CHARS).trim();
}

function afterDescription(data: Uint8Array, start: number): Uint8Array {
  return data.subarray(terminator(data, start) + textStep(data[0]));
}

function picture(data: Uint8Array): ChapterPicture | undefined {
  const mimeEnd = data.indexOf(0, 1);
  if (data[0] > 3 || mimeEnd < 0) return;
  // Skip the MIME terminator and picture type. Encoders can mislabel the payload.
  const bytes = afterDescription(data, mimeEnd + 2);
  if (bytes.length > IMAGE_BYTE_LIMIT) return;
  if (JPEG.every((b, i) => bytes[i] === b)) return { extension: 'jpg', bytes };
  if (PNG.every((b, i) => bytes[i] === b)) return { extension: 'png', bytes };
}

function link(id: string, data: Uint8Array): string | undefined {
  // WXXX encodes its description like TIT2, but its URL is always Latin-1.
  if (id === 'WXXX') data = afterDescription(data, 1);
  const end = data.subarray(0, MAX_URL_BYTES + 1).indexOf(0);
  const raw = end < 0 ? data : data.subarray(0, end);
  if (raw.length > MAX_URL_BYTES) return;
  const url = latin(raw).trim();
  if (!/^https?:\/\//i.test(url)) return;
  try {
    if (new URL(url).hostname) return url;
  } catch { /* A malformed link should not hide the chapter. */ }
}

function chapter(key: string, bytes: Uint8Array, v4: boolean): Id3Chapter {
  const startMs = sizeAt(bytes, 0, false);
  const end = sizeAt(bytes, 4, false);
  const item: Id3Chapter = { id: 'id3:' + key, startMs, title: '' };
  if (end !== UNKNOWN && end > startMs) item.endMs = end;
  for (const { id, data } of frames(bytes.subarray(CHAPTER_FIELDS), v4, 'chapter')) {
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

function children(bytes: Uint8Array, budget: number): string[] | undefined {
  if (bytes.length < 2) return;
  const ids: string[] = [];
  let pos = 2;
  for (let i = 0; i < Math.min(bytes[1], budget); i++) {
    const id = elementId(bytes, pos);
    if (id === undefined) return;
    ids.push(id);
    pos += id.length + 1;
  }
  return ids;
}

// A table may follow its chapters. Keep slices until its membership is known.
function indexFrames(body: Uint8Array, v4: boolean, allUnsynced: boolean) {
  const items = new Map<string, Uint8Array>();
  const tables = new Map<string, string[]>();
  let root: string | undefined;
  let entries = 0;
  let count = 0;
  for (const { id, data } of frames(body, v4, 'tag', allUnsynced)) {
    if (++count > MAX_CHAPTER_FRAMES) break;
    const key = elementId(data, 0);
    if (!key) continue;
    const rest = data.subarray(key.length + 1);
    if (id === 'CHAP') {
      if (!items.has(key) && rest.length >= CHAPTER_FIELDS && sizeAt(rest, 0, false) !== UNKNOWN) {
        items.set(key, rest);
      }
      continue;
    }
    const ids = tables.has(key) ? undefined : children(rest, MAX_TABLE_ENTRIES - entries);
    if (!ids) continue;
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

export function parseId3Chapters(tag: Uint8Array): Id3Chapter[] {
  try {
    const total = id3TagByteLength(tag);
    if (!total) return [];
    const v4 = tag[3] === 4;
    const index = indexFrames(tagFrames(tag, total, v4), v4, Boolean(tag[5] & TAG_UNSYNC));
    const ids = Array.from(orderedIds(index));
    // A stable sort keeps table order at equal timestamps.
    const start = (id: string) => sizeAt(index.items.get(id)!, 0, false);
    ids.sort((a, b) => start(a) - start(b));
    const chapters: Id3Chapter[] = [];
    for (const id of ids.slice(0, MAX_CHAPTERS)) {
      const item = chapter(id, index.items.get(id)!, v4);
      if (!item.title) item.title = 'Chapter ' + (chapters.length + 1);
      const previous = chapters[chapters.length - 1];
      if (previous && previous.endMs === undefined) previous.endMs = item.startMs;
      chapters.push(item);
    }
    return chapters;
  } catch {
    return [];
  }
}

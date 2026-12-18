/**
 * Decoding of the fields inside a chapter's frames: titles, links and pictures. Every field is
 * capped before it is decoded, so a hostile tag cannot grow a string or an image.
 */

const IMAGE_BYTE_LIMIT = 2 * 1024 * 1024;
const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_TITLE_CHARS = 300;
// Four UTF-8 bytes per character, and room for a UTF-16 BOM.
const MAX_TITLE_BYTES = MAX_TITLE_CHARS * 4 + 2;
const MAX_URL_BYTES = 2048;
const TEXT_CHUNK = 4096;

// Views into the tag live only until the cache has replaced them with files.
export type ChapterPicture = { extension: 'jpg' | 'png'; bytes: Uint8Array };

// Only UTF-8 is needed from the native TextDecoder. Latin-1 must preserve each byte.
export function latin(bytes: Uint8Array): string {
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
export function title(data: Uint8Array): string {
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

export function picture(data: Uint8Array): ChapterPicture | undefined {
  const mimeEnd = data.indexOf(0, 1);
  if (data[0] > 3 || mimeEnd < 0) return;
  // Skip the MIME terminator and picture type. Encoders can mislabel the payload.
  const bytes = afterDescription(data, mimeEnd + 2);
  if (bytes.length > IMAGE_BYTE_LIMIT) return;
  if (JPEG.every((b, i) => bytes[i] === b)) return { extension: 'jpg', bytes };
  if (PNG.every((b, i) => bytes[i] === b)) return { extension: 'png', bytes };
}

export function link(id: string, data: Uint8Array): string | undefined {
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

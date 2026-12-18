import type { Id3Chapter } from './id3Chapters';
import { ID3_BYTE_LIMIT, ID3_HEADER_BYTES, id3TagByteLength, parseId3Chapters } from './id3Chapters';

const FIRST_RANGE_BYTES = 64 * 1024;
const DEADLINE_MS = 10_000;
const PARTIAL = 206;
const OK = 200;
const USER_AGENT = 'SprucePodcastPlayer/1.0';
const LOCAL_URI = /^(?:file:\/\/|content:\/\/|\/)/i;

/**
 * `complete`: this source's answer, even an empty one. `unreadable`: the host will not give
 * the tag without more of the episode than we may take, so asking again this session is
 * pointless. `interrupted`: nothing is known, so save nothing and ask again later.
 */
export type RemoteChapters =
  | { status: 'complete'; chapters: Id3Chapter[] }
  | { status: 'unreadable' }
  | { status: 'interrupted' };

export type RemoteOptions = {
  signal?: AbortSignal;
  /** Asked before each range: Stream on Wi-Fi Only, and whether the read is still wanted. */
  allowed?: () => Promise<boolean>;
  /** The scoped authorization the player itself sends for this enclosure. */
  headers?: Record<string, string>;
};

type Handle = {
  offset: number | null;
  readBytes: (length: number) => Promise<Uint8Array>;
  close: () => void;
};
type Response = { status: number; headers: Headers; body: ReadableStream<Uint8Array> | null };
type Fetch = (url: string, init: {
  method: 'GET';
  headers: Record<string, string>;
  signal: AbortSignal;
  credentials: 'omit';
}) => Promise<Response>;
type Part = { response: Response; signal: AbortSignal; close: () => void };
type ContentRange = { start: number; end: number; total: string };
type Representation = { total: string; etag?: string; validator?: string };

const UNREADABLE: RemoteChapters = { status: 'unreadable' };
const INTERRUPTED: RemoteChapters = { status: 'interrupted' };

// Delay the single bounded allocation until the first ten bytes identify an ID3 tag.
class Prefix {
  private data = new Uint8Array(ID3_HEADER_BYTES);
  length = 0;
  /** The whole tag's length, once its header has been read. */
  declared = 0;

  constructor(private readonly limit = ID3_BYTE_LIMIT) {}

  get remaining() {
    return this.data.length - this.length;
  }

  /** The tag is longer than this read may hold. */
  get truncated() {
    return this.declared > this.data.length;
  }

  append(chunk: Uint8Array) {
    const count = Math.min(chunk.length, this.remaining);
    this.data.set(chunk.subarray(0, count), this.length);
    this.length += count;
    if (this.remaining || this.length !== ID3_HEADER_BYTES) return;
    const size = id3TagByteLength(this.data);
    if (!size || size <= ID3_HEADER_BYTES) return;
    this.declared = size;
    const full = new Uint8Array(Math.min(size, this.limit));
    full.set(this.data);
    this.data = full;
    if (chunk.length > count) this.append(chunk.subarray(count));
  }

  chapters() {
    return parseId3Chapters(this.data.subarray(0, this.length));
  }
}

export async function readLocalId3Chapters(uri: string, open: (uri: string) => Handle): Promise<Id3Chapter[] | undefined> {
  if (!LOCAL_URI.test(uri)) return [];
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
    return prefix.chapters();
  } catch {
    // An inaccessible file tells us nothing about a previously saved chapter list.
    return undefined;
  } finally {
    try { handle?.close(); } catch { /* The file may have been removed. */ }
  }
}

/** Takes at most `budget` bytes; `ended` is a clean end of the body. */
async function consume(body: ReadableStream<Uint8Array>, prefix: Prefix, signal: AbortSignal, budget: number) {
  const reader = body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel);
  let received = 0;
  try {
    while (prefix.remaining && received < budget) {
      if (signal.aborted) throw new Error('aborted');
      const { value, done } = await reader.read();
      // A cancelled reader also reports done: an abort is no end of the file.
      if (signal.aborted) throw new Error('aborted');
      if (done) return { received, ended: true };
      // Expo hands over the bytes queued before streaming began as one chunk, which can be empty.
      if (!value?.length) continue;
      const part = value.subarray(0, budget - received);
      received += part.length;
      prefix.append(part);
    }
    return { received, ended: false };
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

// Cancelling a reader leaves Expo's native transfer running: only an abort stops it.
async function open(fetch: Fetch, url: string, outer: AbortSignal, range: string, headers?: Record<string, string>): Promise<Part> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  outer.addEventListener('abort', stop);
  const close = () => { outer.removeEventListener('abort', stop); stop(); };
  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      // Expo's fetch sends its shared cookie jar unless told not to; the player sends none.
      credentials: 'omit',
      headers: { ...headers, Range: range, 'User-Agent': USER_AGENT },
    });
    return { response, signal: controller.signal, close };
  } catch (error) {
    close();
    throw error;
  }
}

function contentRange(headers: Headers): ContentRange | undefined {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(headers.get('content-range')?.trim() ?? '');
  if (!match || Number(match[2]) < Number(match[1])) return;
  return { start: Number(match[1]), end: Number(match[2]), total: match[3] };
}

// If-Range needs a strong validator: a weak ETag can name another cut of the same episode.
function validator(headers: Headers): string | undefined {
  const etag = headers.get('etag');
  return etag && !/^W\//.test(etag) ? etag : headers.get('last-modified') ?? undefined;
}

/** 'done' when the tag is in; 'more' when the response gave all it promised and the tag goes on. */
async function take(part: Part, prefix: Prefix, range: ContentRange): Promise<'done' | 'more' | 'short'> {
  const body = part.response.body;
  if (!body) return 'short';
  const promised = range.end - range.start + 1;
  const { received } = await consume(body, prefix, part.signal, promised);
  if (!prefix.remaining) return 'done';
  return received === promised ? 'more' : 'short';
}

const complete = (prefix: Prefix): RemoteChapters => ({ status: 'complete', chapters: prefix.chapters() });

// A host that ignores Range sends the whole episode: never read past the first range's worth.
async function ignoredRange(part: Part): Promise<RemoteChapters> {
  const prefix = new Prefix(FIRST_RANGE_BYTES);
  if (!part.response.body) return INTERRUPTED;
  const { ended } = await consume(part.response.body, prefix, part.signal, FIRST_RANGE_BYTES);
  if (prefix.remaining) return ended ? UNREADABLE : INTERRUPTED;
  return prefix.truncated ? UNREADABLE : complete(prefix);
}

const permitted = async (options: RemoteOptions, signal: AbortSignal) =>
  !signal.aborted && (await (options.allowed?.() ?? true)) && !signal.aborted;

// Two requests can reach two ad cuts. Splice nothing unless the host shows it is one file.
async function readTail(
  url: string, fetch: Fetch, signal: AbortSignal, options: RemoteOptions, prefix: Prefix, first: Representation
): Promise<RemoteChapters> {
  if (!await permitted(options, signal)) return INTERRUPTED;
  const start = prefix.length;
  const ifRange: Record<string, string> = first.validator ? { 'If-Range': first.validator } : {};
  const range = 'bytes=' + start + '-' + (start + prefix.remaining - 1);
  const part = await open(fetch, url, signal, range, { ...options.headers, ...ifRange });
  try {
    const { status, headers } = part.response;
    const tail = contentRange(headers);
    const etag = headers.get('etag');
    if (status !== PARTIAL || tail?.start !== start || tail.total !== first.total) return INTERRUPTED;
    if (first.etag && etag && etag !== first.etag) return INTERRUPTED;
    return await take(part, prefix, tail) === 'done' ? complete(prefix) : INTERRUPTED;
  } finally {
    part.close();
  }
}

async function readRanges(url: string, fetch: Fetch, signal: AbortSignal, options: RemoteOptions) {
  if (!await permitted(options, signal)) return INTERRUPTED;
  const part = await open(fetch, url, signal, 'bytes=0-' + (FIRST_RANGE_BYTES - 1), options.headers);
  const prefix = new Prefix();
  let first: Representation;
  try {
    const { status, headers } = part.response;
    if (status === OK) return await ignoredRange(part);
    const range = contentRange(headers);
    if (status !== PARTIAL || range?.start !== 0) return UNREADABLE;
    const read = await take(part, prefix, range);
    if (read !== 'more') return read === 'done' ? complete(prefix) : INTERRUPTED;
    // Without a known length the tail cannot be tied to this file; past it the tag lies.
    if (range.total === '*' || prefix.length + prefix.remaining > Number(range.total)) return UNREADABLE;
    first = { total: range.total, etag: headers.get('etag') ?? undefined, validator: validator(headers) };
  } finally {
    part.close();
  }
  return readTail(url, fetch, signal, options, prefix, first);
}

export async function readRemoteId3Chapters(
  url: string, fetch: Fetch, options: RemoteOptions = {}
): Promise<RemoteChapters> {
  if (!/^https?:\/\//i.test(url)) return UNREADABLE;
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort);
  if (options.signal?.aborted) abort();
  let timer: ReturnType<typeof setTimeout>;
  // One deadline covers headers and both bodies, even if a native read ignores abort.
  const timeout = new Promise<RemoteChapters>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve(INTERRUPTED); }, DEADLINE_MS);
  });
  try {
    return await Promise.race([readRanges(url, fetch, controller.signal, options), timeout]);
  } catch {
    return INTERRUPTED;
  } finally {
    clearTimeout(timer!);
    options.signal?.removeEventListener('abort', abort);
    controller.abort();
  }
}

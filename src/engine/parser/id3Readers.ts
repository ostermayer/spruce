import type { Id3Chapter } from './id3Chapters';
import { ID3_BYTE_LIMIT, ID3_HEADER_BYTES, id3TagByteLength, parseId3Chapters } from './id3Chapters';

const FIRST_RANGE_BYTES = 64 * 1024;
const DEADLINE_MS = 10_000;
const PARTIAL = 206;
const OK = 200;
const USER_AGENT = 'SprucePodcastPlayer/1.0';

type Handle = {
  offset: number | null;
  readBytes: (length: number) => Promise<Uint8Array>;
  close: () => void;
};
type Fetch = (url: string, init: {
  method: 'GET';
  headers: Record<string, string>;
  signal: AbortSignal;
}) => Promise<{ status: number; headers: Headers; body: ReadableStream<Uint8Array> | null }>;

// Delay the single bounded allocation until the first ten bytes identify an ID3 tag.
class Prefix {
  private data = new Uint8Array(ID3_HEADER_BYTES);
  length = 0;

  reset() {
    this.data = new Uint8Array(ID3_HEADER_BYTES);
    this.length = 0;
  }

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

  chapters() {
    return parseId3Chapters(this.data.subarray(0, this.length));
  }
}

export async function readLocalId3Chapters(uri: string, open: (uri: string) => Handle): Promise<Id3Chapter[] | undefined> {
  if (!/^(?:file:\/\/|content:\/\/|\/)/i.test(uri)) return [];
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

async function consume(body: ReadableStream<Uint8Array>, prefix: Prefix, signal: AbortSignal) {
  const reader = body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel);
  try {
    while (prefix.remaining && !signal.aborted) {
      const { value, done } = await reader.read();
      if (done || !value?.length) break;
      prefix.append(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

async function range(
  fetch: Fetch, url: string, signal: AbortSignal, prefix: Prefix, end: number
) {
  const start = prefix.length;
  const response = await fetch(url, {
    method: 'GET',
    signal,
    headers: { Range: 'bytes=' + start + '-' + end, 'User-Agent': USER_AGENT },
  });
  const partial = response.status === PARTIAL;
  const contentRange = response.headers.get('content-range');
  const wrongOffset = partial && contentRange && Number(/^bytes\s+(\d+)-/i.exec(contentRange)?.[1]) !== start;
  const body = response.body;
  if (!body || signal.aborted || wrongOffset || (!partial && response.status !== OK)) {
    body?.cancel().catch(() => {});
    return false;
  }
  // An origin can ignore the second range too. Never splice a fresh header into the middle.
  if (start && !partial) prefix.reset();
  await consume(body, prefix, signal);
  return partial;
}

async function readRanges(url: string, fetch: Fetch, signal: AbortSignal, allowed: () => Promise<boolean>) {
  if (!await allowed() || signal.aborted) return [];
  const prefix = new Prefix();
  const partial = await range(fetch, url, signal, prefix, FIRST_RANGE_BYTES - 1);
  if (partial && prefix.remaining && prefix.length && !signal.aborted && await allowed() && !signal.aborted) {
    await range(fetch, url, signal, prefix, prefix.length + prefix.remaining - 1);
  }
  return prefix.chapters();
}

export async function readRemoteId3Chapters(
  url: string, fetch: Fetch, allowed: () => Promise<boolean> = async () => true
): Promise<Id3Chapter[]> {
  if (!/^https?:\/\//i.test(url)) return [];
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  // One deadline covers headers and both bodies, even if a native read ignores abort.
  const timeout = new Promise<Id3Chapter[]>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve([]); }, DEADLINE_MS);
  });
  try {
    return await Promise.race([readRanges(url, fetch, controller.signal, allowed), timeout]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer!);
    controller.abort();
  }
}

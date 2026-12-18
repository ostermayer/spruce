import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { ID3_BYTE_LIMIT } from '../parser/id3Chapters';
import { readLocalId3Chapters, readRemoteId3Chapters, RemoteChapters } from '../parser/id3Readers';

const tag = Buffer.from(readFileSync('src/engine/__tests__/fixtures/atp722-id3.base64', 'ascii'), 'base64');
const url = 'https://example.org/episode.mp3';
const rangeSize = 65_536;
const audioBytes = 50_000_000;
const interrupted = { status: 'interrupted' };
const unreadable = { status: 'unreadable' };
const count = (read: RemoteChapters) => (read.status === 'complete' ? read.chapters.length : -1);

// A padding area can push a chapter past the first range. Use an ignored frame instead
// of zeros because an ID3 padding byte terminates the frame list.
function largeTag(extra: number) {
  const size = tag.length + extra;
  const header = Buffer.from(tag.subarray(0, 10));
  let body = size - 10;
  for (let i = 9; i >= 6; i--) {
    header[i] = body & 127;
    body >>= 7;
  }
  const frame = Buffer.alloc(extra);
  frame.write('APIC');
  frame.writeUInt32BE(extra - 10, 4);
  return Buffer.concat([header, frame, tag.subarray(10)]);
}

type Options = { start?: number; total?: number | '*'; etag?: string; modified?: string; range?: string | null };

function stream(status: number, parts: Uint8Array[], options: Options = {}) {
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const part = parts[pulls++];
      if (part) controller.enqueue(part);
      else controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const headers = new Headers();
  const start = options.start ?? 0;
  const length = parts.reduce((n, p) => n + p.length, 0);
  const range = 'bytes ' + start + '-' + (start + length - 1) + '/' + (options.total ?? start + length + audioBytes);
  if (status === 206 && options.range !== null) headers.set('content-range', options.range ?? range);
  if (options.etag) headers.set('etag', options.etag);
  if (options.modified) headers.set('last-modified', options.modified);
  return { response: { status, body, headers }, pulls: () => pulls, cancelled: () => cancelled };
}

it('local ID3 reads — opens local and imported files read-only, reading just the header then the remaining tag', async () => {
  for (const uri of ['file:///show.mp3', 'content://audio/1', '/tmp/show.mp3']) {
    const reads: number[] = [];
    let closed = false;
    const handle = {
      offset: 21,
      async readBytes(n: number) {
        reads.push(n);
        const start = this.offset;
        this.offset += n;
        return tag.subarray(start, start + n);
      },
      close() { closed = true; },
    };
    const result = await readLocalId3Chapters(uri, (path) => {
      assert.equal(path, uri.startsWith('/') ? 'file://' + uri : uri);
      return handle;
    });
    assert.equal(result?.length, 13);
    assert.deepEqual(reads, [10, tag.length - 10]);
    assert.equal(closed, true);
  }
});

it('local ID3 reads — retains whole chapters before the limit and closes a failing handle', async () => {
  const large = largeTag(ID3_BYTE_LIMIT - tag.length + 200);
  let cursor = 0;
  let closes = 0;
  const handle = {
    offset: 0,
    async readBytes(n: number) { cursor += n; return large.subarray(cursor - n, cursor); },
    close() { closes++; },
  };
  const list = await readLocalId3Chapters('/a', () => handle);
  assert.ok(list && list.length > 0 && list.length < 13);
  assert.equal(cursor, ID3_BYTE_LIMIT);
  handle.readBytes = async () => { throw new Error('deleted'); };
  assert.equal(await readLocalId3Chapters('/a', () => handle), undefined);
  assert.equal(closes, 2);
});

it('streamed ID3 reads — omits cookies, sends the player\'s authorization and reads past an empty first chunk', async () => {
  const empty = new Uint8Array(0);
  const source = stream(206, [empty, tag.subarray(0, 2), empty, tag.subarray(2, 10), tag.subarray(10)]);
  let signal: AbortSignal | undefined;
  const read = await readRemoteId3Chapters(url, async (address, init) => {
    assert.equal(address, url);
    assert.equal(init.method, 'GET');
    assert.equal(init.credentials, 'omit');
    assert.deepEqual(init.headers, {
      Authorization: 'Basic abc', Range: 'bytes=0-65535', 'User-Agent': 'SprucePodcastPlayer/1.0',
    });
    signal = init.signal;
    return source.response;
  }, { headers: { Authorization: 'Basic abc', Range: 'bytes=9-' } });
  assert.equal(count(read), 13);
  assert.equal(source.pulls(), 5);
  assert.equal(source.cancelled(), true);
  // Cancelling Expo's reader leaves the native transfer running; the request is aborted.
  assert.equal(signal?.aborted, true);
});

it('streamed ID3 reads — takes no more than the first range from a host that ignores Range', async () => {
  const small = stream(200, [tag, Buffer.alloc(40)]);
  assert.equal(count(await readRemoteId3Chapters(url, async () => small.response)), 13);
  assert.equal(small.cancelled(), true);
  // A tag past the first range would mean taking the episode itself: the source is unreadable.
  const file = largeTag(rangeSize);
  const chunks = Array.from({ length: Math.ceil(file.length / 1000) }, (_, i) => file.subarray(i * 1000, (i + 1) * 1000));
  const big = stream(200, chunks);
  let signal: AbortSignal | undefined;
  const read = await readRemoteId3Chapters(url, async (_, init) => { signal = init.signal; return big.response; });
  assert.deepEqual(read, unreadable);
  assert.equal(big.pulls(), Math.ceil(rangeSize / 1000));
  assert.equal(signal?.aborted, true);
  // A 16 MiB header on a short file is believed no further than that either.
  const lie = largeTag(ID3_BYTE_LIMIT).subarray(0, 2_000_000);
  assert.deepEqual(await readRemoteId3Chapters(url, async () => stream(200, [lie]).response), unreadable);
});

it('streamed ID3 reads — binds the tail to the first response with If-Range, length and ETag', async () => {
  const file = largeTag(rangeSize);
  const total = file.length + audioBytes;
  for (const [first, validator] of [
    [{ etag: '"v1"', modified: 'Wed, 16 Dec 2026 10:00:00 GMT' }, '"v1"'],
    [{ etag: 'W/"v1"', modified: 'Wed, 16 Dec 2026 10:00:00 GMT' }, 'Wed, 16 Dec 2026 10:00:00 GMT'],
    [{}, undefined],
  ] as const) {
    const sent: Record<string, string>[] = [];
    const read = await readRemoteId3Chapters(url, async (_, { headers }) => {
      sent.push(headers);
      if (sent.length === 1) return stream(206, [file.subarray(0, rangeSize)], { ...first, total }).response;
      return stream(206, [file.subarray(rangeSize)], { ...first, start: rangeSize, total }).response;
    });
    assert.equal(count(read), 13);
    assert.deepEqual(sent.map((h) => h.Range), ['bytes=0-65535', 'bytes=65536-' + (file.length - 1)]);
    assert.equal(sent[1]['If-Range'], validator);
  }
});

it('streamed ID3 reads — any tail that may be another cut, or that fails, saves nothing and stays retryable', async () => {
  const file = largeTag(rangeSize);
  const total = file.length + audioBytes;
  const tail = file.subarray(rangeSize);
  const tails = [
    stream(200, [file], { etag: '"v1"' }),
    stream(206, [tail], { start: rangeSize + 1, total }),
    stream(206, [tail], { start: rangeSize, total: total + 20 }),
    stream(206, [tail], { start: rangeSize, total: '*' }),
    stream(206, [tail], { start: rangeSize, total, etag: '"v2"' }),
    stream(206, [tail], { range: null }),
    stream(206, [tail.subarray(0, 100)], { start: rangeSize, total, range: `bytes ${rangeSize}-${file.length - 1}/${total}` }),
    stream(503, []),
  ];
  for (const second of tails) {
    let calls = 0;
    const read = await readRemoteId3Chapters(url, async () => (++calls === 1
      ? stream(206, [file.subarray(0, rangeSize)], { total, etag: '"v1"' }).response
      : second.response));
    assert.deepEqual(read, interrupted);
    assert.equal(calls, 2);
  }
});

it('streamed ID3 reads — a first range the host cannot serve is unreadable, a short one interrupted', async () => {
  const file = largeTag(rangeSize);
  const head = file.subarray(0, rangeSize);
  for (const response of [
    stream(404, [tag]),
    stream(206, [tag], { range: null }),
    stream(206, [tag], { start: 12 }),
    stream(206, [head], { total: '*' }),
    stream(206, [head], { total: rangeSize }),
  ]) {
    assert.deepEqual(await readRemoteId3Chapters(url, async () => response.response), unreadable);
  }
  const range = `bytes 0-65535/${file.length}`;
  const short = stream(206, [head.subarray(0, 1000)], { range });
  assert.deepEqual(await readRemoteId3Chapters(url, async () => short.response), interrupted);
  assert.deepEqual(await readRemoteId3Chapters(url, async () => { throw new Error('offline'); }), interrupted);
  const plain = stream(206, [Buffer.alloc(10), tag]);
  assert.deepEqual(await readRemoteId3Chapters(url, async () => plain.response), { status: 'complete', chapters: [] });
  assert.equal(plain.pulls(), 1);
});

it('streamed ID3 reads — never fetches local paths and asks the streaming policy before each range', async () => {
  let calls = 0;
  const file = largeTag(rangeSize);
  const fetch = async () => {
    calls++;
    return stream(206, [file.subarray(0, rangeSize)], { total: file.length + audioBytes }).response;
  };
  for (const path of ['/local', 'file:///audio', 'content://media', 'ftp://server']) {
    assert.deepEqual(await readRemoteId3Chapters(path, fetch), unreadable);
  }
  assert.deepEqual(await readRemoteId3Chapters(url, fetch, { allowed: async () => false }), interrupted);
  assert.equal(calls, 0);
  assert.deepEqual(await readRemoteId3Chapters(url, fetch, { allowed: async () => calls === 0 }), interrupted);
  assert.equal(calls, 1);
});

it('streamed ID3 reads — a policy change stops the transfer at once and the deadline stops a stall', async (t) => {
  for (const cause of ['policy', 'deadline']) {
    if (cause === 'deadline') t.mock.timers.enable({ apis: ['setTimeout'] });
    const policy = new AbortController();
    let signal: AbortSignal | undefined;
    let cancelled = false;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const result = readRemoteId3Chapters(url, async (_, init) => {
      signal = init.signal;
      const body = new ReadableStream<Uint8Array>({ pull() { started(); }, cancel() { cancelled = true; } });
      return { body, headers: new Headers({ 'content-range': 'bytes 0-65535/9000000' }), status: 206 };
    }, { signal: policy.signal });
    await reading;
    if (cause === 'policy') policy.abort();
    else t.mock.timers.tick(10_000);
    assert.deepEqual(await result, interrupted);
    assert.equal(signal?.aborted, true);
    assert.equal(cancelled, true);
  }
});

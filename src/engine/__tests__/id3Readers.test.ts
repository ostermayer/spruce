import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { ID3_BYTE_LIMIT } from '../parser/id3Chapters';
import { readLocalId3Chapters, readRemoteId3Chapters } from '../parser/id3Readers';

const tag = Buffer.from(readFileSync('src/engine/__tests__/fixtures/atp722-id3.base64', 'ascii'), 'base64');
const url = 'https://example.org/episode.mp3';
const rangeSize = 65_536;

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

function stream(status: number, parts: Uint8Array[], start = 0) {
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
  if (status === 206) {
    const length = parts.reduce((n, p) => n + p.length, 0);
    headers.set('content-range', 'bytes ' + start + '-' + (start + length - 1) + '/*');
  }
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

it('streamed ID3 reads — requests the first range and cancels after a split header and tag, even for a 200', async () => {
  for (const status of [206, 200]) {
    const source = stream(status, [tag.subarray(0, 2), tag.subarray(2, 10), tag.subarray(10), Buffer.alloc(40)]);
    const list = await readRemoteId3Chapters(url, async (address, init) => {
      assert.equal(address, url);
      assert.equal(init.method, 'GET');
      assert.equal(init.headers.Range, 'bytes=0-65535');
      assert.equal(init.headers['User-Agent'], 'SprucePodcastPlayer/1.0');
      return source.response;
    });
    assert.equal(list.length, 13);
    assert.equal(source.pulls(), 3);
    assert.equal(source.cancelled(), true);
  }
});

it('streamed ID3 reads — asks only once for the missing tail, including when that range is ignored', async () => {
  const file = largeTag(rangeSize);
  for (const status of [206, 200]) {
    const ranges: string[] = [];
    const list = await readRemoteId3Chapters(url, async (_, { headers }) => {
      ranges.push(headers.Range);
      if (ranges.length === 1) return stream(206, [file.subarray(0, rangeSize)]).response;
      return stream(status, [status === 200 ? file : file.subarray(rangeSize)], rangeSize).response;
    });
    assert.deepEqual(ranges, ['bytes=0-65535', 'bytes=65536-' + (file.length - 1)]);
    assert.equal(list.length, 13);
  }
});

it('streamed ID3 reads — caps the second range and rejects mismatched offsets', async () => {
  assert.equal(ID3_BYTE_LIMIT, 16 * 1024 * 1024);
  const file = largeTag(ID3_BYTE_LIMIT);
  const ranges: string[] = [];
  await readRemoteId3Chapters(url, async (_, { headers }) => {
    ranges.push(headers.Range);
    return stream(206, [file.subarray(0, rangeSize)]).response;
  });
  assert.deepEqual(ranges, ['bytes=0-65535', 'bytes=65536-16777215']);
  assert.deepEqual(await readRemoteId3Chapters(url, async () => stream(206, [tag], 12).response), []);
});

it('streamed ID3 reads — does not fetch non-HTTP sources and checks streaming permission again before the tail', async () => {
  let calls = 0;
  const fetch = async () => { calls++; return stream(206, [largeTag(rangeSize).subarray(0, rangeSize)]).response; };
  for (const path of ['/local', 'file:///audio', 'content://media', 'ftp://server']) {
    assert.deepEqual(await readRemoteId3Chapters(path, fetch), []);
  }
  await readRemoteId3Chapters(url, fetch, async () => false);
  assert.equal(calls, 0);
  await readRemoteId3Chapters(url, fetch, async () => calls === 0);
  assert.equal(calls, 1);
});

it('streamed ID3 reads — cancels a non-ID3 stream after the header and handles errors without buffering', async () => {
  const source = stream(200, [Buffer.alloc(10), tag]);
  assert.deepEqual(await readRemoteId3Chapters(url, async () => source.response), []);
  assert.equal(source.pulls(), 1);
  assert.equal(source.cancelled(), true);
  assert.deepEqual(await readRemoteId3Chapters(url, async () => { throw new Error('offline'); }), []);
  assert.deepEqual(await readRemoteId3Chapters(url, async () => stream(404, [tag]).response), []);
});

it('streamed ID3 reads — aborts a stalled body at the shared ten-second deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal: AbortSignal | undefined;
  let cancelled = false;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const result = readRemoteId3Chapters(url, async (_, init) => {
    signal = init.signal;
    const body = new ReadableStream<Uint8Array>({
      pull() { started(); },
      cancel() { cancelled = true; },
    });
    return { body, headers: new Headers(), status: 200 };
  });
  await reading;
  t.mock.timers.tick(10_000);
  assert.deepEqual(await result, []);
  assert.equal(signal?.aborted, true);
  assert.equal(cancelled, true);
});
